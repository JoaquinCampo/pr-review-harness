import { existsSync, rmSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Materialize a checkout of `headSha` at `targetPath`.
 *
 * Strategy:
 *   - If `localRepoCwd` is provided AND its origin matches the PR's repo, create
 *     a git worktree at targetPath checked out at headSha. This is cheap.
 *   - Otherwise, shallow clone the repo via gh and check out headSha.
 *
 * Returns the absolute path to the materialized checkout (== targetPath).
 */
export async function ensureCheckout(
	pi: ExtensionAPI,
	opts: {
		repo: string;
		headSha: string;
		baseSha: string;
		targetPath: string;
		localRepoCwd?: string;
	},
): Promise<{ path: string; mode: "worktree" | "clone" }> {
	const { repo, headSha, baseSha, targetPath, localRepoCwd } = opts;

	if (existsSync(targetPath)) {
		rmSync(targetPath, { recursive: true, force: true });
	}

	if (localRepoCwd) {
		const matches = await localRepoMatches(pi, localRepoCwd, repo);
		if (matches) {
			await fetchSha(pi, localRepoCwd, headSha);
			await fetchSha(pi, localRepoCwd, baseSha);
			const { stderr, code } = await pi.exec(
				"git",
				["worktree", "add", "--detach", targetPath, headSha],
				{ cwd: localRepoCwd },
			);
			if (code !== 0) {
				throw new Error(`git worktree add failed: ${stderr}`);
			}
			return { path: targetPath, mode: "worktree" };
		}
	}

	const { stderr: cloneErr, code: cloneCode } = await pi.exec("gh", [
		"repo",
		"clone",
		repo,
		targetPath,
		"--",
		"--quiet",
	]);
	if (cloneCode !== 0) {
		throw new Error(`gh repo clone failed: ${cloneErr}`);
	}
	await fetchSha(pi, targetPath, headSha);
	await fetchSha(pi, targetPath, baseSha);
	const { stderr: coErr, code: coCode } = await pi.exec(
		"git",
		["checkout", "--detach", headSha],
		{ cwd: targetPath },
	);
	if (coCode !== 0) {
		throw new Error(`git checkout failed: ${coErr}`);
	}
	return { path: targetPath, mode: "clone" };
}

async function localRepoMatches(
	pi: ExtensionAPI,
	cwd: string,
	repo: string,
): Promise<boolean> {
	const { stdout, code } = await pi.exec(
		"gh",
		["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
		{ cwd },
	);
	if (code !== 0) return false;
	return stdout.trim().toLowerCase() === repo.toLowerCase();
}

async function fetchSha(pi: ExtensionAPI, cwd: string, sha: string): Promise<void> {
	const { code } = await pi.exec("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd });
	if (code === 0) return;
	await pi.exec("git", ["fetch", "origin", sha, "--depth=1"], { cwd });
}

/**
 * Remove a worktree (or cloned directory) created by ensureCheckout.
 * Safe to call even if `path` does not exist. For worktrees, also prunes
 * the parent repo's worktree list.
 */
export async function teardownCheckout(
	pi: ExtensionAPI,
	opts: { path: string; localRepoCwd?: string; mode: "worktree" | "clone" },
): Promise<void> {
	const { path, mode, localRepoCwd } = opts;
	if (mode === "worktree" && localRepoCwd) {
		await pi.exec("git", ["worktree", "remove", "--force", path], { cwd: localRepoCwd });
		await pi.exec("git", ["worktree", "prune"], { cwd: localRepoCwd });
		return;
	}
	if (existsSync(path)) rmSync(path, { recursive: true, force: true });
}
