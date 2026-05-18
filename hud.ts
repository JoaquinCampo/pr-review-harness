/**
 * Rich HUD for /review-pr.
 *
 * Surfaces:
 *   - Persistent widget above editor (stage timeline, plan progress, finding
 *     count, verdict). Cycle visibility via /review-view (or ctrl+shift+v).
 *   - Details overlay (/review-details, ctrl+shift+d): plan coverage matrix
 *     with per-task closing state. q to close.
 *   - Log-tail overlay (/review-log, ctrl+shift+g): tails the most recently
 *     modified worker log under runs/pr-<n>/logs/, refreshes on a timer.
 *   - Output overlay (/review-output, ctrl+shift+o): per-stage formatted view
 *     of the artifact written by the current pipeline stage. Refreshes every
 *     800ms so you can watch a stage produce its output live.
 *
 * The HUD is stateful at module scope so keyboard shortcuts can reach the
 * active run. Only one review can be active at a time; if a second /review-pr
 * starts, the new run replaces the HUD state.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ReviewPlan, VerdictKind } from "./_lib/manifest.ts";
import type { RunPaths } from "./_lib/paths.ts";

const STATUS_KEY = "review-harness";
const WIDGET_KEY = "review-harness-widget";

const STAGE_ORDER = [
	"fetch",
	"triage",
	"index",
	"predict-then-diff",
	"premise",
	"risk",
	"ripple",
	"scout",
	"planner",
	"worker fan-out",
	"call-site walk",
	"filter + severity",
	"verify",
	"render",
];

interface StageEntry {
	name: string;
	startedAt: number;
	endedAt?: number;
}

interface HudState {
	prNum: string;
	paths: RunPaths;
	stages: StageEntry[];
	currentStage: string | null;
	plan: ReviewPlan | null;
	workersDone: number;
	workersTotal: number;
	findingCount: number;
	verdict: VerdictKind | null;
	lastNote: string;
	noteAt: number;
	widgetMode: "expanded" | "minimal" | "hidden";
	spinnerFrame: number;
	spinnerTimer: ReturnType<typeof setInterval> | null;
}

type ExtCtx = {
	ui: {
		setStatus(key: string, text: string | undefined): void;
		setWidget(key: string, value: string[] | ((tui: unknown, theme: ThemeLike) => unknown) | undefined, options?: { placement?: "aboveEditor" | "belowEditor" }): void;
		notify(m: string, t?: "info" | "warning" | "error"): void;
		custom<T>(factory: (tui: unknown, theme: ThemeLike, keybindings: unknown, done: (v: T) => void) => unknown, options?: { overlay?: boolean; overlayOptions?: unknown }): Promise<T>;
		theme: ThemeLike;
	};
};

type ThemeLike = {
	fg(color: string, text: string): string;
	bold(text: string): string;
	italic(text: string): string;
};

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

let state: HudState | null = null;
let lastCtx: ExtCtx | null = null;
let shortcutsRegistered = false;

export interface HudHandle {
	stage(name: string): void;
	note(message: string): void;
	finding(count: number): void;
	plan(plan: ReviewPlan): void;
	workerProgress(done: number, total: number): void;
	verdict(kind: VerdictKind): void;
	clear(): void;
}

export function makeHud(pi: ExtensionAPI, ctx: ExtCtx, opts: { prNum: string; paths: RunPaths }): HudHandle {
	if (state?.spinnerTimer) clearInterval(state.spinnerTimer);

	state = {
		prNum: opts.prNum,
		paths: opts.paths,
		stages: [],
		currentStage: null,
		plan: null,
		workersDone: 0,
		workersTotal: 0,
		findingCount: 0,
		verdict: null,
		lastNote: "",
		noteAt: 0,
		widgetMode: "expanded",
		spinnerFrame: 0,
		spinnerTimer: null,
	};
	lastCtx = ctx;

	if (!shortcutsRegistered) {
		registerShortcuts(pi);
		shortcutsRegistered = true;
	}

	state.spinnerTimer = setInterval(() => {
		if (!state) return;
		state.spinnerFrame = (state.spinnerFrame + 1) % SPINNER_FRAMES.length;
		render();
	}, 120);

	render();

	return {
		stage(name: string) {
			if (!state) return;
			const now = Date.now();
			const open = state.stages.find((s) => s.endedAt === undefined);
			if (open) open.endedAt = now;
			state.currentStage = name;
			state.stages.push({ name, startedAt: now });
			render();
		},
		note(message: string) {
			if (!state) return;
			state.lastNote = message;
			state.noteAt = Date.now();
			render();
		},
		finding(count: number) {
			if (!state) return;
			state.findingCount = count;
			render();
		},
		plan(plan: ReviewPlan) {
			if (!state) return;
			state.plan = plan;
			state.workersTotal = plan.tasks.length;
			render();
		},
		workerProgress(done: number, total: number) {
			if (!state) return;
			state.workersDone = done;
			state.workersTotal = total;
			render();
		},
		verdict(kind: VerdictKind) {
			if (!state) return;
			state.verdict = kind;
			render();
		},
		clear() {
			if (!state) return;
			const now = Date.now();
			const open = state.stages.find((s) => s.endedAt === undefined);
			if (open) open.endedAt = now;
			state.currentStage = null;
			if (state.spinnerTimer) {
				clearInterval(state.spinnerTimer);
				state.spinnerTimer = null;
			}
			render();
		},
	};
}

function render(): void {
	if (!state || !lastCtx) return;

	const statusLine = renderStatusLine(state);
	lastCtx.ui.setStatus(STATUS_KEY, statusLine);

	if (state.widgetMode === "hidden") {
		lastCtx.ui.setWidget(WIDGET_KEY, undefined);
		return;
	}

	const lines = state.widgetMode === "minimal" ? renderMinimal(state) : renderExpanded(state);
	const theme = lastCtx.ui.theme;
	const colored = lines.map((l) => colorLine(l, theme));
	lastCtx.ui.setWidget(WIDGET_KEY, colored);
}

function renderStatusLine(s: HudState): string {
	const verdictSlot = s.verdict ? ` · ${s.verdict}` : "";
	const findingSlot = s.findingCount > 0 ? ` · ${s.findingCount} finding${s.findingCount === 1 ? "" : "s"}` : "";
	const stage = s.currentStage ?? "idle";
	return `review pr-${s.prNum} · ${stage}${findingSlot}${verdictSlot}`;
}

function renderMinimal(s: HudState): string[] {
	const stage = s.currentStage ?? (s.verdict ? "done" : "idle");
	const spinner = s.currentStage ? SPINNER_FRAMES[s.spinnerFrame] : "·";
	const progress = s.workersTotal > 0 ? `  @muted{${s.workersDone}/${s.workersTotal}}` : "";
	const findings = s.findingCount > 0 ? `  @dim{·} @bold{${s.findingCount}} @dim{finding${s.findingCount === 1 ? "" : "s"}}` : "";
	const verdict = s.verdict ? `  @dim{·} @${s.verdict === "approve" ? "success" : s.verdict === "needs-changes" ? "warning" : "error"}{${s.verdict}}` : "";
	return [
		`@accent{pi review} @dim{·} @bold{pr-${s.prNum}}  @accent{${spinner}} @bold{${stage}}${progress}${findings}${verdict}`,
		`@dim{ctrl+shift+v · o · d · g}`,
	];
}

function renderExpanded(s: HudState): string[] {
	const inner = 76;
	const lines: string[] = [];

	const completedCount = s.stages.filter((x) => x.endedAt !== undefined).length;
	const stagePos = s.currentStage
		? completedCount + 1
		: s.verdict
			? STAGE_ORDER.length
			: completedCount;
	const bar = renderStageBar(s, 18);
	const spinner = s.currentStage ? SPINNER_FRAMES[s.spinnerFrame] : s.verdict ? "✓" : "·";
	const stageLabel = s.currentStage ?? (s.verdict ? "done" : "idle");
	const stageColor = s.currentStage ? "accent" : s.verdict ? "success" : "dim";
	lines.push(
		`@accent{pi review} @dim{·} @bold{pr-${s.prNum}}   ${bar}  @${stageColor}{${spinner}} @bold{${stageLabel}}  @muted{${stagePos}/${STAGE_ORDER.length}}`,
	);

	lines.push(renderMetaLine(s));

	if (s.workersTotal > 0) {
		const wbar = renderProgressBar(s.workersDone, s.workersTotal, 24);
		lines.push(`@dim{workers}  ${wbar}  @muted{${s.workersDone}/${s.workersTotal}}`);
	}

	if (s.lastNote) {
		lines.push(`@dim{›} @muted{${truncate(s.lastNote, inner)}}`);
	}

	lines.push(`@dim{ctrl+shift+v cycle  ·  ctrl+shift+o output  ·  ctrl+shift+d details  ·  ctrl+shift+g log}`);
	return lines;
}

function renderStageBar(s: HudState, width: number): string {
	const completed = new Set(s.stages.filter((x) => x.endedAt !== undefined).map((x) => x.name));
	const cells: string[] = [];
	const step = STAGE_ORDER.length / width;
	for (let i = 0; i < width; i++) {
		const stageIdx = Math.floor(i * step);
		const name = STAGE_ORDER[stageIdx];
		if (completed.has(name)) cells.push("@success{█}");
		else if (name === s.currentStage) cells.push("@accent{█}");
		else cells.push("@dim{░}");
	}
	return cells.join("");
}

function renderMetaLine(s: HudState): string {
	const parts: string[] = [];
	parts.push(`@dim{findings} @bold{${s.findingCount}}`);
	if (s.plan) {
		parts.push(`@dim{plan} @bold{${s.plan.tasks.length}} @dim{(${s.plan.excluded.length} excluded)}`);
	}
	if (s.verdict) {
		const color = s.verdict === "approve" ? "success" : s.verdict === "needs-changes" ? "warning" : "error";
		parts.push(`@dim{verdict} @${color}{${s.verdict}}`);
	}
	return parts.join("  @dim{·}  ");
}

function renderProgressBar(done: number, total: number, width: number): string {
	if (total === 0) return "";
	const filled = Math.round((done / total) * width);
	const empty = Math.max(0, width - filled);
	return `@accent{${"█".repeat(filled)}}@dim{${"░".repeat(empty)}}`;
}

function colorLine(line: string, theme: ThemeLike): string {
	// Expand simple @color{text} tokens, supports nesting one level.
	const re = /@(accent|success|warning|error|muted|dim|bold)\{([^{}]*)\}/g;
	let prev = "";
	let cur = line;
	while (cur !== prev) {
		prev = cur;
		cur = cur.replace(re, (_m, tag: string, body: string) => {
			if (tag === "bold") return theme.bold(body);
			return theme.fg(tag, body);
		});
	}
	return cur;
}

function visibleLength(line: string): number {
	// Strip the @tag{...} markup for length measurement.
	return line.replace(/@(accent|success|warning|error|muted|dim|bold)\{([^{}]*)\}/g, "$2").length;
}

function truncate(s: string, n: number): string {
	if (s.length <= n) return s;
	return s.slice(0, Math.max(0, n - 1)) + "…";
}

function registerShortcuts(pi: ExtensionAPI): void {
	const cycleView = async (ctx: ExtCtx) => {
		if (!state) {
			ctx.ui.notify("No active review.", "info");
			return;
		}
		state.widgetMode =
			state.widgetMode === "expanded"
				? "minimal"
				: state.widgetMode === "minimal"
					? "hidden"
					: "expanded";
		lastCtx = ctx;
		render();
	};

	const openDetails = async (ctx: ExtCtx) => {
		if (!state) {
			ctx.ui.notify("No active review.", "info");
			return;
		}
		await openDetailsOverlay(ctx, state);
	};

	const openLog = async (ctx: ExtCtx) => {
		if (!state) {
			ctx.ui.notify("No active review.", "info");
			return;
		}
		await openLogTailOverlay(ctx, state);
	};

	const openOutput = async (ctx: ExtCtx) => {
		if (!state) {
			ctx.ui.notify("No active review.", "info");
			return;
		}
		await openOutputOverlay(ctx, state);
	};

	pi.registerCommand("review-view", {
		description: "Cycle review HUD visibility (expanded, minimal, hidden)",
		handler: async (_args, ctx) => cycleView(ctx as unknown as ExtCtx),
	});
	pi.registerCommand("review-details", {
		description: "Open review coverage details overlay",
		handler: async (_args, ctx) => openDetails(ctx as unknown as ExtCtx),
	});
	pi.registerCommand("review-log", {
		description: "Tail the latest review subagent log",
		handler: async (_args, ctx) => openLog(ctx as unknown as ExtCtx),
	});
	pi.registerCommand("review-output", {
		description: "Show the output artifact of the current pipeline stage",
		handler: async (_args, ctx) => openOutput(ctx as unknown as ExtCtx),
	});

	pi.registerShortcut("ctrl+shift+v", {
		description: "Cycle review HUD visibility",
		handler: async (ctx) => cycleView(ctx as unknown as ExtCtx),
	});
	pi.registerShortcut("ctrl+shift+d", {
		description: "Open review coverage details overlay",
		handler: async (ctx) => openDetails(ctx as unknown as ExtCtx),
	});
	pi.registerShortcut("ctrl+shift+g", {
		description: "Tail the latest review subagent log",
		handler: async (ctx) => openLog(ctx as unknown as ExtCtx),
	});
	pi.registerShortcut("ctrl+shift+o", {
		description: "Show current stage output artifact",
		handler: async (ctx) => openOutput(ctx as unknown as ExtCtx),
	});
}

async function openDetailsOverlay(ctx: ExtCtx, s: HudState): Promise<void> {
	const tuiMod = await import("@earendil-works/pi-tui").catch(() => null);
	if (!tuiMod) {
		ctx.ui.notify("pi-tui not available; details overlay unsupported.", "warning");
		return;
	}
	const { Text, matchesKey } = tuiMod as {
		Text: new (text: string, x: number, y: number) => { setText(t: string): void; render(w: number): string[]; invalidate(): void };
		matchesKey: (data: string, keyId: string) => boolean;
	};

	await ctx.ui.custom<void>(
		(_tui, theme, _kb, done) => {
			const inner = new Text(buildDetailsView(s, theme), 1, 1);
			const cmp = {
				render: (w: number) => inner.render(w),
				invalidate: () => inner.invalidate(),
				handleInput(data: string) {
					if (matchesKey(data, "q") || matchesKey(data, "escape")) {
						done(undefined);
						return;
					}
					if (matchesKey(data, "r")) {
						inner.setText(buildDetailsView(s, theme));
					}
				},
			};
			return cmp;
		},
		{ overlay: true, overlayOptions: { anchor: "center", width: "80%" } },
	);
}

function buildDetailsView(s: HudState, theme: ThemeLike): string {
	const parts: string[] = [];
	parts.push(theme.bold(`Coverage details · pr-${s.prNum}`));
	parts.push("");
	if (!s.plan) {
		parts.push(theme.fg("muted", "(planner has not produced a plan yet)"));
	} else {
		const byFile = new Map<string, Array<{ lens: string; closing: "done" | "reviewed" | "missing" | "pending" }>>();
		// Read the latest closing state from disk if available.
		const closings = readWorkerClosings(s.paths);
		for (const t of s.plan.tasks) {
			const key = `${t.file}::${t.lens}`;
			const closing = closings.get(key) ?? "pending";
			const list = byFile.get(t.file) ?? [];
			list.push({ lens: t.lens, closing });
			byFile.set(t.file, list);
		}
		const files = Array.from(byFile.keys()).sort();
		for (const f of files) {
			parts.push(theme.fg("accent", truncatePathLeft(f, 70)));
			const cells = byFile.get(f) ?? [];
			for (const c of cells) {
				const marker =
					c.closing === "reviewed"
						? theme.fg("warning", "R")
						: c.closing === "done"
							? theme.fg("success", "✓")
							: c.closing === "missing"
								? theme.fg("error", "!")
								: theme.fg("dim", "·");
				parts.push(`  ${marker}  ${theme.fg("muted", c.lens)}`);
			}
		}
		if (s.plan.excluded.length > 0) {
			parts.push("");
			parts.push(theme.bold("Excluded by planner"));
			for (const e of s.plan.excluded) {
				parts.push(`  ${theme.fg("dim", "·")}  ${theme.fg("muted", truncatePathLeft(e.file, 60))}  ${theme.fg("dim", "(" + e.reason + ")")}`);
			}
		}
	}
	parts.push("");
	parts.push(theme.fg("dim", "r refresh  ·  q close"));
	return parts.join("\n");
}

function readWorkerClosings(paths: RunPaths): Map<string, "done" | "reviewed" | "missing"> {
	const out = new Map<string, "done" | "reviewed" | "missing">();
	if (!existsSync(paths.findingsDir)) return out;
	// findings/<lens>.json holds parsed findings but not closings. Closings live
	// in the worker stdout logs. We treat presence of any finding for (file,lens)
	// as evidence of "reviewed"; absence stays "pending" until the final
	// verifier writes verdict.json (which then lists missing tasks).
	try {
		for (const name of readdirSync(paths.findingsDir)) {
			if (!name.endsWith(".json")) continue;
			const lens = name.slice(0, -".json".length);
			const raw = readFileSync(join(paths.findingsDir, name), "utf-8");
			const arr = JSON.parse(raw) as Array<{ file: string }>;
			for (const f of arr) out.set(`${f.file}::${lens}`, "reviewed");
		}
	} catch {
		/* best-effort */
	}
	if (existsSync(paths.verdict)) {
		try {
			const v = JSON.parse(readFileSync(paths.verdict, "utf-8")) as { notVerified: string[] };
			for (const nv of v.notVerified) {
				const m = nv.match(/^(.+?) \((.+?)\): worker did not emit closing line/);
				if (m) out.set(`${m[1]}::${m[2]}`, "missing");
			}
		} catch {
			/* best-effort */
		}
	}
	return out;
}

