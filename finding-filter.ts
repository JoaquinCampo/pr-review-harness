import type { Doctrine } from "./_lib/doctrine.ts";
import type { LensFinding } from "./_lib/manifest.ts";

const IGNORE_PATTERNS: Array<{ test: (f: LensFinding) => boolean; reason: string }> = [
	{
		test: (f) => /\b(style|formatting|import\s+order|whitespace|lint)\b/i.test(f.rationale),
		reason: "style / formatting (lint's job per doctrine)",
	},
	{
		test: (f) =>
			f.severity === "nit" &&
			/(rename|naming|variable\s+name)/i.test(f.rationale) &&
			!/misleading/i.test(f.rationale),
		reason: "naming nit not flagged as misleading",
	},
	{
		test: (f) => /\bi\s+would\s+have\s+written\b/i.test(f.rationale),
		reason: "preference, not defect",
	},
	{
		test: (f) =>
			/\b(what\s+if\s+we\s+need|future|might\s+want|consider\s+adding)\b/i.test(f.rationale) &&
			f.severity !== "must-fix",
		reason: "speculative YAGNI",
	},
];

export function filterFindings(doctrine: Doctrine, findings: LensFinding[]): LensFinding[] {
	void doctrine;
	const kept: LensFinding[] = [];
	for (const f of findings) {
		const drop = IGNORE_PATTERNS.find((p) => p.test(f));
		if (drop) continue;
		kept.push(f);
	}
	return kept;
}
