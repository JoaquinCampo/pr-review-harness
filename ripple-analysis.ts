import { writeFileSync } from "node:fs";
import type { Manifest, RippleEffect, RippleResult } from "./_lib/manifest.ts";
import type { RunPaths } from "./_lib/paths.ts";

export function runRippleAnalysis(paths: RunPaths, manifest: Manifest): RippleResult {
	const changedSymbols = new Set(manifest.symbolChanges.map((s) => s.symbol));
	const effects: RippleEffect[] = [];

	for (const edge of manifest.callerGraph) {
		if (!changedSymbols.has(edge.caller) && changedSymbols.has(edge.target)) {
			const sourceChange = manifest.symbolChanges.find((s) => s.symbol === edge.target);
			if (!sourceChange) continue;
			effects.push({
				source: sourceChange,
				affectedFile: edge.callerFile,
				affectedSymbol: edge.caller,
				kind: "unchanged-caller",
				note: `${edge.caller} calls ${edge.target}, which was ${sourceChange.change} in this PR.`,
			});
		}
	}

	for (const hit of manifest.typeImpact) {
		effects.push({
			source: manifest.symbolChanges[0] ?? {
				file: hit.file,
				symbol: hit.symbol,
				kind: "type",
				change: "modified",
				isPublic: true,
			},
			affectedFile: hit.file,
			affectedSymbol: hit.symbol,
			kind: "type-dependent",
			note: hit.reason,
		});
	}

	for (const mig of manifest.migrations) {
		effects.push({
			source: {
				file: mig.file,
				symbol: "(migration)",
				kind: "module-level",
				change: "added",
				isPublic: true,
			},
			affectedFile: "(database schema)",
			affectedSymbol: "(consumers)",
			kind: "schema-consumer",
			note: `Schema migration ${mig.file}: every consumer of the changed tables/columns is potentially affected.`,
		});
	}

	const result: RippleResult = { effects };
	writeFileSync(paths.ripples, JSON.stringify(result, null, 2));
	return result;
}