async function openLogTailOverlay(ctx: ExtCtx, s: HudState): Promise<void> {
	const tuiMod = await import("@earendil-works/pi-tui").catch(() => null);
	if (!tuiMod) {
		ctx.ui.notify("pi-tui not available; log overlay unsupported.", "warning");
		return;
	}
	const { Text, matchesKey } = tuiMod as {
		Text: new (text: string, x: number, y: number) => { setText(t: string): void; render(w: number): string[]; invalidate(): void };
		matchesKey: (data: string, keyId: string) => boolean;
	};

	let timer: ReturnType<typeof setInterval> | null = null;

	await ctx.ui.custom<void>(
		(_tui, theme, _kb, done) => {
			const view = () => buildLogTailView(s, theme);
			const inner = new Text(view(), 1, 1);
			const cmp = {
				render: (w: number) => inner.render(w),
				invalidate: () => inner.invalidate(),
				handleInput(data: string) {
					if (matchesKey(data, "q") || matchesKey(data, "escape")) {
						if (timer) clearInterval(timer);
						done(undefined);
					}
				},
				dispose() {
					if (timer) clearInterval(timer);
				},
			};
			timer = setInterval(() => {
				inner.setText(view());
			}, 800);
			return cmp;
		},
		{ overlay: true, overlayOptions: { anchor: "center", width: "85%" } },
	);
}

