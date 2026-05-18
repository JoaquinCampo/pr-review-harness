import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PRContext, PRFile } from "./_lib/manifest.ts";
import { ghPrDiff, ghPrView } from "./_lib/gh.ts";
import type { RunPaths } from "./_lib/paths.ts";
import { ensureCheckout } from "./_lib/worktree.ts";

export interface FetchResult {
	pr: PRContext;
	checkoutMode: "worktree" | "clone";
}

export async function fetchPRContext(
	pi: ExtensionAPI,
	paths: RunPaths,
	prNum: number | string,
	repo: string | undefined,
	cwd: string,
): Promise<FetchResult> {
	const [view, diff] = await Promise.all([ghPrView(pi, prNum, repo), ghPrDiff(pi, prNum, repo)]);

	const resolvedRepo =
		repo ??
		(view.headRepositoryOwner && view.headRepository
			? `${view.headRepositoryOwner.login}/${view.headRepository.name}`
			: "");
	if (!resolvedRepo) {
		throw new Error("Could not determine repo for PR. Pass an owner/repo or URL.");
	}

	const files: PRFile[] = (view.files ?? []).map((f) => ({
		path: f.path,
		additions: f.additions,
		deletions: f.deletions,
		status: classifyStatus(f, diff),
	}));

	const { path: worktreePath, mode } = await ensureCheckout(pi, {
		repo: resolvedRepo,
		headSha: view.headRefOid,
		baseSha: view.baseRefOid,
		targetPath: paths.worktree,
		localRepoCwd: cwd,
	});

	const pr: PRContext = {
		number: view.number,
		title: view.title,
		body: view.body ?? "",
		author: view.author?.login ?? "unknown",
		baseRef: view.baseRefName,
		headRef: view.headRefName,
		baseSha: view.baseRefOid,
		headSha: view.headRefOid,
		repo: resolvedRepo,
		repoPath: worktreePath,
		linkedIssues: (view.closingIssuesReferences ?? []).map((i) => ({
			number: i.number,
			title: i.title,
			body: i.body,
		})),
		ciStatus: (view.statusCheckRollup ?? []).map((s) => ({
			name: s.name,
			conclusion: s.conclusion,
		})),
		changedFiles: files.map((f) => f.path),
		files,
		additions: view.additions,
		deletions: view.deletions,
		rawDiff: diff,
	};

	writeFileSync(paths.prContext, JSON.stringify(pr, null, 2));
	return { pr, checkoutMode: mode };
}

/**
 * gh's per-file API does not expose status. Infer it from the raw diff hunks:
 * `--- /dev/null` => added; `+++ /dev/null` => removed; otherwise modified.
 * Rename detection is approximate; we collapse to "renamed" only when the
 * diff explicitly carries a `rename from`/`rename to` header for this path.
 */
function classifyStatus(file: { path: string }, diff: string): PRFile["status"] {
	const lines = diff.split("\n");
	let inFileHunk = false;
	let renameSeen = false;
	let addedNull = false;
	let removedNull = false;
	for (const line of lines) {
		if (line.startsWith("diff --git ")) {
			if (inFileHunk) break;
			inFileHunk = pathInHeader(line, file.path);
			renameSeen = false;
			addedNull = false;
			removedNull = false;
			continue;
		}
		if (!inFileHunk) continue;
		if (line.startsWith("rename from ") || line.startsWith("rename to ")) {
			renameSeen = true;
		} else if (line.startsWith("--- /dev/null")) {
			addedNull = true;
		} else if (line.startsWith("+++ /dev/null")) {
			removedNull = true;
		}
	}
	if (renameSeen) return "renamed";
	if (addedNull) return "added";
	if (removedNull) return "removed";
	return "modified";
}

function pathInHeader(diffHeader: string, path: string): boolean {
	return diffHeader.includes(`a/${path}`) || diffHeader.includes(`b/${path}`);
}
