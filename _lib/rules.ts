import type { Manifest, PRContext, RiskHit, Tier, TierResult } from "./manifest.ts";

export interface TriageInput {
	pr: PRContext;
	manifest?: Manifest;
}

const RISK_PATH_PATTERNS: Array<{ pattern: RegExp; tag: string; weight: number }> = [
	{ pattern: /(^|\/)auth(\/|\.|$)/i, tag: "auth", weight: 5 },
	{ pattern: /(^|\/)security(\/|\.|$)/i, tag: "security", weight: 5 },
	{ pattern: /(^|\/)billing(\/|\.|$)/i, tag: "billing", weight: 5 },
	{ pattern: /(^|\/)payments?(\/|\.|$)/i, tag: "payments", weight: 5 },
	{ pattern: /(^|\/)migrations?(\/|\.|$)/i, tag: "migration", weight: 5 },
	{ pattern: /(^|\/)alembic(\/|\.|$)/i, tag: "migration", weight: 5 },
	{ pattern: /(^|\/)models?(\/|\.|$).*\.py$/i, tag: "data-model", weight: 3 },
	{ pattern: /(^|\/)schemas?(\/|\.|$)/i, tag: "schema", weight: 3 },
	{ pattern: /(^|\/)infra(\/|\.|$)/i, tag: "infra", weight: 3 },
	{ pattern: /(^|\/)terraform(\/|\.|$)/i, tag: "infra", weight: 3 },
	{ pattern: /(^|\/)deploy(\/|\.|$)/i, tag: "infra", weight: 3 },
	{ pattern: /(^|\/)permissions?(\/|\.|$)/i, tag: "permissions", weight: 4 },
	{ pattern: /(^|\/)concurrency(\/|\.|$)/i, tag: "concurrency", weight: 3 },
];

export function triageFromContext(input: TriageInput): TierResult {
	const { pr } = input;
	const triggers: string[] = [];
	const notes: string[] = [];
	const totalLines = pr.additions + pr.deletions;
	const fileCount = pr.changedFiles.length;

	const riskPaths = new Set<string>();
	for (const f of pr.changedFiles) {
		for (const { pattern, tag } of RISK_PATH_PATTERNS) {
			if (pattern.test(f)) riskPaths.add(tag);
		}
	}
	for (const tag of riskPaths) triggers.push(`risk-surface:${tag}`);

	const newDeps = detectDepChanges(pr).newDeps.length;
	if (newDeps > 0) triggers.push("new-dependency");

	const removesTests = pr.changedFiles.some((f) => /test_.*\.py$|_test\.py$/.test(f));
	if (removesTests && pr.deletions > pr.additions) triggers.push("possible-test-deletion");

	let tier: Tier;
	if (riskPaths.size > 0 || totalLines > 500) {
		tier = "high-risk";
	} else if (totalLines < 50 && fileCount <= 2) {
		tier = "trivial";
	} else {
		tier = "standard";
	}

	const bundleSplit = tier === "high-risk" && fileCount === 1 && totalLines < 30;
	if (bundleSplit) {
		notes.push("Possible trivial+high-risk bundle. Consider asking for split.");
	}

	if (!pr.body || pr.body.trim().length < 20) {
		triggers.push("missing-description");
		notes.push("PR description is missing or near-empty. Premise check will be limited.");
	}

	if (pr.linkedIssues.length === 0) {
		notes.push("No linked issue.");
	}

	return { tier, triggers, bundleSplit, notes };
}

interface RiskRule {
	id: string;
	weight: number;
	predicate: (m: Manifest, pr: PRContext) => Array<{ evidence: string; file?: string }>;
}

const RISK_RULES: RiskRule[] = [
	{
		id: "modifies-migration",
		weight: 6,
		predicate: (m) =>
			m.migrations.map((mig) => ({ evidence: `migration ${mig.file}`, file: mig.file })),
	},
	{
		id: "changes-public-api",
		weight: 5,
		predicate: (m) =>
			m.publicApiDelta.map((s) => ({
				evidence: `public ${s.kind} ${s.symbol} (${s.change})`,
				file: s.file,
			})),
	},
	{
		id: "deletes-tests",
		weight: 4,
		predicate: (m) => m.deletedTests.map((t) => ({ evidence: `deleted test ${t}`, file: t })),
	},
	{
		id: "removes-dependency",
		weight: 3,
		predicate: (m) => m.removedDeps.map((d) => ({ evidence: `removed dep ${d}` })),
	},
	{
		id: "adds-dependency",
		weight: 2,
		predicate: (m) => m.newDeps.map((d) => ({ evidence: `new dep ${d}` })),
	},
	{
		id: "high-blast-radius",
		weight: 4,
		predicate: (m) => {
			const fanoutByTarget = new Map<string, number>();
			for (const edge of m.callerGraph) {
				fanoutByTarget.set(edge.target, (fanoutByTarget.get(edge.target) ?? 0) + 1);
			}
			const hits: Array<{ evidence: string; file?: string }> = [];
			for (const [target, count] of fanoutByTarget) {
				if (count >= 5) hits.push({ evidence: `${target} has ${count} callers` });
			}
			return hits;
		},
	},
];

export function scoreRisk(manifest: Manifest, pr: PRContext): { score: number; hits: RiskHit[] } {
	const hits: RiskHit[] = [];
	let score = 0;
	for (const rule of RISK_RULES) {
		const matches = rule.predicate(manifest, pr);
		for (const m of matches) {
			hits.push({ rule: rule.id, weight: rule.weight, evidence: m.evidence, file: m.file });
			score += rule.weight;
		}
	}
	return { score, hits };
}

export function depthBudgetFor(score: number, perFileHits: number): "shallow" | "standard" | "deep" {
	if (perFileHits >= 2 || score >= 8) return "deep";
	if (perFileHits >= 1 || score >= 3) return "standard";
	return "shallow";
}

export function detectDepChanges(pr: PRContext): { newDeps: string[]; removedDeps: string[] } {
	const newDeps: string[] = [];
	const removedDeps: string[] = [];
	let currentFile = "";
	const isDepFile = (f: string) => /pyproject\.toml$|requirements.*\.txt$|setup\.cfg$|Pipfile$/.test(f);
	for (const line of pr.rawDiff.split("\n")) {
		const fileHeader = line.match(/^\+\+\+\s+b\/(.+)$/);
		if (fileHeader) {
			currentFile = fileHeader[1];
			continue;
		}
		if (!isDepFile(currentFile)) continue;
		const m = line.match(/^([+-])\s*([a-zA-Z0-9_.-]+)\s*[=<>~^"].*$/);
		if (!m) continue;
		if (m[1] === "+") newDeps.push(m[2]);
		else removedDeps.push(m[2]);
	}
	return { newDeps, removedDeps };
}
