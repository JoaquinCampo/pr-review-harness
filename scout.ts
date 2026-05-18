import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { FileSummary, Manifest, PRContext } from "./_lib/manifest.ts";
import type { RunPaths } from "./_lib/paths.ts";
import { markCoverage } from "./coverage.ts";
import { extractJsonObjects, runSubagent } from "./_lib/subagent.ts";
import { extractFileDiff } from "./_lib/diff-slice.ts";

const SCOUT_SYSTEM_PROMPT = `You are the scout pass for a PR review harness. For ONE file's diff, produce:
  - a one-sentence summary of what the diff actually does (not what the PR claims),
  - any flags worth surfacing to deeper reviewers.

Output exactly ONE JSON object on one line, then stop. No prose, no markdown fences:
{"path":"<path>","summary":"<one sentence>","flags":["<flag>", ...]}

Allowed flag values (use only these):
  - "touches-auth"      file is in auth / security / permissions code
  - "config-change"     edits config, env, settings, or feature flags
  - "schema-change"     edits database models, migrations, or schemas
  - "public-api"        adds/removes/changes a public function or class signature
  - "test-only"         only touches test files
  - "doc-only"          only touches documentation or comments
  - "generated-code"    appears to be auto-generated
  - "unusual-pattern"   uses a pattern that is uncommon in this codebase (be specific in summary)
  - "dead-code"         adds code that is never called from anywhere in the diff
  - "swallows-errors"   catches exceptions without logging or re-raising

Do not analyze deeply. Do not produce findings. One sentence + a few flags only.`;

const MAX_PARALLEL = 5;
const SCOUT_BUDGET_MS = 60_000;

export async function runScout(
	pi: ExtensionAPI,
	paths: RunPaths,
	manifest: Manifest,
	pr: PRContext,
): Promise<FileSummary[]> {
	const out: FileSummary[] = new Array(manifest.files.length);
	let cursor = 0;
	const workers: Promise<void>[] = [];
	for (let w = 0; w < MAX_PARALLEL; w++) {
		workers.push(
			(async () => {
				while (true) {
					const idx = cursor++;
					if (idx >= manifest.files.length) return;
					const file = manifest.files[idx];
					out[idx] = await scoutOne(pi, paths, pr, file);
					markCoverage(paths, "scout", file.path, "scanned");
				}
			})(),
		);
	}
	await Promise.all(workers);
	writeFileSync(paths.summaries, JSON.stringify(out, null, 2));
	return out;
}

async function scoutOne(
	pi: ExtensionAPI,
	paths: RunPaths,
	pr: PRContext,
	file: Manifest["files"][number],
): Promise<FileSummary> {
	const slice = extractFileDiff(pr.rawDiff, file.path);
	const diffPath = join(paths.diffsDir, sanitize(file.path) + ".diff");
	writeFileSync(diffPath, slice);
	const packet = [
		`# File: ${file.path}`,
		`Status: ${file.status}; +${file.added}/-${file.deleted}`,
		"",
		"## Diff",
		"```diff",
		slice.slice(0, 12000), // cap for cheap model
		"```",
	].join("\n");
	const res = await runSubagent(pi, {
		label: `scout-${sanitize(file.path)}`,
		systemPrompt: SCOUT_SYSTEM_PROMPT,
		inputPacket: packet,
		trigger: "Emit the JSON now.",
		tools: [],
		cwd: pr.repoPath,
		logsDir: paths.logsDir,
		thinking: "low",
		timeoutMs: SCOUT_BUDGET_MS,
	});
	const objs = extractJsonObjects(res.stdout);
	const obj = objs.find((o) => isFileSummary(o, file.path));
	if (!obj) {
		return {
			path: file.path,
			summary: `Scout returned no JSON (code=${res.code}, timedOut=${res.timedOut}).`,
			flags: [],
		};
	}
	return obj as FileSummary;
}

function isFileSummary(o: unknown, expectedPath: string): boolean {
	if (!o || typeof o !== "object") return false;
	const r = o as Record<string, unknown>;
	if (typeof r.summary !== "string") return false;
	if (!Array.isArray(r.flags)) return false;
	if (typeof r.path !== "string") return false;
	// Path may be relative or include the full path. Accept either.
	return r.path === expectedPath || expectedPath.endsWith(r.path);
}

function sanitize(p: string): string {
	return p.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
}
