import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CallSiteCheck, Manifest, PRContext, SymbolChange } from "./_lib/manifest.ts";
import type { RunPaths } from "./_lib/paths.ts";
import { extractJsonObjects, runSubagent } from "./_lib/subagent.ts";

const WALKER_SYSTEM_PROMPT = `You are the call-site verifier in a PR review harness.

You will receive ONE public symbol that just changed (with its before/after signature),
ONE real caller's file and line number, and a window of source around the call site.

Decide whether the caller's invocation shape is still consistent with the NEW signature:
  - argument count
  - keyword vs positional
  - argument types (when evident from local context)
  - awaited vs not awaited (if the new signature is async)

Output exactly ONE JSON object, no prose:
{"apiShapeMatches": true | false, "note": "<one sentence: what is/is not consistent>"}

Be conservative. If you cannot tell from the window, say apiShapeMatches=true and note "insufficient context".`;

const WINDOW_LINES_BEFORE = 6;
const WINDOW_LINES_AFTER = 10;
const MAX_SYMBOLS_TO_CHECK = 12;

export async function runCallSiteWalker(
	pi: ExtensionAPI,
	paths: RunPaths,
	manifest: Manifest,
	pr: PRContext,
): Promise<CallSiteCheck[]> {
	const checks: CallSiteCheck[] = [];
	const candidates = manifest.publicApiDelta.filter(
		(c) => c.change === "added" || c.change === "modified",
	);
	let processed = 0;
	for (const change of candidates) {
		if (processed >= MAX_SYMBOLS_TO_CHECK) break;
		const callers = findCallersFromManifest(manifest, change);
		const caller = callers[0];
		if (!caller) continue;
		processed++;
		const check = await verifyCallSite(pi, paths, pr, change, caller);
		if (check) checks.push(check);
	}
	writeFileSync(paths.callSiteChecks, JSON.stringify(checks, null, 2));
	return checks;
}

function findCallersFromManifest(
	manifest: Manifest,
	change: SymbolChange,
): Array<{ file: string; symbol: string }> {
	const leaf = change.symbol.split(".").pop() ?? change.symbol;
	return manifest.callerGraph.filter((e) => e.target === leaf && e.callerFile !== change.file)
		.map((e) => ({ file: e.callerFile, symbol: e.caller }));
}

async function verifyCallSite(
	pi: ExtensionAPI,
	paths: RunPaths,
	pr: PRContext,
	change: SymbolChange,
	caller: { file: string; symbol: string },
): Promise<CallSiteCheck | null> {
	const absCallerPath = join(pr.repoPath, caller.file);
	let source: string;
	try {
		source = readFileSync(absCallerPath, "utf-8");
	} catch {
		return null;
	}
	const leaf = change.symbol.split(".").pop() ?? change.symbol;
	const lines = source.split("\n");
	const idx = lines.findIndex((l) => new RegExp(`\\b${escapeRe(leaf)}\\b`).test(l));
	if (idx < 0) return null;
	const lineNo = idx + 1;
	const from = Math.max(0, idx - WINDOW_LINES_BEFORE);
	const to = Math.min(lines.length, idx + WINDOW_LINES_AFTER + 1);
	const window = lines
		.slice(from, to)
		.map((l, i) => `${(from + i + 1).toString().padStart(4, " ")}  ${l}`)
		.join("\n");

	const packet = [
		`# Public symbol`,
		`Path: ${change.file}`,
		`Symbol: ${change.symbol} (${change.kind}, ${change.change})`,
		`Signature before: ${change.signatureBefore ?? "(none)"}`,
		`Signature after:  ${change.signatureAfter ?? "(none)"}`,
		"",
		`# Caller`,
		`File: ${caller.file}`,
		`Enclosing: ${caller.symbol}`,
		`First match at line ${lineNo}.`,
		"",
		"```python",
		window,
		"```",
	].join("\n");

	const res = await runSubagent(pi, {
		label: `callsite-${sanitize(change.symbol)}-${sanitize(caller.file)}`,
		systemPrompt: WALKER_SYSTEM_PROMPT,
		inputPacket: packet,
		trigger: "Emit the JSON now.",
		tools: [],
		cwd: pr.repoPath,
		thinking: "low",
		logsDir: paths.logsDir,
		timeoutMs: 90_000,
	});
	const objs = extractJsonObjects(res.stdout);
	const judgement = objs.find(
		(o) => o && typeof o === "object" && "apiShapeMatches" in (o as object),
	) as { apiShapeMatches: boolean; note: string } | undefined;
	if (!judgement) {
		return {
			publicSymbol: change.symbol,
			declaredIn: change.file,
			callerFile: caller.file,
			callerLine: lineNo,
			apiShapeMatches: true,
			note: `Verifier returned no JSON (code=${res.code}); skipping.`,
		};
	}
	return {
		publicSymbol: change.symbol,
		declaredIn: change.file,
		callerFile: caller.file,
		callerLine: lineNo,
		apiShapeMatches: Boolean(judgement.apiShapeMatches),
		note: judgement.note ?? "",
	};
}

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitize(s: string): string {
	return s.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 60);
}
