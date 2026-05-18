export type Tier = "trivial" | "standard" | "high-risk";

export interface PRFile {
	path: string;
	additions: number;
	deletions: number;
	status: "added" | "modified" | "removed" | "renamed";
}

export interface PRContext {
	number: number;
	title: string;
	body: string;
	author: string;
	baseRef: string;
	headRef: string;
	baseSha: string;
	headSha: string;
	repo: string;
	repoPath: string;
	linkedIssues: Array<{ number: number; title: string; body: string }>;
	ciStatus: Array<{ name: string; conclusion: string; summary?: string }>;
	changedFiles: string[];
	files: PRFile[];
	additions: number;
	deletions: number;
	rawDiff: string;
}

export interface TierResult {
	tier: Tier;
	triggers: string[];
	bundleSplit: boolean;
	notes: string[];
}

export interface PredictedScope {
	expectedFiles: string[];
	expectedSymbols: string[];
	expectedTests: string[];
	rationale: string;
}

export interface Surprise {
	kind: "missing" | "unexpected";
	target: string;
	note: string;
}

export type SymbolKind = "function" | "method" | "class" | "module-level" | "constant" | "type";

export interface SymbolChange {
	file: string;
	symbol: string;
	kind: SymbolKind;
	change: "added" | "removed" | "modified" | "renamed";
	isPublic: boolean;
	signatureBefore?: string;
	signatureAfter?: string;
}

export interface CallerEdge {
	caller: string;
	callerFile: string;
	target: string;
	targetFile: string;
}

export interface Manifest {
	symbolChanges: SymbolChange[];
	callerGraph: CallerEdge[];
	publicApiDelta: SymbolChange[];
	typeImpact: Array<{ file: string; symbol: string; reason: string }>;
	migrations: Array<{ file: string; revision?: string; downRevision?: string }>;
	deletedTests: string[];
	newDeps: string[];
	removedDeps: string[];
	files: Array<{ path: string; added: number; deleted: number; status: "added" | "modified" | "removed" | "renamed" }>;
}

export interface PremiseFinding {
	kind: "reinvention" | "library-substitute" | "chesterton" | "goal-vs-diff";
	severity: "must-fix" | "should-fix" | "question";
	file?: string;
	line?: number;
	message: string;
	evidence?: string;
}

export interface PremiseResult {
	findings: PremiseFinding[];
	premiseSurvives: boolean;
}

export interface RiskHit {
	rule: string;
	weight: number;
	file?: string;
	evidence: string;
}

export interface RiskResult {
	score: number;
	hits: RiskHit[];
	perFileBudget: Record<string, "shallow" | "standard" | "deep">;
	confirmedTier: Tier;
}

export interface RippleEffect {
	source: SymbolChange;
	affectedFile: string;
	affectedSymbol: string;
	kind: "unchanged-caller" | "type-dependent" | "schema-consumer";
	note: string;
}

export interface RippleResult {
	effects: RippleEffect[];
}

export interface FileSummary {
	path: string;
	summary: string;
	flags: string[];
}

export type LensName = "data-model" | "module-boundaries" | "scope" | "failure-modes" | "tests";

export type Severity = "must-fix" | "should-fix" | "nit" | "question";

export interface LensFinding {
	lens: LensName;
	file: string;
	line?: number;
	severity: Severity;
	failureMode?: string;
	codePath?: string;
	minimalFix?: string;
	rationale: string;
}

export interface CallSiteCheck {
	publicSymbol: string;
	declaredIn: string;
	callerFile: string;
	callerLine: number;
	apiShapeMatches: boolean;
	note: string;
}

export type CoverageTier = "indexed" | "scanned" | "deep-reviewed" | "verified";

export interface CoverageCell {
	tiers: CoverageTier[];
}

export interface CoverageMatrix {
	cells: Record<string, Record<string, CoverageCell>>;
	touchedFiles: string[];
}

export type VerdictKind = "approve" | "needs-changes" | "responsible-non-review";

export interface Verdict {
	kind: VerdictKind;
	notVerified: string[];
	rationale: string;
}

export type PlanThinking = "low" | "medium" | "high";

export interface PlanTask {
	file: string;
	lens: LensName;
	contextFiles?: string[];
	thinking: PlanThinking;
	reason: string;
}

export interface PlanExclusion {
	file: string;
	reason: string;
}

export interface ReviewPlan {
	tasks: PlanTask[];
	excluded: PlanExclusion[];
}
