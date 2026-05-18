import { writeFileSync } from "node:fs";
import type { Manifest, PRContext, RiskResult, Tier } from "./_lib/manifest.ts";
import { depthBudgetFor, scoreRisk } from "./_lib/rules.ts";
import type { RunPaths } from "./_lib/paths.ts";

export function runRiskScorer(
	paths: RunPaths,
	pr: PRContext,
	manifest: Manifest,
	currentTier: Tier,
): RiskResult {
	const { score, hits } = scoreRisk(manifest, pr);

	const perFileHits = new Map<string, number>();
	for (const hit of hits) {
		if (hit.file) perFileHits.set(hit.file, (perFileHits.get(hit.file) ?? 0) + 1);
	}
	const perFileBudget: Record<string, "shallow" | "standard" | "deep"> = {};
	for (const file of pr.changedFiles) {
		perFileBudget[file] = depthBudgetFor(score, perFileHits.get(file) ?? 0);
	}

	const confirmedTier = confirmTier(currentTier, score);
	const result: RiskResult = { score, hits, perFileBudget, confirmedTier };
	writeFileSync(paths.risk, JSON.stringify(result, null, 2));
	return result;
}

function confirmTier(current: Tier, score: number): Tier {
	if (score >= 8) return "high-risk";
	if (current === "trivial" && score >= 3) return "standard";
	return current;
}
