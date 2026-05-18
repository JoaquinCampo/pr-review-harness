import { writeFileSync } from "node:fs";
import type { LensFinding } from "./_lib/manifest.ts";
import type { RunPaths } from "./_lib/paths.ts";

export function applySeverityRules(paths: RunPaths, findings: LensFinding[]): LensFinding[] {
	const out: LensFinding[] = findings.map((f) => ({ ...f }));
	for (const f of out) {
		if (f.severity === "must-fix" && !mustFixQualityBarMet(f)) {
			f.severity = "question";
			f.rationale = `[downgraded: must-fix quality bar not met -- missing failureMode/codePath/minimalFix] ${f.rationale}`;
		}
	}
	writeFileSync(paths.findingsFinal, JSON.stringify(out, null, 2));
	return out;
}

function mustFixQualityBarMet(f: LensFinding): boolean {
	return (
		typeof f.failureMode === "string" &&
		f.failureMode.length > 0 &&
		typeof f.codePath === "string" &&
		f.codePath.length > 0 &&
		typeof f.minimalFix === "string" &&
		f.minimalFix.length > 0
	);
}
