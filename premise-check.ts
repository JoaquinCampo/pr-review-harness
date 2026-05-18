import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Manifest, PRContext, PremiseFinding, PremiseResult } from "./_lib/manifest.ts";
import { gitLogS } from "./_lib/git.ts";
import type { RunPaths } from "./_lib/paths.ts";

const COMMON_LIBRARY_SUBSTITUTES: Array<{ pattern: RegExp; library: string; why: string }> = [
	{ pattern: /retry|exponential[\s_-]?backoff/i, library: "tenacity", why: "production-grade retry primitives" },
	{ pattern: /validat\w*\s+model|parse\s+json|schema\s+validation/i, library: "pydantic", why: "model validation" },
	{ pattern: /http\s+client|requests?\.session/i, library: "httpx", why: "already used elsewhere in this codebase" },
	{ pattern: /cli|argument\s+parser/i, library: "click", why: "ergonomic CLI parsing" },
];

export async function runPremiseCheck(
	pi: ExtensionAPI,
	paths: RunPaths,
	pr: PRContext,
	manifest: Manifest,
): Promise<PremiseResult> {
	const findings: PremiseFinding[] = [];

	for (const change of manifest.symbolChanges) {
		if (change.change === "added" && change.isPublic) {
			const grepHit = await reinventionScan(pi, change.symbol);
			if (grepHit) {
				findings.push({
					kind: "reinvention",
					severity: "should-fix",
					file: change.file,
					message: `Added public symbol ${change.symbol} but similar identifier already exists.`,
					evidence: grepHit,
				});
			}
		}
	}

	for (const { pattern, library, why } of COMMON_LIBRARY_SUBSTITUTES) {
		if (pattern.test(pr.body) || pattern.test(pr.title)) {
			findings.push({
				kind: "library-substitute",
				severity: "question",
				message: `The PR description suggests behavior that ${library} already provides (${why}).`,
			});
		}
	}

	for (const change of manifest.symbolChanges) {
		if (change.change === "removed") {
			const introCommit = await gitLogS(pi, change.symbol);
			if (introCommit.trim().length > 0) {
				findings.push({
					kind: "chesterton",
					severity: "question",
					file: change.file,
					message: `Removing ${change.symbol}. Confirm the original purpose before approving.`,
					evidence: introCommit.split("\n").slice(0, 3).join("\n"),
				});
			}
		}
	}

	const bodyHasGoal = pr.body.trim().length > 20;
	const diffTouchedUnrelatedAreas = pr.changedFiles.length > 5;
	if (bodyHasGoal && diffTouchedUnrelatedAreas) {
		findings.push({
			kind: "goal-vs-diff",
			severity: "question",
			message: `Description states a goal but diff spans ${pr.changedFiles.length} files. Verify scope alignment.`,
		});
	}

	const premiseSurvives = !findings.some((f) => f.severity === "must-fix");
	const result: PremiseResult = { findings, premiseSurvives };
	writeFileSync(paths.premise, JSON.stringify(result, null, 2));
	return result;
}

async function reinventionScan(pi: ExtensionAPI, symbol: string): Promise<string | null> {
	const { stdout, code } = await pi.exec("grep", ["-rn", "--include=*.py", `def ${symbol}`, "."]);
	if (code !== 0) return null;
	const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
	return lines.length > 1 ? lines.slice(0, 3).join("\n") : null;
}