function buildLogTailView(s: HudState, theme: ThemeLike): string {
	const latest = findLatestLog(s.paths);
	const header = theme.bold(`Log tail · pr-${s.prNum}`);
	if (!latest) {
		return `${header}\n\n${theme.fg("muted", "(no log files yet under " + s.paths.logsDir + ")")}\n\n${theme.fg("dim", "q close")}`;
	}
	const lines = tailFile(latest.path, 80);
	const body = lines.map((l) => colorLogLine(l, theme)).join("\n");
	return `${header}  ${theme.fg("dim", "← " + truncatePathLeft(latest.path, 60))}\n\n${body}\n\n${theme.fg("dim", "q close · auto-refresh 800ms")}`;
}

function findLatestLog(paths: RunPaths): { path: string; mtime: number } | null {
	if (!existsSync(paths.logsDir)) return null;
	let best: { path: string; mtime: number } | null = null;
	try {
		for (const name of readdirSync(paths.logsDir)) {
			if (!name.endsWith(".stdout.txt")) continue;
			const full = join(paths.logsDir, name);
			const st = statSync(full);
			if (!best || st.mtimeMs > best.mtime) best = { path: full, mtime: st.mtimeMs };
		}
	} catch {
		/* best-effort */
	}
	return best;
}

function tailFile(path: string, lineCount: number): string[] {
	try {
		const text = readFileSync(path, "utf-8");
		const lines = text.split(/\r?\n/);
		return lines.slice(-lineCount);
	} catch {
		return ["(could not read file)"];
	}
}

