import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export async function ghJson<T = unknown>(pi: ExtensionAPI, args: string[]): Promise<T> {
	const { stdout, stderr, code } = await pi.exec("gh", args);
	if (code !== 0) {
		throw new Error(`gh ${args.join(" ")} failed (${code}): ${stderr}`);
	}
	return JSON.parse(stdout) as T;
}

export async function ghText(pi: ExtensionAPI, args: string[]): Promise<string> {
	const { stdout, stderr, code } = await pi.exec("gh", args);
	if (code !== 0) {
		throw new Error(`gh ${args.join(" ")} failed (${code}): ${stderr}`);
	}
	return stdout;
}

const PR_VIEW_FIELDS = [
	"number",
	"title",
	"body",
	"author",
	"baseRefName",
	"headRefName",
	"baseRefOid",
	"headRefOid",
	"additions",
	"deletions",
	"files",
	"closingIssuesReferences",
	"statusCheckRollup",
	"headRepository",
	"headRepositoryOwner",
].join(",");

export interface GhPrFile {
	path: string;
	additions: number;
	deletions: number;
}

export interface GhPrView {
	number: number;
	title: string;
	body: string;
	author: { login: string };
	baseRefName: string;
	headRefName: string;
	baseRefOid: string;
	headRefOid: string;
	additions: number;
	deletions: number;
	files: GhPrFile[];
	closingIssuesReferences: Array<{ number: number; title: string; body: string }>;
	statusCheckRollup: Array<{ name: string; conclusion: string; detailsUrl?: string }>;
	headRepository?: { name: string };
	headRepositoryOwner?: { login: string };
}

function repoArgs(repo?: string): string[] {
	return repo ? ["--repo", repo] : [];
}

export async function ghPrView(
	pi: ExtensionAPI,
	prNum: number | string,
	repo?: string,
): Promise<GhPrView> {
	return ghJson<GhPrView>(pi, [
		"pr",
		"view",
		String(prNum),
		...repoArgs(repo),
		"--json",
		PR_VIEW_FIELDS,
	]);
}

export async function ghPrDiff(
	pi: ExtensionAPI,
	prNum: number | string,
	repo?: string,
): Promise<string> {
	return ghText(pi, ["pr", "diff", String(prNum), ...repoArgs(repo)]);
}

export async function ghCurrentRepo(pi: ExtensionAPI, cwd?: string): Promise<string | null> {
	const { stdout, code } = await pi.exec(
		"gh",
		["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
		cwd ? { cwd } : undefined,
	);
	if (code !== 0) return null;
	const v = stdout.trim();
	return v.length > 0 ? v : null;
}
