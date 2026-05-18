# pr-review-harness

A [pi](https://earendil.works) extension bundle that produces a structured, doctrine-driven report to help a human reviewer review a pull request. Not an automated reviewer: no GitHub side effects, no comments, no approvals. Output is a local markdown report plus a live TUI panel.

---

## Part 1. Philosophy

Most automated PR review fails the same way: it sprays comments that a reviewer has to manually triage, mistakes style for substance, and pretends to have read the code. This harness exists because that posture is the bug, not the fix.

A good PR review is not a checklist run over a diff. It is the act of asking, in order:

1. **Does the premise survive contact with the code?** Was this work already done by an existing function, an installed library, a removed line that a previous engineer wrote on purpose? Does the diff match what the description claimed? A reviewer who skips this step approves the wrong work even when the code is correct.
2. **What is the blast radius?** Which unchanged callers, schema consumers, downstream behaviors are affected by a contract change in this PR? A human reviewer cannot answer this quickly on a large PR. A reviewer who does not ask it is approving by faith.
3. **What does each lens see?** Data model, module boundaries, scope, failure modes, tests. The same code, viewed five times by five disciplines, surfaces five different classes of bug. Most "I would have written it differently" comments come from collapsing these into one pass.
4. **What did I not verify?** A confident verdict on a PR you only skimmed is worse than no verdict at all. The honest answer is sometimes "responsible non-review", and the harness must be allowed to say so.

The doctrine this harness consumes is a separate file (`SKILL.md` in the consuming project) maintained by humans. Lenses, the finding filter, the severity bar, and the output shape all read from there. **There is no fallback "generic" mode.** A generic reviewer is exactly what the doctrine argues against. If the doctrine is missing, the harness refuses to run.

### What this is not

- Not a replacement for the human reviewer.
- Not a checklist runner. Triage drives depth; lenses route from there.
- Not a style enforcer.
- Not a CI gate.
- Not a substitute for the doctrine itself.

### Audience

The output is for the human reviewer. The harness produces context so they can review faster and miss less; it does not produce a verdict the reviewer is supposed to rubber-stamp.

---

## Part 2. Agent design system

The harness is a pipeline of typed stages, each writing a JSON artifact and signaling the next. The body of the pipeline lives in a pi extension because pi extensions can do three things skills cannot:

- **Tool interception** via `on("tool_call", ...)` with mutable input and `{block: true}` return. Required to enforce coverage invariants that an agent cannot police itself.
- **Child sessions** via `newSession`, `fork`, `waitForIdle`. Required for the per-(file, lens) fan-out with isolated context.
- **Per-phase prompt and tool restriction** via `before_agent_start` and `setActiveTools`. Required to seed each lens with its doctrine text and restrict it to read-only tools.

Subagents remain the unit of LLM work; they are invoked *by* extensions rather than by the user.

### Pipeline

```
1.  fetch                gh pr view + gh pr diff + CI signal           -> pr-context.json
2.  triage               size, risk-surface flags, reversibility       -> tier.json
                         EARLY EXIT for trivial or bundle-split tiers.
3.  index (deterministic) Python AST + jedi, symbol-level change set   -> manifest.json
4.  predict-then-diff    Read description ONLY; diff prediction vs manifest. Surprises become findings with high signal.
                                                                       -> prediction.json, surprises.json
5.  premise              reinvention scan, library substitute, Chesterton's Fence, goal-vs-diff alignment.
                         If premise fails: stop, do not run lenses.    -> premise.json
6.  risk                 heuristic rules with weights (auditable, not LLM).
                         Confirms tier; sets per-file depth budget.    -> risk.json
7.  ripple               the "higher view": unchanged callers, dependent modules, downstream behaviors affected by changed contracts.
                                                                       -> ripples.json
8.  scout                one-pass per-file summary on a cheap model.   -> summaries.json
9.  planner              HIGH-THINKING. Decides which (file, lens) tasks to spawn, which to skip, and why.
                                                                       -> plan.json
10. worker fan-out       One forked session per (file, lens) task.
                         Read-only tools, doctrine-seeded prompt, parallelism=5.
                                                                       -> findings/<lens>/<file>.json
11. call-site walk       For each new public function: find a real caller, verify API shape matches actual usage.
                                                                       -> call-site-checks.json
12. filter + severity    Drop findings in "deliberately ignore" categories. Enforce must-fix quality bar
                         (failure mode + code path + minimal fix).     -> findings.json
13. verifier             Coverage matrix: lens x file x tier. If coverage is too thin on a high-risk PR,
                         emit "responsible non-review" rather than a confident verdict.
                                                                       -> verdict.json
14. render               Tier-scaled REPORT.md.                        -> REPORT.md
```

Each stage can early-exit and emit the final report (trivial PR, premise failure, responsible non-review).

### Why a planner-driven worker fan-out

The naive fan-out is `lenses x files`: every lens reviews every file. That produces noise on large PRs and wastes the model on files where a lens has nothing to say (a tests lens reviewing a migration, a data-model lens reviewing pure logic).

Instead, a **high-thinking planner** stage reads the manifest, surprises, risk, and ripple artifacts, and produces a `ReviewPlan`: a list of `(file, lens, contextFiles, thinking, reason)` tasks plus an `excluded` list with reasons. The planner sees the whole picture; the workers do not.

Each worker:

- Runs in a forked session with `setActiveTools` restricted to `read`, `grep`, `find`, `ls`. No edits, no shell, no network.
- Receives a system prompt seeded from `SKILL.md`'s lens-specific text plus the planner's reason for spawning it.
- Reads one file in one lens. Returns structured findings.

Parallelism is capped at 5 and progress is reported to the HUD as workers complete.

### Why heuristic risk scoring, not LLM

A gate that depends on LLM judgment to decide its own depth is unfalsifiable: if it misses file 37, you cannot tell whether the rule was wrong or the model was wrong. Heuristic rules with weights are auditable and tunable. The LLM can *explain* a score in the report. It must not produce it.

### Why a deterministic indexer

Without a non-LLM stage that produces a structured PR manifest, the risk scorer collapses back into LLM judgment and inherits the "loudest file wins" failure. The indexer also lets every downstream lens navigate by symbol reference instead of re-reading file contents, which keeps each lens's context window small enough to reason carefully.

For Python: `ast` for the symbol-level change set, `jedi` for caller graph and type impact, Alembic detection for migrations, `pyproject.toml` diff for new deps.

### Why coverage is a matrix

"File opened once" is theater. The honest question is "was this file deep-reviewed by every applicable lens." The coverage matrix tracks `indexed -> scanned -> deep-reviewed-by-lens-X -> verified`. It lets the verifier emit precise "what I did not verify" output and lets the gate refuse confident verdicts on incomplete coverage.

Coverage is enforced from outside the agents: a `tool_call` hook in the extension marks files as touched as workers read them. The agents cannot lie about coverage because they are not the ones writing it.

### Why ripple analysis is its own stage

The doctrine's "blast radius" and the original review checklist's cross-file contract checks both point at the same need: tell the reviewer what *unchanged* code is at risk. That is the single most valuable output and the thing a human reviewer cannot do quickly on a large PR. Burying it inside a generic lens loses it. Making it a stage forces it to produce a discrete artifact (`ripples.json`) and a dedicated report section.

### Why the harness must be able to recuse

The doctrine names "responsible non-review" as a valid verdict. A harness that always produces a confident verdict, even when coverage is thin or the PR touches a domain it cannot ground-truth, is doing exactly what the doctrine warns against (hallucinated evidence). The verifier owns this judgment.

---

## Layout

```
pr-review-harness/
  DESIGN.md                  source-of-truth design document
  review-pr.ts               registers /review-pr; orchestrates the pipeline
  fetch.ts                   gh integration, CI signal pull
  triage.ts                  60-second tier classification
  predict-then-diff.ts       description-only prediction + surprise extraction
  indexer-python.ts          Python AST + jedi, via exec()
  premise-check.ts           reinvention, library substitute, Chesterton, goal alignment
  risk-scorer.ts             deterministic rules + weights
  ripple-analysis.ts         the "higher view" producer
  scout.ts                   per-file summaries on cheap model
  planner.ts                 plans (file, lens) tasks for fan-out
  lens-worker.ts             one forked session per (file, lens) task
  call-site-walker.ts        new public function -> real caller verification
  finding-filter.ts          drop deliberately-ignored categories
  severity-labeler.ts        enforce must-fix quality bar
  coverage.ts                lens x file x tier matrix; tool_call tap
  verifier.ts                gates verdicts on coverage
  hud.ts                     live TUI widget + details + log overlays
  renderer.ts                writes REPORT.md
  _test-hud.ts               visual test harness for the HUD
  doctrine/
    SKILL.md                 vendored review doctrine (default source of truth)
  _lib/
    doctrine.ts              parses SKILL.md, exposes lenses + ignore-buckets
    manifest.ts              shared TypeScript types
    rules.ts                 triage + risk rule weights
    paths.ts                 run-dir layout helpers
    gh.ts                    thin wrapper over gh CLI
    git.ts                   thin wrapper over git log -S, git blame
    diff-slice.ts            extract per-file diff hunks from rawDiff
    worktree.ts              isolated checkout for the PR head
    subagent.ts              forked-session helper
    indexer.py               Python AST script invoked from exec()
```

## Usage

The harness is loaded as a pi extension. A copy of the review doctrine ships at `doctrine/SKILL.md` and is used by default. To point at your own project's doctrine instead, set `REVIEW_DOCTRINE_PATH` to its absolute path before launching pi.

```
# Default: uses the vendored doctrine/SKILL.md
pi -e /path/to/pr-review-harness/review-pr.ts

# Or override with your project's SKILL.md:
REVIEW_DOCTRINE_PATH=/path/to/your/project/.claude/skills/reviewing-pull-requests/SKILL.md \
  pi -e /path/to/pr-review-harness/review-pr.ts

# then inside pi:
/review-pr 229
/review-pr https://github.com/owner/repo/pull/229
/review-pr owner/repo#229
```

If the resolved doctrine file does not exist, the harness refuses to register `/review-pr` rather than falling back to a generic reviewer.

Artifacts and the final report are written to `~/.pi/agent/runs/pr-<num>/`. The live TUI widget cycles via `ctrl+shift+v` (or `/review-view`); details and log overlays via `ctrl+shift+d` and `ctrl+shift+g` (or `/review-details`, `/review-log`).

### Requirements

- [pi](https://earendil.works) installed globally (`@earendil-works/pi-coding-agent`); the bundle imports pi's TS APIs at runtime.
- `gh` CLI authenticated to read the target repo.
- Python 3 for `_lib/indexer.py` (stdlib only, no third-party packages).

## Status and scope

- Initial target: Python repositories. The indexer is language-specific by design; the rest of the pipeline is language-agnostic.
- v1 ships without a golden PR fixture set. Risk weights and lens prompts are tuned by intuition until then.
- No budget cap at v1. Quality first. The chokepoint is the lens fan-out; degradation can be added there without restructuring.
- No GitHub side effects, ever. The harness only reads.

See `DESIGN.md` for the full rationale behind every stage and the deferred questions for v1+.