function colorLogLine(line: string, theme: ThemeLike): string {
	const trimmed = line.trimStart();
	if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
		try {
			const obj = JSON.parse(trimmed) as Record<string, unknown>;
			if (obj.severity === "must-fix") return theme.fg("error", line);
			if (obj.severity === "should-fix") return theme.fg("warning", line);
			if (obj.done === true || obj.reviewed === true) return theme.fg("success", line);
			return theme.fg("muted", line);
		} catch {
			/* fall through */
		}
	}
	return line;
}

function truncatePathLeft(p: string, n: number): string {
	if (p.length <= n) return p;
	return "…" + p.slice(p.length - (n - 1));
}

/* ────────────────────────────────────────────────────────────────────────────
 * Stage output overlay
 * Reads the artifact written by the current pipeline stage and pretty-prints
 * it through a stage-specific formatter. Re-reads every 800ms so the view
 * updates as the stage progresses.
 * ──────────────────────────────────────────────────────────────────────────── */

async function openOutputOverlay(ctx: ExtCtx, s: HudState): Promise<void> {
	const tuiMod = await import("@earendil-works/pi-tui").catch(() => null);
	if (!tuiMod) {
		ctx.ui.notify("pi-tui not available; output overlay unsupported.", "warning");
		return;
	}
	const { Text, matchesKey } = tuiMod as {
		Text: new (text: string, x: number, y: number) => { setText(t: string): void; render(w: number): string[]; invalidate(): void };
		matchesKey: (data: string, keyId: string) => boolean;
	};

	let timer: ReturnType<typeof setInterval> | null = null;

	await ctx.ui.custom<void>(
		(_tui, theme, _kb, done) => {
			const view = () => buildOutputView(s, theme);
			const inner = new Text(view(), 1, 1);
			const cmp = {
				render: (w: number) => inner.render(w),
				invalidate: () => inner.invalidate(),
				handleInput(data: string) {
					if (matchesKey(data, "q") || matchesKey(data, "escape")) {
						if (timer) clearInterval(timer);
						done(undefined);
					}
				},
				dispose() {
					if (timer) clearInterval(timer);
				},
			};
			timer = setInterval(() => inner.setText(view()), 800);
			return cmp;
		},
		{ overlay: true, overlayOptions: { anchor: "center", width: "85%" } },
	);
}

