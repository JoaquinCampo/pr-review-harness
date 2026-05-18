import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export async function gitLogS(pi: ExtensionAPI, term: string, opts?: { maxCount?: number; cwd?: string }): Promise<string> {
	const args = ["log", `-S${term}`, "--oneline", `--max-count=${opts?.maxCount ?? 5}`];
	const { stdout, code } = await pi.exec("git", args, opts?.cwd ? { cwd: opts.cwd } : undefined);
	return code === 0 ? stdout : "";
}

export async function gitShow(pi: ExtensionAPI, sha: string, opts?: { cwd?: string }): Promise<string> {
	const { stdout, code } = await pi.exec("git", ["show", "--stat", sha], opts?.cwd ? { cwd: opts.cwd } : undefined);
	return code === 0 ? stdout : "";
}

export async function gitBlame(pi: ExtensionAPI, file: string, line: number, opts?: { cwd?: string }): Promise<string> {
	const { stdout, code } = await pi.exec(
		"git",
		["blame", "-L", `${line},${line}`, "--porcelain", file],
		opts?.cwd ? { cwd: opts.cwd } : undefined,
	);
	return code === 0 ? stdout : "";
}
