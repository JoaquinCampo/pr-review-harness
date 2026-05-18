/**
 * Lens worker -- one (file, lens) pair per invocation.
 *
 * Replaces the old "give one lens forty files and hope it picks well" pattern
 * with a planner-driven fan-out: the planner emits a list of (file, lens) tasks
 * and the harness dispatches one focused worker per task.
 *
 * Worker contract (enforced by the verifier):
 *   - Zero or more finding JSON objects: {lens, file, severity, ...}
 *   - EXACTLY ONE closing JSON object: {file, lens, done: true}
 *     or {file, lens, reviewed: true} (when findings were emitted).
 *   - Missing closing line = the verifier treats this task as "worker did not
 *     deliver" and the harness recuses on that pair.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
	LensFinding,
	Manifest,
	PRContext,
	PlanTask,
	ReviewPlan,
	Severity,
} from "./_lib/manifest.ts";
import type { Doctrine } from "./_lib/doctrine.ts";
import type { RunPaths } from "./_lib/paths.ts";
import { lensSystemPrompt } from "./_lib/doctrine.ts";
import { markCoverage } from "./coverage.ts";
import { extractJsonObjects, runSubagent } from "./_lib/subagent.ts";
import { extractFileDiff } from "./_lib/diff-slice.ts";

const MAX_PARALLEL = 5;
const WORKER_BASE_TIMEOUT_MS = 180_000;
const MAX_DIFF_CHARS = 16_000;
const MAX_SOURCE_CHARS = 24_000;
const MAX_CONTEXT_CHARS = 8_000;

export interface WorkerResult {
	task: PlanTask;
	findings: LensFinding[];
	closing: "done" | "reviewed" | "missing";
	stdoutPath: string;
}

export async function runWorkerFanout(
	pi: ExtensionAPI,
	paths: RunPaths,
	doctrine: Doctrine,
	manifest: Manifest,
	pr: PRContext,
	plan: ReviewPlan,
	onProgress?: (done: number, total: number) => void,
): Promise<WorkerResult[]> {
	const total = plan.tasks.length;
	const results: WorkerResult[] = new Array(total);
	let cursor = 0;
	let done = 0;

	const workers: Promise<void>[] = [];
	for (let w = 0; w < MAX_PARALLEL; w++) {
		workers.push(
			(async () => {
				while (true) {
					const idx = cursor++;
					if (idx >= total) return;
					const task = plan.tasks[idx];
					results[idx] = await runOneWorker(pi, paths, doctrine, manifest, pr, task);
					done++;
					onProgress?.(done, total);
				}
			})(),
		);
	}
	await Promise.all(workers);

	// Aggregate findings per lens for the downstream filter / severity / report.
	const byLens = new Map<string, LensFinding[]>();
	for (const r of results) {
		const lensList = byLens.get(r.task.lens) ?? [];
		lensList.push(...r.findings);
		byLens.set(r.task.lens, lensList);
	}
	for (const [lens, findings] of byLens) {
		writeFileSync(join(paths.findingsDir, `${lens}.json`), JSON.stringify(findings, null, 2));
	}

	return results;
}

async function runOneWorker(
	pi: ExtensionAPI,
	paths: RunPaths,
	doctrine: Doctrine,
	manifest: Manifest,
	pr: PRContext,
	task: PlanTask,
): Promise<WorkerResult> {
	const label = `worker-${task.lens}-${sanitize(task.file)}`;
	const stdoutPath = join(paths.logsDir, `${label}.stdout.txt`);

	const packet = buildWorkerPacket(task, manifest, pr);
	const systemPrompt = lensSystemPrompt(doctrine, task.lens) + WORKER_OUTPUT_ADDENDUM(task);

	const res = await runSubagent(pi, {
		label,
		systemPrompt,
		inputPacket: packet,
		trigger: `Apply the ${task.lens} lens to \`${task.file}\` only. Read additional files in the worktree only if necessary. Emit findings, then the closing line. Begin now.`,
		tools: ["read", "bash"],
		cwd: pr.repoPath,
		thinking: task.thinking,
		logsDir: paths.logsDir,
		timeoutMs: timeoutFor(task),
	});

	const objs = extractJsonObjects(res.stdout);
	const findings = parseFindings(objs, task);
	const closing = parseClosing(objs, task);

	// Cover the primary file in the coverage matrix only if the worker actually closed.
	if (closing !== "missing") {
		markCoverage(paths, task.lens, task.file, "deep-reviewed");
	}

	return { task, findings, closing, stdoutPath };
}

function buildWorkerPacket(task: PlanTask, manifest: Manifest, pr: PRContext): string {
	const parts: string[] = [];
	parts.push(`# PR #${pr.number} -- ${pr.title}`);
	parts.push(`Base ${pr.baseRef} → Head ${pr.headRef}`);
	parts.push(`Repo: ${pr.repoPath}  (use the read tool to open files here)`);
	parts.push("");

	parts.push(`## Target`);
	parts.push(`File: \`${task.file}\``);
	parts.push(`Lens: ${task.lens}`);
	parts.push(`Planner reason: ${task.reason}`);
	parts.push("");

	parts.push("## PR description (verbatim, may be misleading)");
	parts.push(pr.body && pr.body.trim().length > 0 ? pr.body.slice(0, 2000) : "(none)");
	parts.push("");

	const fileSymbolChanges = manifest.symbolChanges.filter((s) => s.file === task.file);
	if (fileSymbolChanges.length > 0) {
		parts.push(`## Symbol changes in this file`);
		for (const s of fileSymbolChanges.slice(0, 40)) {
			parts.push(
				`- ${s.change} ${s.kind} \`${s.symbol}\`${
					s.signatureBefore || s.signatureAfter
						? ` :: ${s.signatureBefore ?? "∅"} → ${s.signatureAfter ?? "∅"}`
						: ""
				}`,
			);
		}
		parts.push("");
	}

	const diff = extractFileDiff(pr.rawDiff, task.file);
	if (diff) {
		parts.push(`## Diff for ${task.file}`);
		parts.push("```diff");
		parts.push(diff.slice(0, MAX_DIFF_CHARS));
		if (diff.length > MAX_DIFF_CHARS) {
			parts.push(`... (${diff.length - MAX_DIFF_CHARS} more chars; open the file with the read tool if needed)`);
		}
		parts.push("```");
		parts.push("");
	}

	const sourceSnippet = tryReadFile(pr.repoPath, task.file, MAX_SOURCE_CHARS);
	if (sourceSnippet) {
		parts.push(`## Current source of ${task.file}`);
		parts.push("```");
		parts.push(sourceSnippet.text);
		if (sourceSnippet.truncated) {
			parts.push(`... (file is longer; open with read tool for the rest)`);
		}
		parts.push("```");
		parts.push("");
	}

	if (task.contextFiles && task.contextFiles.length > 0) {
		parts.push(`## Planner-attached context files`);
		for (const cf of task.contextFiles.slice(0, 6)) {
			const slice = tryReadFile(pr.repoPath, cf, MAX_CONTEXT_CHARS);
			if (!slice) continue;
			parts.push(`### ${cf}`);
			parts.push("```");
			parts.push(slice.text);
			if (slice.truncated) parts.push(`... (truncated; open with read tool for the rest)`);
			parts.push("```");
			parts.push("");
		}
	}

	return parts.join("\n");
}

const WORKER_OUTPUT_ADDENDUM = (task: PlanTask) => `

# THIS WORKER REVIEWS ONE FILE ONLY

Your scope is \`${task.file}\` under the \`${task.lens}\` lens. Do not review
other files even if they are interesting; other workers cover them.

# Output contract (strict)

For every finding emit one JSON object on its own line:
{"lens":"${task.lens}","file":"${task.file}","line":<n>,"severity":"must-fix|should-fix|nit|question","failureMode":"...","codePath":"...","minimalFix":"...","rationale":"..."}

A must-fix MUST include failureMode, codePath, and minimalFix. If you cannot
provide all three, downgrade to "question".

After your findings (or immediately if there are none), emit EXACTLY ONE closing
line:
- {"file":"${task.file}","lens":"${task.lens}","reviewed":true}  -- if you emitted findings
- {"file":"${task.file}","lens":"${task.lens}","done":true}      -- if you have no concerns on this file

The closing line is REQUIRED. If you omit it the harness treats this task as
incomplete and the review recuses on this (file, lens) pair. Do not summarize.
Do not praise. Stop after the closing line.`;

function timeoutFor(task: PlanTask): number {
	switch (task.thinking) {
		case "high":
			return WORKER_BASE_TIMEOUT_MS * 2;
		case "medium":
			return Math.floor(WORKER_BASE_TIMEOUT_MS * 1.5);
		default:
			return WORKER_BASE_TIMEOUT_MS;
	}
}

function parseFindings(objs: unknown[], task: PlanTask): LensFinding[] {
	const out: LensFinding[] = [];
	for (const o of objs) {
		if (!o || typeof o !== "object") continue;
		const r = o as Record<string, unknown>;
		if (r.reviewed !== undefined || r.done !== undefined) continue;
		if (r.lens !== task.lens) continue;
		if (typeof r.file !== "string") continue;
		if (typeof r.rationale !== "string") continue;
		out.push({
			lens: task.lens,
			file: r.file,
			line: typeof r.line === "number" ? r.line : undefined,
			severity: normalizeSeverity(r.severity),
			failureMode: typeof r.failureMode === "string" ? r.failureMode : undefined,
			codePath: typeof r.codePath === "string" ? r.codePath : undefined,
			minimalFix: typeof r.minimalFix === "string" ? r.minimalFix : undefined,
			rationale: r.rationale,
		});
	}
	return out;
}

function parseClosing(objs: unknown[], task: PlanTask): "done" | "reviewed" | "missing" {
	for (const o of objs) {
		if (!o || typeof o !== "object") continue;
		const r = o as Record<string, unknown>;
		if (r.file !== task.file || r.lens !== task.lens) continue;
		if (r.reviewed === true) return "reviewed";
		if (r.done === true) return "done";
	}
	return "missing";
}

function normalizeSeverity(s: unknown): Severity {
	if (s === "must-fix" || s === "should-fix" || s === "nit" || s === "question") return s;
	return "question";
}

function tryReadFile(repoPath: string, relPath: string, maxChars: number): { text: string; truncated: boolean } | null {
	try {
		const full = readFileSync(join(repoPath, relPath), "utf-8");
		if (full.length <= maxChars) return { text: full, truncated: false };
		return { text: full.slice(0, maxChars), truncated: true };
	} catch {
		return null;
	}
}

function sanitize(p: string): string {
	return p.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
}