function buildOutputView(s: HudState, theme: ThemeLike): string {
	const stage = s.currentStage ?? (s.verdict ? "render" : null);
	const header = stage
		? theme.bold(`Output · ${stage} · pr-${s.prNum}`)
		: theme.bold(`Output · pr-${s.prNum}`);
	const footer = theme.fg("dim", "q close · auto-refresh 800ms");
	const body = stage ? renderStageOutput(stage, s, theme) : theme.fg("muted", "(no stage running)");
	return `${header}\n\n${body}\n\n${footer}`;
}

function renderStageOutput(stage: string, s: HudState, theme: ThemeLike): string {
	const fmt = STAGE_FORMATTERS[stage];
	if (!fmt) return theme.fg("muted", `(no formatter for stage '${stage}')`);
	try {
		return fmt(s, theme);
	} catch (err) {
		return theme.fg("error", `(formatter error: ${(err as Error).message})`);
	}
}

function readJson<T>(path: string): T | null {
	if (!existsSync(path)) return null;
	try {
		return JSON.parse(readFileSync(path, "utf-8")) as T;
	} catch {
		return null;
	}
}

function pending(theme: ThemeLike, what: string): string {
	return theme.fg("muted", `(${what} not produced yet)`);
}

function bullet(theme: ThemeLike, label: string, value: string): string {
	return `  ${theme.fg("dim", "·")} ${theme.fg("muted", label + ":")} ${value}`;
}

