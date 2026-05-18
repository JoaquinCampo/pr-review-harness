import { writeFileSync } from "node:fs";
import type { PRContext, TierResult } from "./_lib/manifest.ts";
import type { RunPaths } from "./_lib/paths.ts";
import { triageFromContext } from "./_lib/rules.ts";

export function runTriage(paths: RunPaths, pr: PRContext): TierResult {
	const result = triageFromContext({ pr });
	writeFileSync(paths.tier, JSON.stringify(result, null, 2));
	return result;
}
