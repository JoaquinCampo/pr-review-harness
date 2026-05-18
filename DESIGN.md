# PR Review Harness -- Design

A pi extension bundle that produces a structured, doctrine-driven report to help a human reviewer review a pull request. Not an automated reviewer: no GitHub side effects, no comments, no approvals. Output is a local markdown report plus live TUI panel.

## Status

Design phase. No code written yet. This document is the source of truth for what gets built and why.

## Design center

- **Audience:** the human reviewer. The harness produces context so they can review faster and miss less; it does not replace them.
- **Scope:** one Python repo (initial target). Indexer is language-specific to maximize signal.
- **Mode:** invoked explicitly by the user (`/review-pr <num>`). No CI integration, no auto-trigger.
- **Output:** durable markdown report at `.pi/runs/pr-<num>/REPORT.md` plus a live TUI panel during the run.
- **Side effects on the PR:** none. No `gh pr review`, no comments, no labels.
- **Budget:** no hard cap at v1. Quality first.

## Non-goals (v1)

- Automated approval or blocking semantics.
- Multi-language support.
- Self-improving / feedback loops from accepted vs rejected findings.
- Reviewer-disagreement resolution beyond surfacing conflicting lens findings.
- Sync / CI-integrated execution.
- Cost caps and graceful degradation. (Built behind a single chokepoint so it can be added later without restructuring.)

## Doctrine source

The review philosophy is loaded from the project's existing skill:

`/Users/joaquincamponario/Documents/Pento/parsan/backend-parsanai/.claude/skills/reviewing-pull-requests/SKILL.md`

`_lib/doctrine.ts` parses this file at session start and exposes:

- The three-tier triage criteria.
- The five review lenses (data-model, module-boundaries, scope, failure-modes, tests) and their lens-specific text.
- The "deliberately ignore" categories.
- The severity labels and the must-fix quality bar.
- The stop rules and red flags.
- The required output shape per tier.

Lenses, the filter, and the renderer all consume from this single source. Updating `SKILL.md` updates the harness behavior.

If `SKILL.md` is unavailable at session start, the harness refuses to run rather than silently degrading to generic prompts.

## Architecture: why extensions, not skills+agents

pi extensions have full orchestration capability:

- **Tool interception** via `on("tool_call", ...)` with mutable input and `{block: true}` return. Required to enforce coverage invariants the agent cannot police itself.
- **Child sessions** via `newSession`, `fork`, `waitForIdle`. Required for the per-lens fan-out with isolated context.
- **Hidden orchestration channel** via `sendMessage` and `appendEntry`. Required to drive a multi-stage pipeline without polluting any single agent's context.
- **Prompt control** via `before_agent_start` (override system prompt) and `setActiveTools`. Required to seed each lens with its doctrine text and restrict it to read-only tools.
- **Full Node** via `exec`. Required for the deterministic indexer, `gh` calls, `git log -S`, etc.

A skill + subagent design cannot do tool-call gating or per-phase model/tool restriction. Extensions can. Therefore the body of the harness lives in extensions; subagents are still used internally as the unit of LLM work (each lens is a forked session), but they are invoked *by* extensions rather than by the user.

## Pipeline

Stages run in order. Each writes a typed artifact to `.pi/runs/pr-<num>/` and signals the next stage. Stages can early-exit and emit the final report (e.g. trivial PR, premise failure, responsible non-review).

