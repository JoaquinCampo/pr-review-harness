/**
 * Rich HUD for /review-pr.
 *
 * Surfaces:
 *   - Persistent widget above editor (stage timeline, plan progress, finding
 *     count, verdict). Cycle visibility via /review-view.
 *   - Details overlay (/review-details): plan coverage matrix with per-task closing
 *     state; arrow-nav, enter to drill into per-cell findings, e to view
 *     planner exclusion reason, q to close.
 *   - Log-tail overlay (/review-log): tails the most recently modified worker log
 *     under runs/pr-<n>/logs/, refreshes on a timer. q to close.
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
		`@dim{ctrl+shift+v · ctrl+shift+d · ctrl+shift+g}`,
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

	lines.push(`@dim{ctrl+shift+v cycle  ·  ctrl+shift+d details  ·  ctrl+shift+g log}`);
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
