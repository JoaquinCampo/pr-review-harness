import { writeFileSync } from "node:fs";
import type {
	CallSiteCheck,
	LensFinding,
	LensName,
	Manifest,
	PRContext,
	PredictedScope,
	PremiseResult,
	ReviewPlan,
	RippleResult,
	RiskResult,
	Surprise,
	TierResult,
	Verdict,
} from "./_lib/manifest.ts";
import type { RunPaths } from "./_lib/paths.ts";

export interface WorkerResultSummary {
	file: string;
	lens: LensName;
	closing: "done" | "reviewed" | "missing";
}

export interface RenderInput {
	pr: PRContext;
	tier: TierResult;
	prediction?: PredictedScope;
	surprises?: Surprise[];
	manifest?: Manifest;
	premise?: PremiseResult;
	risk?: RiskResult;
	ripples?: RippleResult;
	plan?: ReviewPlan;
	workerResults?: WorkerResultSummary[];
	callSiteChecks?: CallSiteCheck[];
	findings: LensFinding[];
	verdict: Verdict;
}

export function renderReport(paths: RunPaths, input: RenderInput): string {
	const md =
		input.tier.tier === "trivial"
			? renderTrivial(input)
			: renderStandardOrHigh(input);
	writeFileSync(paths.report, md);
	return md;
}

function renderTrivial(input: RenderInput): string {
	const { pr, findings } = input;
	if (findings.length === 0) {
		return `PR #${pr.number} -- Tier: trivial. No findings.\n`;
	}
	const lines = findings.map((f) => `- [${f.lens}] ${f.file}${f.line ? `:${f.line}` : ""} -- ${f.rationale}`);
	return `PR #${pr.number} -- Tier: trivial.\n\n${lines.join("\n")}\n`;
}

