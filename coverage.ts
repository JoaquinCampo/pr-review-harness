import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { ExtensionAPI, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import type { CoverageMatrix, CoverageTier, LensName } from "./_lib/manifest.ts";
import type { RunPaths } from "./_lib/paths.ts";

export type CoverageActor = LensName | "indexer" | "scout" | "call-site-walker" | "user";

function loadOrInit(paths: RunPaths): CoverageMatrix {
	if (existsSync(paths.coverage)) {
		try {
			return JSON.parse(readFileSync(paths.coverage, "utf-8")) as CoverageMatrix;
		} catch {
			/* fall through */
		}
	}
	return { cells: {}, touchedFiles: [] };
}

function save(paths: RunPaths, matrix: CoverageMatrix): void {
	writeFileSync(paths.coverage, JSON.stringify(matrix, null, 2));
}

let coverageWriteQueue: Promise<void> = Promise.resolve();

export function markCoverage(
	paths: RunPaths,
	actor: CoverageActor,
	file: string,
	tier: CoverageTier,
): void {
	coverageWriteQueue = coverageWriteQueue.then(() => {
		const matrix = loadOrInit(paths);
		matrix.cells[actor] = matrix.cells[actor] ?? {};
		matrix.cells[actor][file] = matrix.cells[actor][file] ?? { tiers: [] };
		if (!matrix.cells[actor][file].tiers.includes(tier)) {
			matrix.cells[actor][file].tiers.push(tier);
		}
		save(paths, matrix);
	});
}

export async function flushCoverage(): Promise<void> {
	await coverageWriteQueue;
}

export function markIndexed(paths: RunPaths, files: string[]): void {
	for (const f of files) markCoverage(paths, "indexer", f, "indexed");
}

export function markVerified(paths: RunPaths, file: string, actor: CoverageActor): void {
	markCoverage(paths, actor, file, "verified");
}

export function readCoverage(paths: RunPaths): CoverageMatrix {
	return loadOrInit(paths);
}

export function filesWithoutDeepReview(
	paths: RunPaths,
	requiredLenses: LensName[],
	allFiles: string[],
): Array<{ file: string; missing: LensName[] }> {
	const matrix = loadOrInit(paths);
	const out: Array<{ file: string; missing: LensName[] }> = [];
	for (const file of allFiles) {
		const missing: LensName[] = [];
		for (const lens of requiredLenses) {
			const cell = matrix.cells[lens]?.[file];
			if (!cell || !cell.tiers.includes("deep-reviewed")) missing.push(lens);
		}
		if (missing.length > 0) out.push({ file, missing });
	}
	return out;
}

/**
 * Installs a tool_call observer that records every file the agent loop reads or greps,
 * so the verifier can detect "agent claimed to review file X but never opened it."
 *
 * Returns a teardown function (currently a no-op since `pi.on` is permanent).
 */
export function installCoverageTap(pi: ExtensionAPI, paths: RunPaths): () => void {
	pi.on("tool_call", async (event) => {
		const file = extractFile(event);
		if (!file) return;
		const matrix = loadOrInit(paths);
		if (!matrix.touchedFiles.includes(file)) {
			matrix.touchedFiles.push(file);
			save(paths, matrix);
		}
	});
	return () => {};
}

function extractFile(event: ToolCallEvent): string | null {
	if (isToolCallEventType("read", event)) return event.input.file_path ?? null;
	if (isToolCallEventType("grep", event)) return event.input.path ?? null;
	if (isToolCallEventType("find", event)) return event.input.path ?? null;
	if (isToolCallEventType("ls", event)) return event.input.path ?? null;
	return null;
}
