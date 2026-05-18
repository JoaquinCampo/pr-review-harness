import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Manifest, PRContext } from "./_lib/manifest.ts";
import type { RunPaths } from "./_lib/paths.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEXER_SCRIPT = join(HERE, "_lib", "indexer.py");

export async function indexPython(
	pi: ExtensionAPI,
	paths: RunPaths,
	pr: PRContext,
): Promise<Manifest> {
	if (!existsSync(INDEXER_SCRIPT)) {
		throw new Error(
			`indexer.py not found at ${INDEXER_SCRIPT}. The review extension expects its _lib/indexer.py sibling to exist on disk.`,
		);
	}
	const { stdout, stderr, code } = await pi.exec(
		"python3",
		[INDEXER_SCRIPT, pr.repoPath, pr.baseSha, pr.headSha, paths.manifest],
		{ cwd: pr.repoPath },
	);
	if (code !== 0) {
		throw new Error(
			`indexer.py failed (${code}): ${stderr || stdout || "no output"}`,
		);
	}
	const manifest = JSON.parse(readFileSync(paths.manifest, "utf-8")) as Manifest;
	writeFileSync(paths.manifest, JSON.stringify(manifest, null, 2));
	return manifest;
}
