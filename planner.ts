/**
 * Review planner.
 *
 * Single LLM call (high thinking) that consumes the full pre-flight signal
 * — manifest, surprises, risk, ripples, PR description — and emits a workload
 * for the per-(file, lens) worker fan-out.
 *
 * The planner has discretion to:
 *   - decide which lenses apply to which files,
 *   - attach cross-file context to a task (e.g. a caller file for a
 *     module-boundaries task),
 *   - bump thinking to "medium" on high-stakes files,
 *   - exclude files from review with an explicit reason.
 *
 * Its discretion is checkable: every file in manifest.files must appear in
 * either at least one task or in `excluded`. The harness validates this in
 * code; if the planner returns a plan missing files, the harness re-prompts
 * once asking for the gap before giving up.
 */

import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
	LensName,
	Manifest,
	PRContext,
	PlanTask,
	PlanThinking,
	ReviewPlan,
	RiskResult,
	RippleResult,
	Surprise,
} from "./_lib/manifest.ts";
import type { RunPaths } from "./_lib/paths.ts";
import { extractJsonObjects, runSubagent } from "./_lib/subagent.ts";

const PLANNER_TIMEOUT_MS = 240_000;

const VALID_LENSES: LensName[] = [
	"data-model",
	"module-boundaries",
	"scope",
	"failure-modes",
	"tests",
];

const PLANNER_SYSTEM_PROMPT = `You are the review planner in a PR review harness.

Your job is NOT to find bugs. Your job is to decide which (file, lens) pairs need
a focused review pass, attach the minimum cross-file context each worker will
need, set thinking effort per task, and explicitly exclude files that no lens
should look at.

# Lenses

- "data-model": schema, migrations, response/request shapes, ORM parity, FK direction
- "module-boundaries": cross-module contracts, public-API caller compatibility, layering
- "scope": every change should trace back to the stated PR goal; flag drive-bys
- "failure-modes": error paths, retries/timeouts, swallowed exceptions, partial-success states
- "tests": new/changed tests, tautological tests, deleted-test regressions, coverage of changed symbols

# Heuristic guidance (not hard rules; use judgment)

- Migration files are almost always data-model + scope concerns.
- ORM model / schema files: data-model + module-boundaries.
- Service / orchestrator files: failure-modes + module-boundaries + scope.
- Public-API surface changes (router, public exports): data-model (if shapes change) + module-boundaries + scope + failure-modes.
- Test files: tests lens always; scope if test additions don't match goal.
- Prompt / template files: scope (does this serve the stated goal?). data-model only if the prompt encodes a schema.
- Docs-only / README / config-only edits: usually excluded; if you exclude, say why.

Bump thinking to "medium" when the file is in publicApiDelta, is a migration,
touches money / auth / transactions, or appears in risk.hits with high weight.
Otherwise "low".

When a task needs cross-file context (e.g. a module-boundaries task on a router
file usually needs the service it imports), put those paths in \`contextFiles\`.
Keep \`contextFiles\` minimal — a worker that needs more can use its read tool.

# Output contract

Emit EXACTLY ONE JSON object, no prose, no markdown fences:

{
  "tasks": [
    {
      "file": "<path from manifest.files>",
      "lens": "<one of: data-model, module-boundaries, scope, failure-modes, tests>",
      "contextFiles": ["<other path>", ...],   // optional, can be omitted or []
      "thinking": "low" | "medium",
      "reason": "<one sentence: why this lens on this file>"
    },
    ...
  ],
  "excluded": [
    { "file": "<path>", "reason": "<one sentence: why no lens applies>" }
  ]
}

# Coverage requirement

Every path in the changed-files list MUST appear in either at least one task or
in \`excluded\`. There is no third state. If you cannot decide, default to
adding a scope task with a reason like "uncertain relevance, scope as fallback".`;

const PLANNER_RETRY_HINT = (missing: string[]) => `Your previous plan did not cover the following files (no task and no exclusion):
${missing.map((f) => `- ${f}`).join("\n")}

Emit the corrected plan. Every changed file must appear in either tasks or excluded.`;

