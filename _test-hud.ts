/**
 * Test harness for the review HUD.
 *
 * Loads with pi -e and registers /test-hud that drives makeHud through a
 * scripted sequence of states so the widget can be visually inspected
 * without running the full review pipeline.
 *
 * Usage:
 *   pi -e ~/.pi/agent/extensions/review/_test-hud.ts
 *   then: /test-hud
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { makeHud } from "./hud.ts";
import type { ReviewPlan } from "./_lib/manifest.ts";
import { runPaths } from "./_lib/paths.ts";

const STAGES = [
	"fetch",
	"triage",
	"index",
	"predict-then-diff",
	"premise",
	"risk",
	"ripple",
	"scout",
	"planner",
	"worker fan-out",
	"call-site walk",
	"filter + severity",
	"verify",
	"render",
];

export default function (pi: ExtensionAPI) {
	pi.registerCommand("test-hud", {
		description: "Drive the review HUD through a scripted sequence",
		handler: async (_args, ctx) => {
			const prNum = "999";
			const paths = runPaths(prNum);
			const hud = makeHud(pi, ctx, { prNum, paths });

			const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

			for (let i = 0; i < 9; i++) {
				hud.stage(STAGES[i]);
				if (i === 3) hud.note("tier=high-risk triggers=[risk-surface:migration,risk-surface:schema]");
				if (i === 8) {
					const plan: ReviewPlan = {
						tasks: Array.from({ length: 7 }, (_, j) => ({
							file: `path/to/file${j}.py`,
							lens: "scope" as const,
							thinking: "low" as const,
							reason: "test",
						})),
						excluded: [{ file: "README.md", reason: "docs only" }],
					};
					hud.plan(plan);
					hud.note(`plan: ${plan.tasks.length} task(s), ${plan.excluded.length} excluded`);
				}
				await sleep(1200);
			}

			hud.stage("worker fan-out");
			for (let d = 0; d <= 7; d++) {
				hud.workerProgress(d, 7);
				await sleep(700);
			}
			hud.finding(3);

			for (let i = 10; i < 14; i++) {
				hud.stage(STAGES[i]);
				await sleep(900);
			}

			hud.verdict("needs-changes");
			hud.note(`Report: ${paths.report} (verdict: needs-changes)`);
		},
	});
}
