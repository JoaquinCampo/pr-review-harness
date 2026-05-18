import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface RunPaths {
	root: string;
	prContext: string;
	tier: string;
	prediction: string;
	surprises: string;
	manifest: string;
	premise: string;
	risk: string;
	ripples: string;
	summaries: string;
	plan: string;
	findingsDir: string;
	workersDir: string;
	callSiteChecks: string;
	findingsFinal: string;
	coverage: string;
	verdict: string;
	report: string;
	logsDir: string;
	worktree: string;
	diffsDir: string;
}

export function runPaths(prNum: number | string): RunPaths {
	const root = join(homedir(), ".pi", "agent", "runs", `pr-${prNum}`);
	mkdirSync(root, { recursive: true });
	const findingsDir = join(root, "findings");
	mkdirSync(findingsDir, { recursive: true });
	const workersDir = join(root, "workers");
	mkdirSync(workersDir, { recursive: true });
	const logsDir = join(root, "logs");
	mkdirSync(logsDir, { recursive: true });
	const diffsDir = join(root, "diffs");
	mkdirSync(diffsDir, { recursive: true });
	const worktree = join(root, "worktree");
	return {
		root,
		prContext: join(root, "pr-context.json"),
		tier: join(root, "tier.json"),
		prediction: join(root, "prediction.json"),
		surprises: join(root, "surprises.json"),
		manifest: join(root, "manifest.json"),
		premise: join(root, "premise.json"),
		risk: join(root, "risk.json"),
		ripples: join(root, "ripples.json"),
		summaries: join(root, "summaries.json"),
		plan: join(root, "plan.json"),
		findingsDir,
		workersDir,
		callSiteChecks: join(root, "call-site-checks.json"),
		findingsFinal: join(root, "findings.json"),
		coverage: join(root, "coverage.json"),
		verdict: join(root, "verdict.json"),
		report: join(root, "REPORT.md"),
		logsDir,
		worktree,
		diffsDir,
	};
}
