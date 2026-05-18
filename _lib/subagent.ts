import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExecOptions } from "@earendil-works/pi-coding-agent";

export interface SubagentOptions {
	/** Display name used in logs/file names. */
	label: string;
	/** System prompt content (doctrine + lens definition + output contract). */
	systemPrompt: string;
	/** Input packet content shown to the agent BEFORE the trigger. Becomes a markdown attachment. */
	inputPacket: string;
	/** Short trigger message ("Begin.", "Apply your lens.", etc). */
	trigger: string;
	/** Whitelist of tool names. Pass [] for no tools. */
	tools: string[];
	/** Working directory for the subagent (worktree root). */
	cwd: string;
	/** Optional model pattern (e.g. "haiku" for the scout pass). */
	model?: string;
	/** Optional thinking level. */
	thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
	/** Directory under which logs (stdout/stderr) are written. */
	logsDir: string;
	/** Timeout in milliseconds. */
	timeoutMs?: number;
}

export interface SubagentResult {
	stdout: string;
	stderr: string;
	code: number;
	timedOut: boolean;
}

/**
 * Spawn `pi -p` as a child process with a custom system prompt and tool
 * allowlist. The child runs in print mode (no TUI), ephemeral session
 * (--no-session), and skips extension/skill/context discovery so it starts
 * from a clean state.
 *
 * The parent's session is not affected.
 */
export async function runSubagent(
	pi: ExtensionAPI,
	opts: SubagentOptions,
): Promise<SubagentResult> {
	mkdirSync(opts.logsDir, { recursive: true });
	const safeLabel = opts.label.replace(/[^A-Za-z0-9_.-]+/g, "_");
	const promptPath = join(opts.logsDir, `${safeLabel}.system.md`);
	const inputPath = join(opts.logsDir, `${safeLabel}.input.md`);
	const stdoutPath = join(opts.logsDir, `${safeLabel}.stdout.txt`);
	const stderrPath = join(opts.logsDir, `${safeLabel}.stderr.txt`);

	writeFileSync(promptPath, opts.systemPrompt);
	writeFileSync(inputPath, opts.inputPacket);

	const args: string[] = [
		"-p",
		"--no-extensions",
		"--no-skills",
		"--no-context-files",
		"--no-prompt-templates",
		"--no-themes",
		"--no-session",
		"--system-prompt",
		promptPath,
	];
	// Pin to openai-codex/gpt-5.5 by default. Without --model the child can
	// fall through to providers without API keys (saw "amazon-bedrock no API key"
	// errors when relying on settings.json defaults); an explicit provider/model
	// avoids that.
	args.push("--model", opts.model ?? "openai-codex/gpt-5.5");
	if (opts.thinking) args.push("--thinking", opts.thinking);
	if (opts.tools.length === 0) {
		args.push("--no-tools");
	} else {
		args.push("--tools", opts.tools.join(","));
	}
	// Attach the input packet as a file reference, then the trigger.
	args.push(`@${inputPath}`);
	args.push(opts.trigger);

	const execOpts: ExecOptions = { cwd: opts.cwd };
	if (opts.timeoutMs) execOpts.timeout = opts.timeoutMs;

	const start = Date.now();
	let res: { stdout: string; stderr: string; code: number };
	try {
		res = await pi.exec("pi", args, execOpts);
	} catch (err) {
		const message = (err as Error).message;
		writeFileSync(stderrPath, `subagent error after ${Date.now() - start}ms: ${message}`);
		return { stdout: "", stderr: message, code: 1, timedOut: /timed?\s*out/i.test(message) };
	}

	appendFileSync(stdoutPath, res.stdout);
	if (res.stderr) appendFileSync(stderrPath, res.stderr);
	return { stdout: res.stdout, stderr: res.stderr, code: res.code, timedOut: false };
}

/**
 * Extract every standalone JSON object from a subagent's stdout.
 *
 * Subagents are instructed to emit one JSON object per line, but they may
 * intersperse prose. This walks the text, balances braces, and collects each
 * top-level `{...}` block that parses.
 */
export function extractJsonObjects(text: string): unknown[] {
	const out: unknown[] = [];
	let depth = 0;
	let start = -1;
	let inString = false;
	let escape = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (inString) {
			if (escape) escape = false;
			else if (c === "\\") escape = true;
			else if (c === '"') inString = false;
			continue;
		}
		if (c === '"') {
			inString = true;
			continue;
		}
		if (c === "{") {
			if (depth === 0) start = i;
			depth++;
		} else if (c === "}") {
			depth--;
			if (depth === 0 && start >= 0) {
				const snippet = text.slice(start, i + 1);
				try {
					out.push(JSON.parse(snippet));
				} catch {
					/* skip non-JSON braces */
				}
				start = -1;
			} else if (depth < 0) {
				depth = 0;
			}
		}
	}
	return out;
}