export async function runPlanner(
	pi: ExtensionAPI,
	paths: RunPaths,
	pr: PRContext,
	manifest: Manifest,
	surprises: Surprise[],
	risk: RiskResult,
	ripples: RippleResult,
): Promise<ReviewPlan> {
	const allFiles = manifest.files.map((f) => f.path);
	const inputPacket = buildPlannerPacket(pr, manifest, surprises, risk, ripples);

	let plan: ReviewPlan | null = null;
	let attempt = 0;
	let trigger = "Emit the plan JSON now.";

	while (attempt < 2 && !plan) {
		const res = await runSubagent(pi, {
			label: `planner${attempt > 0 ? `-retry${attempt}` : ""}`,
			systemPrompt: PLANNER_SYSTEM_PROMPT,
			inputPacket: attempt === 0 ? inputPacket : `${inputPacket}\n\n# Retry feedback\n${trigger}`,
			trigger: "Emit the plan JSON now.",
			tools: [],
			cwd: pr.repoPath,
			thinking: "high",
			logsDir: paths.logsDir,
			timeoutMs: PLANNER_TIMEOUT_MS,
		});

		const objs = extractJsonObjects(res.stdout);
		const candidate = objs.find(isReviewPlanShape) as ReviewPlan | undefined;
		if (!candidate) {
			attempt++;
			trigger = "Emit ONE JSON object matching the schema. Do not include prose.";
			continue;
		}

		const sanitized = sanitizePlan(candidate, allFiles);
		const missing = missingCoverage(sanitized, allFiles);

		if (missing.length === 0) {
			plan = sanitized;
			break;
		}
		trigger = PLANNER_RETRY_HINT(missing);
		attempt++;
	}

	if (!plan) {
		// Degenerate fallback: scope lens on every file, no exclusions, no context.
		// Keeps the pipeline moving rather than failing the whole review.
		plan = {
			tasks: allFiles.map((file) => ({
				file,
				lens: "scope" as LensName,
				thinking: "low" as PlanThinking,
				reason: "Planner failed to produce a valid plan; scope fallback.",
			})),
			excluded: [],
		};
	}

	writeFileSync(paths.plan, JSON.stringify(plan, null, 2));
	return plan;
}