interface PrContextLike {
	number: number;
	title: string;
	author: string;
	baseRef: string;
	headRef: string;
	additions: number;
	deletions: number;
	changedFiles: string[];
	ciStatus: Array<{ name: string; conclusion: string }>;
	linkedIssues: Array<{ number: number; title: string }>;
}

interface TierLike {
	tier: string;
	triggers: string[];
	bundleSplit: boolean;
	notes: string[];
}

interface ManifestLike {
	files: Array<{ path: string; status: string }>;
	symbolChanges: Array<{ symbol: string; change: string; isPublic: boolean }>;
	publicApiDelta: Array<{ symbol: string; change: string }>;
	migrations: Array<{ file: string }>;
	deletedTests: string[];
	newDeps: string[];
}

interface PlanLike {
	tasks: Array<{ file: string; lens: string; thinking: string; reason: string }>;
	excluded: Array<{ file: string; reason: string }>;
}

interface RiskLike {
	score: number;
	confirmedTier: string;
	hits: Array<{ rule: string; weight: number; evidence: string }>;
	perFileBudget: Record<string, string>;
}

interface RipplesLike {
	effects: Array<{ source: { symbol: string }; affectedFile: string; affectedSymbol: string; kind: string }>;
}

interface PremiseLike {
	premiseSurvives: boolean;
	findings: Array<{ kind: string; severity: string; message: string }>;
}

interface SurprisesLike {
	surprises?: Array<{ kind: string; target: string; note: string }>;
}

interface SummariesLike {
	summaries?: Array<{ path: string; summary: string; flags: string[] }>;
}

interface VerdictLike {
	kind: string;
	rationale: string;
	notVerified: string[];
}

type StageFormatter = (s: HudState, theme: ThemeLike) => string;