```
1.  fetch                gh pr view (desc + linked ticket) + gh pr diff + CI signal
                         -> pr-context.json

2.  triage               size, files crossed, risk-surface flags (auth, schema, money,
                         public API, concurrency, new dep, infra), reversibility
                         -> tier.json: trivial | standard | high-risk

                         EARLY EXIT if trivial: emit one-line report.
                         If trivial+high-risk bundle: emit "ask for split" verdict.

3.  predict-then-diff    Read description + ticket ONLY (no diff yet). Produce expected
                         change set: files, symbols, tests. Then diff prediction
                         against manifest. Surprises -> findings with high signal.
                         -> prediction.json, surprises.json

4.  index (deterministic) Python AST + jedi:
                         - symbol-level change set
                         - caller graph (callers of changed symbols)
                         - type-impact set (callers whose types depend on changed types)
                         - migration touches (alembic, models.py shape changes)
                         - public-API surface delta
                         - deleted tests
                         - new external deps
                         -> manifest.json

5.  premise check        - Reinvention scan: grep for new function names and patterns
                         - Library substitute: cross-check new code against installed
                           deps (tenacity for retries, pydantic for parsing, etc.)
                         - Chesterton's Fence: for each removal/rewrite, run
                           `git log -S` on removed lines, surface original commit
                         - Goal-vs-diff alignment: description vs actual changes
                         -> premise.json

                         If premise fails: stop, do not run lenses.

6.  risk-score (det.)    Heuristic rules with weights:
                         - touches /auth/ paths
                         - modifies migration
                         - changes public API
                         - deletes tests
                         - modifies shared util with N>K dependents
                         - removes feature flag
                         Confirms / corrects tier; sets per-file depth budget.
                         -> risk.json

7.  ripple analysis      THE "HIGHER VIEW" output.
                         For each contract / API / type / schema change: enumerate
                         unchanged callers, dependent modules, downstream behaviors
                         that this PR does not touch but does affect.
                         -> ripples.json

8.  scout                (Standard+ only) one-pass summary per changed file on a
                         cheap model. Establishes coverage tier "scanned".
                         -> summaries.json

9.  lens fan-out         Five doctrine lenses, each in a forked session with
                         read-only tools and a system prompt seeded from
                         SKILL.md's lens text:
                         - data-model
                         - module-boundaries
                         - scope
                         - failure-modes
                         - tests
                         Each lens reads risk.json + summaries.json + manifest.json
                         and produces findings per applicable file.
                         -> findings/<lens>/<file>.json

10. walk-one-call-site   For each new public function in manifest.json: find a real
                         caller in the codebase, verify the API shape matches actual
                         usage. Doctrine-mandated tactic, lifted directly.
                         -> call-site-checks.json

11. filter               Drop findings in "deliberately ignore" buckets:
                         - style, formatting, import order (lint's job)
                         - naming nits (unless actively misleading)
                         - "I would have written it differently"
                         - speculative YAGNI
                         - pre-existing problems unrelated to the change
                         Doctrine-driven; categories come from SKILL.md.

12. severity-label       Assign must-fix / should-fix / nit / question.
                         Enforce must-fix quality bar: failure mode + code path +
                         minimal fix. Anything failing the bar is downgraded to
                         question, not silently kept as must-fix.
                         -> findings.json (final)

13. verifier             Coverage matrix: lens x file x tier (indexed / scanned /
                         deep-reviewed-by-lens-X / verified).
                         Produces "what I did not verify" section.
                         If coverage is too thin on a high-risk PR: emit
                         "responsible non-review" rather than a confident verdict.
                         -> verdict.json

14. render               Tier-scaled output. Live TUI panel during the run, final
                         REPORT.md on completion.
                         No diff summary, no praise, no acknowledgment text.
                         -> REPORT.md
```

## Report shape (tier-scaled)

The renderer obeys the doctrine's required output rules.

### Trivial

```
PR #229 -- Tier: trivial. No findings.
```

(Or a one-line list of trivial defects found.)

### Standard / High-risk

```
# PR #229 -- <title>

## Tier
<tier> -- triggers: <list of risk-surface flags that fired>

## PR Overview         (the "higher view")
- Stated goal:         <from description + ticket>
- Predicted scope:     <files + symbols expected from description>
- Actual scope:        <files + symbols actually changed>
- Surprises:           <missing from prediction, unexpectedly present>
- Introduces:          <new abstractions, deps, public-API surface, schema>
- Ripple effects:      <unchanged code affected by changed contracts>
- Reinvention flags:   <existing code or libraries that already do this>

## Premise
<chesterton notes on removals, goal-vs-diff alignment, library substitutes>

## Findings

### must-fix
- [data-model] <file:line> -- <failure mode> -- <code path> -- <minimal fix>

### should-fix
- [module-boundaries] <file:line> -- <risk>

### question
- [scope] <file:line> -- <question whose answer would change the verdict>

(nits dropped by default; opt-in flag to surface them)

## What I did not verify
- <coverage gaps spelled out per lens>
- <areas where the harness recused>

## Verdict
<approve | needs-changes | responsible non-review>
```

High-risk PRs additionally include a "per-lens evidence" subsection inside Findings, stating what each lens verified.

## Bundle layout

```
~/.pi/agent/extensions/review/
  DESIGN.md                  (this file)
  review-pr.ts               registers /review-pr <num>; top-level orchestration
  fetch.ts                   gh integration, CI signal pull
  triage.ts                  60-second tier classification, early exit
  predict-then-diff.ts       description-only prediction + surprise extraction
  indexer-python.ts          Python AST + jedi, via exec()
  premise-check.ts           reinvention, library-substitute, Chesterton, goal alignment
  risk-scorer.ts             deterministic rules + weights (no LLM)
  ripple-analysis.ts         the "higher view" producer
  scout.ts                   per-file summaries on cheap model, via newSession fan-out
  lens-data-model.ts         forked session, doctrine-seeded prompt
  lens-module-boundaries.ts  same pattern
  lens-scope.ts              same pattern
  lens-failure-modes.ts      same pattern
  lens-tests.ts              same pattern
  call-site-walker.ts        new public function -> real caller verification
  finding-filter.ts          drop deliberately-ignored categories
  severity-labeler.ts        enforce must-fix quality bar
  coverage.ts                lens x file x tier matrix; hooks tool_call to mark touched
  verifier.ts                gates verdicts on coverage; emits responsible non-review
  hud.ts                     live TUI panel
  renderer.ts                writes REPORT.md from artifacts
  _lib/
    doctrine.ts              parses SKILL.md, exposes lenses + ignore-buckets + rules
    manifest.ts              shared TypeScript types for all artifacts
    rules.ts                 triage + risk rule weights
    paths.ts                 run-dir layout, artifact path helpers
    gh.ts                    thin wrapper over `gh` CLI via exec()
    git.ts                   thin wrapper over `git log -S`, `git blame` via exec()
  fixtures/                  (optional, recommended) historical PRs with known
                             bugs for ad-hoc replay when tuning rules/lenses
```

