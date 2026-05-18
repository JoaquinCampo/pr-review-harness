/**
 * PR Review Harness, entry extension.
 *
 * Loads the project's review doctrine (SKILL.md) and registers /review-pr <num>.
 * The command runs a multi-stage pipeline that produces a markdown report at
 * ~/.pi/agent/runs/pr-<num>/REPORT.md for the human reviewer.
 *
 * Pipeline (post-refactor):
 *   fetch → triage → index → predict-then-diff → premise → risk → ripple → scout
 *   → PLANNER (high thinking, decides which (file, lens) tasks to run)
 *   → WORKER FAN-OUT (one (file, lens) per subagent, parallelism=5)
 *   → call-site walk → filter + severity → verifier (plan-driven) → render
 *
 * See ./DESIGN.md for the architecture.
 *
 * Usage: pi -e ~/.pi/agent/extensions/review/review-pr.ts
 *        then inside pi: /review-pr 229
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadDoctrine } from "./_lib/doctrine.ts";
import type { Doctrine } from "./_lib/doctrine.ts";
import { runPaths } from "./_lib/paths.ts";
import { fetchPRContext } from "./fetch.ts";
import { runTriage } from "./triage.ts";
import { predictThenDiff } from "./predict-then-diff.ts";
import { indexPython } from "./indexer-python.ts";
import { runPremiseCheck } from "./premise-check.ts";
import { runRiskScorer } from "./risk-scorer.ts";
import { runRippleAnalysis } from "./ripple-analysis.ts";
import { runScout } from "./scout.ts";
import { runPlanner } from "./planner.ts";
import { runWorkerFanout } from "./lens-worker.ts";
import { runCallSiteWalker } from "./call-site-walker.ts";
import { filterFindings } from "./finding-filter.ts";
import { applySeverityRules } from "./severity-labeler.ts";
import { flushCoverage, installCoverageTap, markIndexed } from "./coverage.ts";
import { runVerifier } from "./verifier.ts";
import { makeHud } from "./hud.ts";
import { renderReport } from "./renderer.ts";
import { teardownCheckout } from "./_lib/worktree.ts";

interface PrSpec {
	prNum: string;
	repo?: string;
}

function parsePrSpec(raw: string): PrSpec | null {
	const s = raw.trim();
	if (!s) return null;

	const urlMatch = s.match(/^https?:\/\/(?:www\.)?github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/i);
	if (urlMatch) return { repo: urlMatch[1], prNum: urlMatch[2] };

	const shortMatch = s.match(/^([^/\s]+\/[^/\s#]+)#(\d+)$/);
	if (shortMatch) return { repo: shortMatch[1], prNum: shortMatch[2] };

	const numMatch = s.match(/^#?(\d+)$/);
	if (numMatch) return { prNum: numMatch[1] };

	return null;
}

export default function (pi: ExtensionAPI) {
	let doctrine: Doctrine;
	try {
		doctrine = loadDoctrine();
	} catch (err) {
		console.error(`[review-pr] ${(err as Error).message}`);
		console.error("[review-pr] The /review-pr command will not be registered.");
		return;
	}

	pi.registerCommand("review-pr", {
		description: "Doctrine-driven PR review (usage: /review-pr <num | url | owner/repo#num>)",
		handler: async (args, ctx) => {
			const parsed = parsePrSpec(args);
			if (!parsed) {
				ctx.ui.notify(
					"Usage: /review-pr <pr-number | github-url | owner/repo#num>",
					"warning",
				);
				return;
			}
			const { prNum, repo } = parsed;

			const paths = runPaths(prNum);
			const hud = makeHud(pi, ctx, { prNum: String(prNum), paths });
			installCoverageTap(pi, paths);

			let checkoutMode: "worktree" | "clone" | null = null;
			try {
				hud.stage("fetch");
				if (repo) hud.note(`repo: ${repo}`);
				const fetched = await fetchPRContext(pi, paths, prNum, repo, ctx.cwd);
				const pr = fetched.pr;
				checkoutMode = fetched.checkoutMode;
				hud.note(`worktree: ${pr.repoPath} (${checkoutMode})`);

				hud.stage("triage");
				const tier = runTriage(paths, pr);
				hud.note(`tier=${tier.tier} triggers=[${tier.triggers.join(",")}]`);

				if (tier.tier === "trivial") {
					const verdict = { kind: "approve" as const, notVerified: [], rationale: "Trivial PR." };
					renderReport(paths, { pr, tier, findings: [], verdict });
					hud.note(`Report: ${paths.report}`);
					hud.clear();
					return;
				}
				if (tier.bundleSplit) {
					const verdict = {
						kind: "responsible-non-review" as const,
						notVerified: ["Possible trivial+high-risk bundle; harness recused per doctrine."],
						rationale: "Bundled PR. Ask for a split.",
					};
					renderReport(paths, { pr, tier, findings: [], verdict });
					hud.note(`Report: ${paths.report}`);
					hud.clear();
					return;
				}

				hud.stage("index");
				const manifest = await indexPython(pi, paths, pr);
				markIndexed(paths, manifest.files.map((f) => f.path));

				hud.stage("predict-then-diff");
				const { prediction, surprises } = await predictThenDiff(pi, paths, pr, manifest);

				hud.stage("premise");
				const premise = await runPremiseCheck(pi, paths, pr, manifest);
				if (!premise.premiseSurvives) {
					const verdict = {
						kind: "needs-changes" as const,
						notVerified: ["Lenses skipped because premise did not survive."],
						rationale: "Premise check produced must-fix findings.",
					};
					renderReport(paths, {
						pr,
						tier,
						prediction,
						surprises,
						manifest,
						premise,
						findings: [],
						verdict,
					});
					hud.note(`Report: ${paths.report}`);
					hud.clear();
					return;
				}

				hud.stage("risk");
				const risk = runRiskScorer(paths, pr, manifest, tier.tier);

				hud.stage("ripple");
				const ripples = runRippleAnalysis(paths, manifest);

				hud.stage("scout");
				const summaries = await runScout(pi, paths, manifest, pr);
				void summaries;

				hud.stage("planner");
				const plan = await runPlanner(pi, paths, pr, manifest, surprises, risk, ripples);
				hud.plan(plan);
				hud.note(`plan: ${plan.tasks.length} task(s), ${plan.excluded.length} excluded`);

				hud.stage("worker fan-out");
				const workerResults = await runWorkerFanout(
					pi,
					paths,
					doctrine,
					manifest,
					pr,
					plan,
					(done, total) => hud.workerProgress(done, total),
				);
				const lensFindings = workerResults.flatMap((r) => r.findings);
				hud.finding(lensFindings.length);

				hud.stage("call-site walk");
				const callSiteChecks = await runCallSiteWalker(pi, paths, manifest, pr);

				hud.stage("filter + severity");
				const filtered = filterFindings(doctrine, lensFindings);
				const labeled = applySeverityRules(paths, filtered);
				hud.finding(labeled.length);

				hud.stage("verify");
				await flushCoverage();
				const verdict = runVerifier(paths, plan, workerResults, labeled, risk);

				hud.stage("render");
				renderReport(paths, {
					pr,
					tier,
					prediction,
					surprises,
					manifest,
					premise,
					risk,
					ripples,
					plan,
					workerResults: workerResults.map((r) => ({
						file: r.task.file,
						lens: r.task.lens,
						closing: r.closing,
					})),
					callSiteChecks,
					findings: labeled,
					verdict,
				});
				hud.verdict(verdict.kind);
				hud.note(`Report: ${paths.report} (verdict: ${verdict.kind})`);
				hud.clear();
			} catch (err) {
				hud.note(`error: ${(err as Error).message}`);
				ctx.ui.notify(`[review-pr] failed: ${(err as Error).message}`, "error");
				hud.clear();
				throw err;
			} finally {
				if (checkoutMode) {
					try {
						await teardownCheckout(pi, {
							path: paths.worktree,
							localRepoCwd: ctx.cwd,
							mode: checkoutMode,
						});
					} catch {
						/* best-effort cleanup */
					}
				}
			}
		},
	});
}