const STAGE_FORMATTERS: Record<string, StageFormatter> = {
	fetch: (s, t) => {
		const pr = readJson<PrContextLike>(s.paths.prContext);
		if (!pr) return pending(t, "pr-context.json");
		const out: string[] = [];
		out.push(t.fg("accent", `#${pr.number} ${pr.title}`));
		out.push(bullet(t, "author", pr.author));
		out.push(bullet(t, "base→head", `${pr.baseRef} → ${pr.headRef}`));
		out.push(bullet(t, "files", String(pr.changedFiles.length)));
		out.push(bullet(t, "diff", `+${pr.additions} −${pr.deletions}`));
		if (pr.linkedIssues.length > 0) {
			out.push(bullet(t, "linked", pr.linkedIssues.map((i) => `#${i.number}`).join(", ")));
		}
		if (pr.ciStatus.length > 0) {
			const pass = pr.ciStatus.filter((c) => c.conclusion === "success").length;
			const fail = pr.ciStatus.filter((c) => c.conclusion === "failure").length;
			out.push(bullet(t, "ci", `${pass} pass, ${fail} fail of ${pr.ciStatus.length}`));
		}
		return out.join("\n");
	},

	triage: (s, t) => {
		const tier = readJson<TierLike>(s.paths.tier);
		if (!tier) return pending(t, "tier.json");
		const out: string[] = [];
		out.push(bullet(t, "tier", t.fg("accent", tier.tier)));
		out.push(bullet(t, "triggers", tier.triggers.length ? tier.triggers.join(", ") : t.fg("dim", "none")));
		if (tier.bundleSplit) out.push(`  ${t.fg("warning", "bundle-split flagged")}`);
		for (const n of tier.notes) out.push(`  ${t.fg("dim", "·")} ${t.fg("muted", n)}`);
		return out.join("\n");
	},

	index: (s, t) => {
		const m = readJson<ManifestLike>(s.paths.manifest);
		if (!m) return pending(t, "manifest.json");
		const out: string[] = [];
		out.push(bullet(t, "files", String(m.files.length)));
		out.push(bullet(t, "symbols changed", String(m.symbolChanges.length)));
		out.push(bullet(t, "public api delta", String(m.publicApiDelta.length)));
		out.push(bullet(t, "migrations", String(m.migrations.length)));
		out.push(bullet(t, "deleted tests", String(m.deletedTests.length)));
		out.push(bullet(t, "new deps", m.newDeps.length ? m.newDeps.join(", ") : t.fg("dim", "none")));
		if (m.publicApiDelta.length > 0) {
			out.push("");
			out.push(t.fg("muted", "public api:"));
			for (const c of m.publicApiDelta.slice(0, 8)) {
				out.push(`  ${t.fg("dim", c.change)} ${t.fg("accent", c.symbol)}`);
			}
		}
		return out.join("\n");
	},

	"predict-then-diff": (s, t) => {
		const surprises = readJson<SurprisesLike>(s.paths.surprises);
		const list = surprises?.surprises ?? [];
		if (list.length === 0) return t.fg("muted", "(no surprises against prediction)");
		const out: string[] = [];
		out.push(bullet(t, "surprises", String(list.length)));
		out.push("");
		for (const surp of list.slice(0, 20)) {
			const tag = surp.kind === "missing" ? t.fg("warning", "missing") : t.fg("accent", "unexpected");
			out.push(`  ${tag}  ${t.fg("muted", surp.target)}`);
			if (surp.note) out.push(`        ${t.fg("dim", truncate(surp.note, 80))}`);
		}
		return out.join("\n");
	},

	premise: (s, t) => {
		const p = readJson<PremiseLike>(s.paths.premise);
		if (!p) return pending(t, "premise.json");
		const out: string[] = [];
		const status = p.premiseSurvives ? t.fg("success", "survives") : t.fg("error", "fails");
		out.push(bullet(t, "premise", status));
		out.push(bullet(t, "findings", String(p.findings.length)));
		out.push("");
		for (const f of p.findings.slice(0, 12)) {
			const sev = f.severity === "must-fix" ? t.fg("error", "must-fix") : f.severity === "should-fix" ? t.fg("warning", "should-fix") : t.fg("muted", f.severity);
			out.push(`  ${sev}  ${t.fg("accent", f.kind)}  ${t.fg("muted", truncate(f.message, 80))}`);
		}
		return out.join("\n");
	},

	risk: (s, t) => {
		const r = readJson<RiskLike>(s.paths.risk);
		if (!r) return pending(t, "risk.json");
		const out: string[] = [];
		out.push(bullet(t, "score", String(r.score)));
		out.push(bullet(t, "confirmed tier", t.fg("accent", r.confirmedTier)));
		out.push("");
		out.push(t.fg("muted", "hits:"));
		for (const h of r.hits.slice(0, 10)) {
			out.push(`  ${t.fg("warning", String(h.weight).padStart(3, " "))}  ${t.fg("accent", h.rule)}  ${t.fg("dim", truncate(h.evidence, 60))}`);
		}
		const budgetEntries = Object.entries(r.perFileBudget);
		if (budgetEntries.length > 0) {
			out.push("");
			out.push(t.fg("muted", "per-file budget:"));
			const counts = budgetEntries.reduce<Record<string, number>>((acc, [, v]) => ((acc[v] = (acc[v] ?? 0) + 1), acc), {});
			out.push(`  ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join("  ")}`);
		}
		return out.join("\n");
	},

	ripple: (s, t) => {
		const r = readJson<RipplesLike>(s.paths.ripples);
		if (!r) return pending(t, "ripples.json");
		const out: string[] = [];
		out.push(bullet(t, "effects", String(r.effects.length)));
		out.push("");
		const bySource = new Map<string, number>();
		for (const e of r.effects) bySource.set(e.source.symbol, (bySource.get(e.source.symbol) ?? 0) + 1);
		const top = Array.from(bySource.entries()).sort((a, b) => b[1] - a[1]).slice(0, 12);
		for (const [sym, n] of top) {
			out.push(`  ${t.fg("warning", String(n).padStart(3, " "))}  ${t.fg("accent", sym)}`);
		}
		return out.join("\n");
	},

	scout: (s, t) => {
		const s2 = readJson<SummariesLike>(s.paths.summaries);
		const list = s2?.summaries ?? [];
		if (list.length === 0) return pending(t, "summaries.json");
		const out: string[] = [];
		out.push(bullet(t, "files summarized", String(list.length)));
		out.push("");
		for (const f of list.slice(0, 14)) {
			out.push(`  ${t.fg("accent", truncatePathLeft(f.path, 50))}  ${f.flags.length ? t.fg("warning", "[" + f.flags.join(",") + "]") : ""}`);
			if (f.summary) out.push(`     ${t.fg("muted", truncate(f.summary, 100))}`);
		}
		return out.join("\n");
	},

	planner: (s, t) => {
		const plan = readJson<PlanLike>(s.paths.plan);
		if (!plan) return pending(t, "plan.json");
		const out: string[] = [];
		out.push(bullet(t, "tasks", String(plan.tasks.length)));
		out.push(bullet(t, "excluded", String(plan.excluded.length)));
		out.push("");
		const byFile = new Map<string, Array<{ lens: string; thinking: string; reason: string }>>();
		for (const task of plan.tasks) {
			const list = byFile.get(task.file) ?? [];
			list.push({ lens: task.lens, thinking: task.thinking, reason: task.reason });
			byFile.set(task.file, list);
		}
		for (const [file, lenses] of byFile) {
			out.push(`  ${t.fg("accent", truncatePathLeft(file, 60))}`);
			for (const l of lenses) {
				out.push(`     ${t.fg("muted", l.lens.padEnd(18))} ${t.fg("dim", "(" + l.thinking + ")")}  ${t.fg("dim", truncate(l.reason, 60))}`);
			}
		}
		if (plan.excluded.length > 0) {
			out.push("");
			out.push(t.fg("muted", "excluded:"));
			for (const e of plan.excluded.slice(0, 8)) {
				out.push(`  ${t.fg("dim", "·")} ${t.fg("muted", truncatePathLeft(e.file, 50))} ${t.fg("dim", "(" + e.reason + ")")}`);
			}
		}
		return out.join("\n");
	},

	"worker fan-out": (s, t) => {
		const out: string[] = [];
		out.push(bullet(t, "progress", `${s.workersDone}/${s.workersTotal}`));
		if (existsSync(s.paths.findingsDir)) {
			const byLens = new Map<string, number>();
			try {
				for (const name of readdirSync(s.paths.findingsDir)) {
					if (!name.endsWith(".json")) continue;
					const arr = JSON.parse(readFileSync(join(s.paths.findingsDir, name), "utf-8")) as unknown[];
					byLens.set(name.slice(0, -".json".length), arr.length);
				}
			} catch {
				/* best-effort */
			}
			if (byLens.size > 0) {
				out.push("");
				out.push(t.fg("muted", "findings by lens:"));
				for (const [lens, n] of byLens) {
					out.push(`  ${t.fg("warning", String(n).padStart(3, " "))}  ${t.fg("accent", lens)}`);
				}
			}
		}
		const latest = findLatestLog(s.paths);
		if (latest) {
			out.push("");
			out.push(t.fg("muted", "latest worker:"));
			out.push(`  ${t.fg("dim", truncatePathLeft(latest.path, 70))}`);
		}
		return out.join("\n");
	},

	"call-site walk": (s, t) => {
		const checks = readJson<Array<{ publicSymbol: string; declaredIn: string; callerFile: string; callerLine: number; apiShapeMatches: boolean; note: string }>>(s.paths.callSiteChecks);
		if (!checks) return pending(t, "call-site-checks.json");
		const out: string[] = [];
		const matches = checks.filter((c) => c.apiShapeMatches).length;
		out.push(bullet(t, "checks", String(checks.length)));
		out.push(bullet(t, "shape ok", `${matches}/${checks.length}`));
		out.push("");
		for (const c of checks.slice(0, 14)) {
			const ok = c.apiShapeMatches ? t.fg("success", "✓") : t.fg("error", "✗");
			out.push(`  ${ok}  ${t.fg("accent", c.publicSymbol)}  ${t.fg("dim", "← " + truncatePathLeft(c.callerFile, 40) + ":" + c.callerLine)}`);
			if (c.note && !c.apiShapeMatches) out.push(`     ${t.fg("muted", truncate(c.note, 80))}`);
		}
		return out.join("\n");
	},

	"filter + severity": (s, t) => {
		const findings = readJson<Array<{ lens: string; file: string; line?: number; severity: string; failureMode?: string; rationale: string }>>(s.paths.findingsFinal);
		if (!findings) return pending(t, "findings.json");
		const counts = { "must-fix": 0, "should-fix": 0, nit: 0, question: 0 } as Record<string, number>;
		for (const f of findings) counts[f.severity] = (counts[f.severity] ?? 0) + 1;
		const out: string[] = [];
		out.push(bullet(t, "total", String(findings.length)));
		out.push(`  ${t.fg("error", "must-fix")}=${counts["must-fix"]}  ${t.fg("warning", "should-fix")}=${counts["should-fix"]}  ${t.fg("muted", "question")}=${counts.question}  ${t.fg("dim", "nit")}=${counts.nit}`);
		out.push("");
		const must = findings.filter((f) => f.severity === "must-fix").slice(0, 10);
		for (const f of must) {
			out.push(`  ${t.fg("error", "must-fix")}  ${t.fg("accent", f.lens)}  ${t.fg("muted", truncatePathLeft(f.file, 40) + (f.line ? ":" + f.line : ""))}`);
			out.push(`     ${t.fg("dim", truncate(f.failureMode ?? f.rationale, 90))}`);
		}
		return out.join("\n");
	},

	verify: (s, t) => {
		const verdict = readJson<VerdictLike>(s.paths.verdict);
		if (!verdict) return pending(t, "verdict.json");
		const out: string[] = [];
		const color = verdict.kind === "approve" ? "success" : verdict.kind === "needs-changes" ? "warning" : "error";
		out.push(bullet(t, "verdict", t.fg(color, verdict.kind)));
		out.push(bullet(t, "rationale", t.fg("muted", verdict.rationale)));
		if (verdict.notVerified.length > 0) {
			out.push("");
			out.push(t.fg("muted", "not verified:"));
			for (const n of verdict.notVerified.slice(0, 12)) {
				out.push(`  ${t.fg("dim", "·")} ${t.fg("muted", truncate(n, 100))}`);
			}
		}
		return out.join("\n");
	},

	render: (s, t) => {
		if (!existsSync(s.paths.report)) return pending(t, "REPORT.md");
		try {
			const md = readFileSync(s.paths.report, "utf-8");
			const lines = md.split(/\r?\n/);
			const preview = lines.slice(0, 40).join("\n");
			const more = lines.length > 40 ? `\n${t.fg("dim", "… (" + (lines.length - 40) + " more lines in " + s.paths.report + ")")}` : "";
			return preview + more;
		} catch {
			return t.fg("error", "(could not read REPORT.md)");
		}
	},
};