function buildPlannerPacket(
	pr: PRContext,
	manifest: Manifest,
	surprises: Surprise[],
	risk: RiskResult,
	ripples: RippleResult,
): string {
	const parts: string[] = [];
	parts.push(`# PR #${pr.number} -- ${pr.title}`);
	parts.push(`Base ${pr.baseRef} → Head ${pr.headRef}`);
	parts.push("");

	parts.push("## PR description");
	parts.push(pr.body && pr.body.trim().length > 0 ? pr.body.slice(0, 4000) : "(none)");
	parts.push("");

	parts.push(`## Changed files (${manifest.files.length})`);
	for (const f of manifest.files) {
		const budget = risk.perFileBudget[f.path] ?? "standard";
		parts.push(`- \`${f.path}\` (${f.status}, +${f.added}/-${f.deleted}, budget=${budget})`);
	}
	parts.push("");

	if (manifest.publicApiDelta.length > 0) {
		parts.push(`## Public API delta (${manifest.publicApiDelta.length})`);
		for (const s of manifest.publicApiDelta.slice(0, 60)) {
			parts.push(`- ${s.change} ${s.kind} \`${s.symbol}\` in \`${s.file}\``);
		}
		if (manifest.publicApiDelta.length > 60) {
			parts.push(`- ... and ${manifest.publicApiDelta.length - 60} more`);
		}
		parts.push("");
	}

	if (manifest.migrations.length > 0) {
		parts.push("## Migrations");
		for (const m of manifest.migrations) {
			parts.push(`- ${m.file} (revision=${m.revision ?? "?"}, down=${m.downRevision ?? "?"})`);
		}
		parts.push("");
	}

	if (manifest.deletedTests.length > 0) {
		parts.push("## Deleted tests");
		for (const t of manifest.deletedTests) parts.push(`- ${t}`);
		parts.push("");
	}

	if (manifest.newDeps.length > 0 || manifest.removedDeps.length > 0) {
		parts.push("## Dependency change");
		if (manifest.newDeps.length > 0) parts.push(`- New: ${manifest.newDeps.join(", ")}`);
		if (manifest.removedDeps.length > 0) parts.push(`- Removed: ${manifest.removedDeps.join(", ")}`);
		parts.push("");
	}

	if (surprises.length > 0) {
		parts.push(`## Pre-flight surprises (description vs actual diff)`);
		for (const s of surprises.slice(0, 30)) {
			parts.push(`- [${s.kind}] ${s.target}: ${s.note}`);
		}
		parts.push("");
	}

	if (risk.hits.length > 0) {
		parts.push(`## Risk hits`);
		for (const h of risk.hits.slice(0, 30)) {
			parts.push(`- ${h.rule} (+${h.weight})${h.file ? ` in \`${h.file}\`` : ""}: ${h.evidence}`);
		}
		parts.push("");
	}

	if (ripples.effects.length > 0) {
		parts.push(`## Ripple effects (unchanged callers / type-dependents)`);
		for (const r of ripples.effects.slice(0, 30)) {
			parts.push(`- [${r.kind}] ${r.affectedFile}:${r.affectedSymbol} -- ${r.note}`);
		}
		if (ripples.effects.length > 30) parts.push(`- ... and ${ripples.effects.length - 30} more`);
		parts.push("");
	}

	return parts.join("\n");
}

function isReviewPlanShape(o: unknown): o is ReviewPlan {
	if (!o || typeof o !== "object") return false;
	const r = o as Record<string, unknown>;
	return Array.isArray(r.tasks) && Array.isArray(r.excluded);
}

function sanitizePlan(plan: ReviewPlan, allFiles: string[]): ReviewPlan {
	const knownFiles = new Set(allFiles);
	const tasks: PlanTask[] = [];
	const seenTaskKey = new Set<string>();

	for (const t of plan.tasks ?? []) {
		if (!t || typeof t !== "object") continue;
		const file = typeof t.file === "string" ? t.file : null;
		const lens = typeof t.lens === "string" ? (t.lens as LensName) : null;
		if (!file || !lens) continue;
		if (!knownFiles.has(file)) continue;
		if (!VALID_LENSES.includes(lens)) continue;
		const key = `${file}::${lens}`;
		if (seenTaskKey.has(key)) continue;
		seenTaskKey.add(key);
		const thinking = t.thinking === "medium" || t.thinking === "high" ? t.thinking : "low";
		const reason = typeof t.reason === "string" && t.reason.trim().length > 0
			? t.reason.trim()
			: "(no reason given)";
		const contextFiles = Array.isArray(t.contextFiles)
			? t.contextFiles.filter((c): c is string => typeof c === "string")
			: undefined;
		tasks.push({ file, lens, thinking, reason, ...(contextFiles && contextFiles.length > 0 ? { contextFiles } : {}) });
	}

	const excluded = (plan.excluded ?? [])
		.filter((e): e is { file: string; reason: string } => {
			if (!e || typeof e !== "object") return false;
			const r = e as unknown as Record<string, unknown>;
			return typeof r.file === "string" && typeof r.reason === "string";
		})
		.filter((e) => knownFiles.has(e.file))
		.map((e) => ({ file: e.file, reason: e.reason.trim() || "(no reason given)" }));

	return { tasks, excluded };
}

function missingCoverage(plan: ReviewPlan, allFiles: string[]): string[] {
	const inTasks = new Set(plan.tasks.map((t) => t.file));
	const inExcluded = new Set(plan.excluded.map((e) => e.file));
	return allFiles.filter((f) => !inTasks.has(f) && !inExcluded.has(f));
}
