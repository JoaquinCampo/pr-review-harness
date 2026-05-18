import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LensName } from "./manifest.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDORED_SKILL_PATH = resolve(HERE, "..", "doctrine", "SKILL.md");
const DEFAULT_SKILL_PATH = process.env.REVIEW_DOCTRINE_PATH ?? VENDORED_SKILL_PATH;

export interface Doctrine {
	source: string;
	raw: string;
	sections: Record<string, string>;
	lenses: Record<LensName, string>;
	ignoreCategories: string[];
	stopRules: string[];
	tierTable: string;
	severityRules: string;
	coreDoctrine: string;
}

const LENS_LABEL_TO_NAME: Record<string, LensName> = {
	"data model and shape": "data-model",
	"module boundaries and contracts": "module-boundaries",
	scope: "scope",
	"failure modes": "failure-modes",
	tests: "tests",
};

export function loadDoctrine(skillPath: string = DEFAULT_SKILL_PATH): Doctrine {
	if (!existsSync(skillPath)) {
		throw new Error(
			`PR review doctrine not found at ${skillPath}. The harness refuses to run with a generic prompt.`,
		);
	}
	const raw = readFileSync(skillPath, "utf-8");
	const sections = parseH2Sections(raw);
	const lenses = parseLenses(sections["Review lenses"] ?? "");
	const ignoreCategories = parseBullets(sections["Deliberately ignore"] ?? "");
	const stopRules = parseBullets(sections["Stop rules"] ?? "");
	return {
		source: skillPath,
		raw,
		sections,
		lenses,
		ignoreCategories,
		stopRules,
		tierTable: sections["Route depth by risk tier"] ?? "",
		severityRules: sections["Comment ROI and severity labels"] ?? "",
		coreDoctrine: sections["Core doctrine"] ?? "",
	};
}

function parseH2Sections(md: string): Record<string, string> {
	const out: Record<string, string> = {};
	const lines = md.split("\n");
	let current: string | null = null;
	let buf: string[] = [];
	for (const line of lines) {
		const m = line.match(/^##\s+(.+?)\s*$/);
		if (m) {
			if (current) out[current] = buf.join("\n").trim();
			current = m[1];
			buf = [];
		} else if (current) {
			buf.push(line);
		}
	}
	if (current) out[current] = buf.join("\n").trim();
	return out;
}

function parseLenses(section: string): Record<LensName, string> {
	const lenses: Record<LensName, string> = {
		"data-model": "",
		"module-boundaries": "",
		scope: "",
		"failure-modes": "",
		tests: "",
	};
	const lines = section.split("\n");
	let currentLens: LensName | null = null;
	let label = "";
	let buf: string[] = [];
	const flush = () => {
		if (currentLens) lenses[currentLens] = `**${label}.** ${buf.join("\n").trim()}`;
	};
	for (const line of lines) {
		const m = line.match(/^\d+\.\s+\*\*(.+?)\.\*\*\s*(.*)$/);
		if (m) {
			flush();
			label = m[1];
			currentLens = LENS_LABEL_TO_NAME[label.toLowerCase()] ?? null;
			buf = [m[2]];
		} else if (currentLens) {
			buf.push(line);
		}
	}
	flush();
	return lenses;
}

function parseBullets(section: string): string[] {
	const out: string[] = [];
	const lines = section.split("\n");
	let buf: string[] = [];
	const flush = () => {
		const joined = buf.join("\n").trim();
		if (joined) out.push(joined);
	};
	for (const line of lines) {
		if (/^-\s+/.test(line)) {
			flush();
			buf = [line.replace(/^-\s+/, "")];
		} else if (buf.length > 0) {
			buf.push(line);
		}
	}
	flush();
	return out;
}

export function lensSystemPrompt(doctrine: Doctrine, lens: LensName): string {
	const coreDoctrine = doctrine.coreDoctrine;
	const lensText = doctrine.lenses[lens];
	const ignore = doctrine.ignoreCategories.map((b) => `- ${b.split("\n")[0]}`).join("\n");
	return `You are the ${lens} reviewer in a PR review harness.

Your job: apply this single lens to the PR's changed files, then stop. Other lenses are run by other agents; do not duplicate their work.

# Core doctrine (applies to all lenses)

${coreDoctrine}

# This lens

${lensText}

# Deliberately ignore

These are NOT findings. Do not produce comments in these categories:
${ignore}

# Output contract

For every finding, emit a JSON object on its own line:
{"lens":"${lens}","file":"<path>","line":<n>,"severity":"must-fix|should-fix|nit|question","failureMode":"...","codePath":"...","minimalFix":"...","rationale":"..."}

A must-fix MUST include failureMode, codePath, and minimalFix. If you cannot provide all three, downgrade to "question".

If you find no findings for this lens, emit a single line: {"lens":"${lens}","done":true,"findings":0}.

Do not summarize the PR. Do not explain what the code does. Do not praise.`;
}