function renderStandardOrHigh(input: RenderInput): string {
	const { pr, tier, prediction, surprises, manifest, premise, ripples, plan, workerResults, findings, verdict } = input;
	const parts: string[] = [];
	parts.push(`# PR #${pr.number} -- ${pr.title}\n`);

	parts.push(`## Tier`);
	parts.push(`${tier.tier} -- triggers: ${tier.triggers.length > 0 ? tier.triggers.join(", ") : "(none)"}`);
	if (tier.notes.length > 0) parts.push(tier.notes.map((n) => `- ${n}`).join("\n"));
	parts.push("");

	parts.push(`## PR Overview`);
	parts.push(`- **Stated goal:** ${oneLine(pr.body) || "(no description)"}`);
	if (pr.linkedIssues.length > 0) {
		parts.push(`- **Linked issues:** ${pr.linkedIssues.map((i) => `#${i.number} ${i.title}`).join("; ")}`);
	}
	if (prediction) {
		parts.push(`- **Predicted scope:** ${prediction.expectedFiles.join(", ") || "(none predicted)"}`);
	}
	parts.push(`- **Actual scope:** ${pr.changedFiles.length} files, +${pr.additions}/-${pr.deletions}`);
	if (surprises && surprises.length > 0) {
		parts.push(`- **Surprises:**`);
		for (const s of surprises) parts.push(`  - (${s.kind}) ${s.target}: ${s.note}`);
	}
	if (manifest) {
		const intro: string[] = [];
		if (manifest.publicApiDelta.length > 0) intro.push(`${manifest.publicApiDelta.length} public-API change(s)`);
		if (manifest.migrations.length > 0) intro.push(`${manifest.migrations.length} migration(s)`);
		if (manifest.newDeps.length > 0) intro.push(`new deps: ${manifest.newDeps.join(", ")}`);
		if (manifest.removedDeps.length > 0) intro.push(`removed deps: ${manifest.removedDeps.join(", ")}`);
		if (intro.length > 0) parts.push(`- **Introduces:** ${intro.join("; ")}`);
	}
	if (ripples && ripples.effects.length > 0) {
		parts.push(`- **Ripple effects:**`);
		for (const e of ripples.effects.slice(0, 10)) {
			parts.push(`  - (${e.kind}) ${e.affectedFile}:${e.affectedSymbol} -- ${e.note}`);
		}
		if (ripples.effects.length > 10) parts.push(`  - ... and ${ripples.effects.length - 10} more`);
	}
	if (premise) {
		const reinventions = premise.findings.filter((f) => f.kind === "reinvention");
		if (reinventions.length > 0) {
			parts.push(`- **Reinvention flags:** ${reinventions.map((r) => r.message).join("; ")}`);
		}
	}
	parts.push("");

	if (premise && premise.findings.length > 0) {
		parts.push(`## Premise`);
		for (const f of premise.findings) {
			parts.push(`- (${f.kind}, ${f.severity}) ${f.message}${f.evidence ? `\n  > ${oneLine(f.evidence)}` : ""}`);
		}
		parts.push("");
	}

	parts.push(`## Findings`);
	const groups: Record<string, LensFinding[]> = {
		"must-fix": [],
		"should-fix": [],
		question: [],
	};
	for (const f of findings) {
		if (f.severity === "nit") continue;
		groups[f.severity]?.push(f);
	}
	for (const sev of ["must-fix", "should-fix", "question"] as const) {
		const items = groups[sev];
		if (items.length === 0) continue;
		parts.push(`\n### ${sev}`);
		for (const f of items) {
			const loc = `${f.file}${f.line ? `:${f.line}` : ""}`;
			const details = [f.failureMode, f.codePath, f.minimalFix].filter(Boolean).join(" -- ");
			parts.push(`- [${f.lens}] ${loc} -- ${details || f.rationale}`);
		}
	}
	if (groups["must-fix"].length === 0 && groups["should-fix"].length === 0 && groups.question.length === 0) {
		parts.push("(none)");
	}
	parts.push("");

	if (plan) {
		parts.push(`## Coverage matrix`);
		parts.push(renderCoverageMatrix(plan, workerResults ?? []));
		if (plan.excluded.length > 0) {
			parts.push("");
			parts.push(`### Excluded by planner`);
			for (const e of plan.excluded) parts.push(`- \`${e.file}\` -- ${e.reason}`);
		}
		parts.push("");
	}

	parts.push(`## What I did not verify`);
	if (verdict.notVerified.length === 0) {
		parts.push("- (coverage matrix reports no gaps; verify against the matrix in coverage.json)");
	} else {
		for (const n of verdict.notVerified) parts.push(`- ${n}`);
	}
	parts.push("");

	parts.push(`## Verdict`);
	parts.push(`**${verdict.kind}** -- ${verdict.rationale}`);
	parts.push("");

	return parts.join("\n");
}

function oneLine(s: string): string {
	return s.replace(/\s+/g, " ").trim().slice(0, 240);
}

const ALL_LENSES: LensName[] = [
	"data-model",
	"module-boundaries",
	"scope",
	"failure-modes",
	"tests",
];

function renderCoverageMatrix(plan: ReviewPlan, workers: WorkerResultSummary[]): string {
	const files = Array.from(new Set(plan.tasks.map((t) => t.file))).sort();
	if (files.length === 0) return "(no tasks planned)";

	const closingByKey = new Map<string, "done" | "reviewed" | "missing">();
	for (const w of workers) closingByKey.set(`${w.file}::${w.lens}`, w.closing);

	const taskByKey = new Set<string>();
	for (const t of plan.tasks) taskByKey.add(`${t.file}::${t.lens}`);

	const header = ["file", ...ALL_LENSES.map(shortLens)];
	const rows: string[][] = [header];
	for (const f of files) {
		const row: string[] = [truncateLeft(f, 48)];
		for (const lens of ALL_LENSES) {
			const key = `${f}::${lens}`;
			if (!taskByKey.has(key)) {
				row.push(" . ");
				continue;
			}
			const closing = closingByKey.get(key) ?? "missing";
			row.push(closing === "missing" ? " ! " : closing === "reviewed" ? " R " : " v ");
		}
		rows.push(row);
	}
	return formatTable(rows);
}

function shortLens(l: LensName): string {
	switch (l) {
		case "data-model": return "data";
		case "module-boundaries": return "mod";
		case "scope": return "scope";
		case "failure-modes": return "fail";
		case "tests": return "test";
	}
}

function truncateLeft(s: string, n: number): string {
	if (s.length <= n) return s.padEnd(n);
	return ("..." + s.slice(s.length - (n - 3))).padEnd(n);
}

function formatTable(rows: string[][]): string {
	const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => (r[c] ?? "").length)));
	const lines = rows.map((r) => r.map((cell, c) => cell.padEnd(widths[c])).join("  "));
	const sep = widths.map((w) => "-".repeat(w)).join("  ");
	return ["```", lines[0], sep, ...lines.slice(1), "```"].join("\n");
}