## Key design decisions and rationale

### Why a deterministic indexer

Without a non-LLM stage that produces a structured PR manifest, the risk scorer collapses back into LLM judgment and inherits the "loudest file wins" failure. The indexer also lets every downstream lens navigate by symbol reference instead of re-reading file contents, which keeps each lens's context window small enough to reason carefully.

For Python: `ast` for the symbol-level change set, `jedi` for caller graph and type-impact, Alembic detection for migrations, `pyproject.toml` diff for new deps.

### Why heuristic risk scoring, not LLM

A gate that depends on LLM judgment to decide its own depth is unfalsifiable: if it misses file 37, you cannot tell whether the rule was wrong or the model was wrong. Heuristic rules with weights are auditable and tunable.

The LLM can *explain* a score in the report. It must not produce it.

### Why doctrine lives in one file outside the bundle

`SKILL.md` is the project's existing source of truth and is maintained independently. Duplicating the doctrine into the harness creates drift. `_lib/doctrine.ts` parses it; lenses, the filter, and the renderer consume from there.

If `SKILL.md` is missing or moved, the harness refuses to run. There is no fallback "generic" mode, because a generic reviewer is exactly what the doctrine argues against.

### Why coverage is a lens x file x tier matrix, not a flat list

"File opened once" is theater. The honest question is "was this file deep-reviewed by every applicable lens." Tiers: `indexed -> scanned -> deep-reviewed-by-lens-X -> verified`. The matrix lets the verifier emit precise "what I did not verify" output and lets the gate refuse confident verdicts on incomplete coverage.

### Why ripple analysis is its own stage

The doctrine's "blast radius" and the original checklist's cross-file contract checks both point at the same need: tell the reviewer what *unchanged* code is at risk. That is exactly what a human reviewer cannot do quickly on a large PR, and it is the single most valuable output. Burying it inside a generic lens loses it. Making it a stage forces it to produce a discrete artifact (`ripples.json`) and a dedicated report section.

### Why the harness must be able to emit "responsible non-review"

The doctrine explicitly names this as a valid verdict. A harness that always produces a confident verdict, even when coverage is thin or the PR touches a domain it cannot ground-truth, is doing exactly what the doctrine warns against (hallucinated evidence). The verifier stage owns this judgment.

### Why per-phase tool restriction matters

Each lens runs in a forked session with `setActiveTools` restricted to read-only tools (`read`, `grep`, `find`, `ls`). Lenses cannot edit files, run shell commands, or make network calls. This makes the lens output safe to fan out in parallel and removes a whole class of unintended side effects.

The indexer and `git log -S` calls happen from extensions via `exec`, not from lens agents.

## Open questions deferred to v1+

1. **Validation fixture.** v1 ships without a golden PR set. Risk weights and lens prompts will be tuned by intuition until then. Recommended early task post-v1: 3-5 historical PRs in `fixtures/` for ad-hoc replay when tuning rules. The doctrine notes "tests cover intent, not lines"; the same applies to this harness.
2. **Budget cap and degradation.** Built behind a single chokepoint (the `lens-fanout` stage) so it can be added later without restructuring. Posture at v1: no cap.
3. **Multi-language support.** The indexer is Python-specific. Adding a second language means a second indexer; the rest of the pipeline is language-agnostic.
4. **Reviewer disagreement handling.** v1 surfaces conflicting lens findings as separate items in the report. v2 may add a reconciliation stage.
5. **Streaming vs all-or-nothing output.** v1 streams stage completions to the TUI panel and writes the final REPORT.md at the end. v2 may stream findings as they arrive.
6. **Self-improvement.** No feedback loop from "findings the user kept" vs "findings the user dropped" at v1.

## What this harness deliberately is not

- Not a replacement for the human reviewer.
- Not a checklist runner. Triage drives depth; lenses route from there.
- Not a style enforcer.
- Not a CI gate.
- Not a substitute for the doctrine itself. The doctrine is the source of truth; the harness is a way to execute it consistently on a large PR.
