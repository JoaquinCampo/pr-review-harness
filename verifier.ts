/**
 * Verifier -- plan-driven coverage check.
 *
 * Old behavior: cartesian product `every lens × every high-risk file` had to be
 * "deep-reviewed", which was too strict (the tests lens does not need to read a
 * prompt .md) and produced spurious recusals.
 *
 * New behavior: the planner declares the workload as a list of (file, lens)
 * tasks plus an `excluded` list with reasons. A task is "covered" when its
 * worker emitted the closing line (done or reviewed). If any task is missing
 * a closing line, the harness recuses on that task; if too many tasks are
 * missing on high-risk files, the verdict becomes responsible-non-review.
 */

import { writeFileSync } from "node:fs";
import type {
	LensFinding,
	ReviewPlan,
	RiskResult,
	Verdict,
} from "./_lib/manifest.ts";
import type { RunPaths } from "./_lib/paths.ts";
import type { WorkerResult } from "./lens-worker.ts";

export function runVerifier(
	paths: RunPaths,
	plan: ReviewPlan,
	workerResults: WorkerResult[],
	findings: LensFinding[],
	risk: RiskResult,
): Verdict {
	const missingTasks = workerResults.filter((r) => r.closing === "missing");
	const notVerified: string[] = missingTasks.map(
		(r) => `${r.task.file} (${r.task.lens}): worker did not emit closing line`,
	);

	const highRiskFiles = new Set(
		Object.entries(risk.perFileBudget)
			.filter(([, b]) => b === "deep")
			.map(([f]) => f),
	);
	const missingOnHighRisk = missingTasks.filter((r) => highRiskFiles.has(r.task.file));
	const highRiskTaskCount = plan.tasks.filter((t) => highRiskFiles.has(t.file)).length;

	const mustFixCount = findings.filter((f) => f.severity === "must-fix").length;

	let kind: Verdict["kind"];
	let rationale: string;

	const coverageTooThin =
		highRiskTaskCount > 0 &&
		missingOnHighRisk.length > Math.ceil(highRiskTaskCount / 3);

	if (coverageTooThin) {
		kind = "responsible-non-review";
		rationale = `Coverage on high-risk files is below the bar: ${missingOnHighRisk.length}/${highRiskTaskCount} planned high-risk tasks did not deliver. The harness recuses.`;
	} else if (mustFixCount > 0) {
		kind = "needs-changes";
		rationale = `${mustFixCount} must-fix finding(s) across ${countLensesWithMustFix(findings)} lens(es).`;
	} else {
		kind = "approve";
		rationale = "No must-fix findings; plan coverage was honored.";
	}

	if (plan.excluded.length > 0) {
		notVerified.push(
			...plan.excluded.map((e) => `${e.file}: excluded by planner -- ${e.reason}`),
		);
	}

	const verdict: Verdict = { kind, notVerified, rationale };
	writeFileSync(paths.verdict, JSON.stringify(verdict, null, 2));
	return verdict;
}

function countLensesWithMustFix(findings: LensFinding[]): number {
	const set = new Set<string>();
	for (const f of findings) if (f.severity === "must-fix") set.add(f.lens);
	return set.size;
}
