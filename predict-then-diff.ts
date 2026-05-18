import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Manifest, PRContext, PredictedScope, Surprise } from "./_lib/manifest.ts";
import type { RunPaths } from "./_lib/paths.ts";
import { extractJsonObjects, runSubagent } from "./_lib/subagent.ts";

const PREDICT_SYSTEM_PROMPT = `You produce a "predicted change set" for a PR review harness, BEFORE seeing the diff.

You will be given ONLY the PR description and the body of any linked issue. You have NO tools and NO access to the codebase. Do not pretend to read files.

Predict, from the description alone, which files and symbols a competent author would touch if they did what they said. Be specific where the description is specific. It is OK to be wrong. The goal is to surface surprises later when the diff is compared to your prediction.

Output exactly ONE JSON object (no prose, no markdown fences):
{
  "expectedFiles": ["<glob-ish path or partial path>", ...],
  "expectedSymbols": ["<dotted symbol path>", ...],
  "expectedTests": ["<test file or test path>", ...],
  "rationale": "<one paragraph explaining your prediction>"
}

Rules:
- Predict at most 12 files. Quality over quantity.
- "expectedFiles" entries should be path substrings, not absolute paths.
- If the description gives no information, return empty arrays and a one-sentence rationale.
- Do not output anything other than the single JSON object.`;

export async function predictThenDiff(
	pi: ExtensionAPI,
	paths: RunPaths,
	pr: PRContext,
	manifest: Manifest,
): Promise<{ prediction: PredictedScope; surprises: Surprise[] }> {
	const prediction = await predictFromDescription(pi, paths, pr);
	writeFileSync(paths.prediction, JSON.stringify(prediction, null, 2));
	const surprises = diffPredictionAgainstManifest(prediction, manifest, pr);
	writeFileSync(paths.surprises, JSON.stringify(surprises, null, 2));
	return { prediction, surprises };
}

async function predictFromDescription(
	pi: ExtensionAPI,
	paths: RunPaths,
	pr: PRContext,
): Promise<PredictedScope> {
	const inputPacket = buildInputPacket(pr);
	const res = await runSubagent(pi, {
		label: "predict",
		systemPrompt: PREDICT_SYSTEM_PROMPT,
		inputPacket,
		trigger: "Emit the JSON prediction now.",
		tools: [],
		cwd: pr.repoPath,
		logsDir: paths.logsDir,
		thinking: "low",
		timeoutMs: 120_000,
	});

	const objs = extractJsonObjects(res.stdout);
	const candidate = objs.find(isPrediction);
	if (!candidate) {
		return {
			expectedFiles: [],
			expectedSymbols: [],
			expectedTests: [],
			rationale: `Prediction subagent returned no parseable JSON (code=${res.code}). See ${paths.logsDir}/predict.stdout.txt.`,
		};
	}
	return candidate as PredictedScope;
}

function buildInputPacket(pr: PRContext): string {
	const parts: string[] = [];
	parts.push(`# PR #${pr.number} -- ${pr.title}`);
	parts.push(`Author: ${pr.author}`);
	parts.push(`Branch: ${pr.headRef} -> ${pr.baseRef}`);
	parts.push("");
	parts.push(`## Description`);
	parts.push(pr.body && pr.body.trim().length > 0 ? pr.body : "(no description provided)");
	if (pr.linkedIssues.length > 0) {
		parts.push("");
		parts.push(`## Linked issues`);
		for (const issue of pr.linkedIssues) {
			parts.push(`### #${issue.number} ${issue.title}`);
			parts.push(issue.body || "(no body)");
		}
	}
	return parts.join("\n");
}

function isPrediction(o: unknown): o is PredictedScope {
	if (!o || typeof o !== "object") return false;
	const r = o as Record<string, unknown>;
	return (
		Array.isArray(r.expectedFiles) &&
		Array.isArray(r.expectedSymbols) &&
		Array.isArray(r.expectedTests) &&
		typeof r.rationale === "string"
	);
}

function diffPredictionAgainstManifest(
	prediction: PredictedScope,
	manifest: Manifest,
	pr: PRContext,
): Surprise[] {
	const surprises: Surprise[] = [];
	const actualFiles = new Set(pr.changedFiles);
	for (const expected of prediction.expectedFiles) {
		const matched = [...actualFiles].some((f) => f.toLowerCase().includes(expected.toLowerCase()));
		if (!matched) {
			surprises.push({
				kind: "missing",
				target: expected,
				note: "Description implied this file should change; the diff does not touch it.",
			});
		}
	}
	const predictedTouches = new Set(prediction.expectedFiles.map((p) => p.toLowerCase()));
	for (const f of actualFiles) {
		const lower = f.toLowerCase();
		const isPredicted = [...predictedTouches].some((p) => lower.includes(p));
		const isTest = /\btests?\b/.test(f);
		if (!isPredicted && !isTest && prediction.expectedFiles.length > 0) {
			surprises.push({
				kind: "unexpected",
				target: f,
				note: "Diff touches this file but the description gave no reason to expect it.",
			});
		}
	}

	const actualSymbols = new Set(manifest.symbolChanges.map((s) => s.symbol.split(".").pop()).filter(Boolean));
	for (const expected of prediction.expectedSymbols) {
		const leaf = expected.split(".").pop() ?? expected;
		if (!actualSymbols.has(leaf)) {
			surprises.push({
				kind: "missing",
				target: expected,
				note: "Description implied this symbol would change; the indexer did not see it.",
			});
		}
	}

	return surprises;
}
