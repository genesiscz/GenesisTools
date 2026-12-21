---
name: handoff-to
description: Offload work to another model or agent, and pick which one (Codex/GPT-6.3 Astra, GPT-6.2 Sol and Luna, grok, sonnet, opus, fable). Triggers on "give this to codex", "let codex implement this", "run codex on this", "codex subagent", "tools codex", "give this to grok", "run grok on this", "offload this", "hand this off", "second opinion from GPT", "second opinion from grok", "parallelize this across models", "which model should do X" — and use it proactively whenever a bounded, well-specified task should go to a worker while this session reviews.
---

# handoff-to — pick the worker, then dispatch

This file answers two questions: **who does it**, and **is it ready to leave**. The per-backend mechanics live in reference files, so you load only the one you need.

| Worker | Dispatch via |
|---|---|
| Codex / GPT-6.3 Astra, GPT-6.2 Sol, Luna | Read `references/codex.md` — **mandatory**; never hand-roll `tools codex` or `codex exec` from memory |
| Grok / grok-4.x | Read `references/grok.md` — never hand-roll a bare `grok -p` (isolation and safety flags are non-obvious) |
| sonnet / opus / fable executed inside Claude Code | `Agent` with `model:`, or `Workflow` for fan-out — **the default when Claude Code is the host** |
| Claude executed from Codex, on a **different account**, or as headless `claude -p` | Read `references/claude.md` — a native Codex GPT subagent may drive `tools claude worker`, but `spawn_agent` itself does not select a Claude model |

The reference files sit next to this one, at `${CLAUDE_PLUGIN_ROOT}/skills/handoff-to/references/`. Claude Code substitutes that placeholder at load time; it is not a shell variable. If you see it unsubstituted, build the path from the "Base directory for this skill" line printed when this skill loaded. If both fail, Read `plugins/genesis-tools/skills/handoff-to/references/<backend>.md` in the GenesisTools repo.

⚠️ **Picking Claude does not automatically mean `references/claude.md` when Claude Code is the host.** Its `Agent` tool keeps the native harness. From Codex, however, native `spawn_agent` selects a Codex model; to execute Claude, use the separate process in `references/claude.md`. The native Codex subagent can still be the driver that spawns, steers, reads, and checks that Claude worker.

## Model rankings

Higher = better. **Cost** = what is actually paid (not list price). **Intelligence** = how hard a problem you can hand it unsupervised. **Taste** = UI/UX, code quality, API design, copy.

| model | cost | intelligence | taste |
|---|---|---|---|
| fable-5-2 | 3 | 10 | 9 |
| gpt-6.3-astra | 4 | 9 | 7 |
| opus-5-6 | 5 | 10 | 9 |
| gpt-6.2-sol | 9 | 8 | 7 |
| sonnet-5-6 | 7 | 9 | 8 |
| gpt-6.1-terra | 10 | 7 | 6 |
| gpt-6-luna | 10 | 7 | 5 |
| haiku-5-5 | 10 | 7 | 6 |
| grok-4.7 | 7 | 7 | 5 |

<!-- updated 2026-09-23: GPT-6 Sol/Luna, Opus 5.5 and grok-4.7 scored from launch benchmarks; opus-5, fable-5, gpt-5.6-* and grok-4.6 rows retired -->
<!-- updated 2026-09-30: gpt-6.1-sol replaces gpt-6-sol and sonnet-5-5 replaces sonnet-5, both from launch data -->
<!-- updated 2026-10-13 17:32: haiku-5-5 added from launch data; sonnet-5-5 cache reads halved -->
<!-- updated 2026-10-27 03:48: gpt-6.1-terra added from launch data (released 2026-10-26) -->
<!-- updated 2026-11-10 03:51: fable-5-2 replaces fable-5-1 (released 2026-11-09, $8/$40, about 30% faster output) -->
<!-- updated 2026-11-20 18:12: gpt-6.2-astra and gpt-6.2-sol added from launch data (released 2026-11-17); fable-5-2 and opus-5-5 checked against fable-5-2's own launch data, scores unchanged -->

<!-- updated 2026-12-16 05:50: Astra 6.3 and Sol 6.2 are the current Codex family aliases -->
<!-- updated 2026-12-21 22:05: opus-5-6 replaces opus-5-5 and sonnet-5-6 replaces sonnet-5-5, same prices, scored provisionally from launch data (released 2026-12-21) -->
[GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) keeps GPT-6.2 Astra's
$8 input, $0.40 cached input and $40 output per million tokens. Its ranking carries forward the prior
Astra scores provisionally. The measurements below describe the versions they name.

Historical list prices per MTok (input/output) include gpt-6-astra
$10/$50, fable-5-2 $8/$40 (2026-11-10; fast mode $16/$80), opus-5-6 and opus-5-5 $4/$20, gpt-6.1-sol $2/$10, sonnet-5-6 and sonnet-5-5 $2/$10, gpt-6-luna $0.10/$0.50,
haiku-5-5 $0.10/$0.50 (5x for a prompt over 100K tokens), grok-4.7 $2/$6. Sonnet 5.5 cache reads cost
$0.10 since 2026-10-07, half the earlier $0.20.
gpt-6.1-terra (2026-10-26) costs $1/$5 with cached input at $0.05: half of gpt-6.1-sol, with the same 272K
long-context band.
gpt-6.1-sol has GPT-6 Sol's list price but cached input at $0.10 (5% of input, half of 6 Sol's), so
cache-heavy agent loops cost less than on 6 Sol; Artificial Analysis measured $0.72 per Intelligence
Index task against $1.05 for gpt-6-sol and $3.26 for gpt-6-astra.
gpt-6.2-astra (2026-11-17) costs $8/$40 with cached input at $0.40: 20% below gpt-6-astra, and the same
list price as fable-5-2. gpt-6.2-sol (2026-11-17) keeps gpt-6.1-sol's $2/$10 and $0.10 cached input.
Artificial Analysis measured, at an equal Intelligence Index score of 62, $2.52 per task for gpt-6.2-astra
(xhigh) against $9.08 for fable-5-2 (high); that is why Astra's cost score is 4 and Fable's is 3.
GPT-6 prompts above 272K input tokens bill 2x input and 1.5x output; grok-4.7 bills 2x above 200K.
Subscription quota and API-equivalent cost are different measures. Do not infer that a worker is free.

Every worker turn books its cost: the turn report ends with `cost: $X API-equivalent (subscription, billed $0) · as Claude ≈ Opus $Y / Sonnet $Z (estimate)`, and `status --json` carries it under `cost`. `tools ai-spend workers --since 7d --by backend,model` (or `--by label`, `--by name`) shows the spend over time; tag a run with `spawn --label "review-loop pr511"` to group it. The Claude figures price the same tokens at the current Opus and Sonnet and are estimates, never measurements.

Launch benchmarks behind the scores (vendor-reported, different harnesses, so read them as tiers, not ranks):

- Terminal-Bench 4.0: opus-5-5 66.4%, gpt-6-astra 57.7%, fable-5-1 55.8%, grok-4.7 37.6%.
- DeepSWE v1.1: gpt-6-astra 74.1%, gpt-6.1-sol on par with Astra (6.4 points above gpt-6-sol's best, at lower effort), grok-4.7 71.0% (high), gpt-6-sol 68.8% (max), fable-5-1 67.4%, gpt-6-luna 66.6% (max).
- gpt-6.1-sol against the others (OpenAI, 2026-09-29): above opus-5-5 on GDP.pdf and AutomationBench (+2.2 points at medium), within 2.1 points of gpt-6-astra on OSWorld 2.0 (max). gpt-6-astra still leads Terminal-Bench Science (68.1%), so it stays the escalation for the hardest research.
- sonnet-5-5 (Anthropic, 2026-09-28): within about two points of opus-5-5 on most launch benchmarks, at half the price; its output is about 30% faster than sonnet-5's.
- gpt-6.1-terra (OpenAI, 2026-10-26): Terminal-Bench 4.0 50.3% at max (gpt-5.6-terra 21.5%); on Agents' Last Exam at medium on par with gpt-6-astra at a tenth of its price per token; over three times faster than gpt-6-astra and gpt-6.1-sol. OpenAI still names Sol and Astra for the most complex coding.
- FrontierCode v1.1 Main: opus-5-5 54.4%, gpt-6-astra 53.3%, fable-5-1 50.3 to 50.9%.
- Humanity's Last Exam with tools: fable-5-1 65.0%, gpt-6-astra 57.2%. Artificial Analysis Coding Agent Index: fable-5-1 70, gpt-6-astra 67.

Launch data of November 2026 (fable-5-2 on 2026-11-09, gpt-6.2 on 2026-11-17; read on 2026-11-20):

- Artificial Analysis Intelligence Index v5, top effort: fable-5-2 65, gpt-6.2-astra 62 (gpt-6-astra 57),
  opus-5-5 59, gpt-6.2-sol 57 (gpt-6.1-sol 55).
- FrontierCode 2.0: fable-5-2 50.2% at xhigh (Cognition's run; 49.1% in Anthropic's, 45.3% at high),
  opus-5-5 45.5%, gpt-6.2-astra 44.2%, gpt-6.2-sol 43.8% at about a fifth of Astra's cost per task,
  gpt-6-astra 42.8%, gpt-6.1-sol 39.0%.
- fable-5-2 (Anthropic's system card): SWE-bench Pro 93.0% (fable-5-1 81.2%), Terminal-Bench-Science 74.6%.
  KingBench 4 (six whole projects from one prompt each): fable-5-2 70%, opus-5-5 57.8%. opus-5-5 still leads
  SWE-bench Multimodal.
- ⚠️ Artificial Analysis Coding Agent Index (Codex harness, max effort): gpt-6.2-astra is flat against
  gpt-6-astra, and gpt-6.2-sol is 3 points BELOW gpt-6.1-sol. The Sol drop comes from a 14-point drop on
  SWE-Atlas-QnA-AA: it leaves key facts out of answers about a codebase. OpenAI's own tests: both 6.2 models
  fail more often than gpt-6-astra to say what blocked their work (Astra 22.28% against 11.09% with no
  developer prompt). Early testers called Astra uneven and hard to steer in delegated work.
- That Sol drop is a result at MAX effort only. On the Intelligence Index (nine tests, two of them coding)
  gpt-6.2-sol is above gpt-6.1-sol at each effort, and faster: xhigh 56 against 52 ($0.65 against $0.76 per
  task, 5.7 against 10.4 minutes), high 55 against 50, medium 53 against 46. Nobody published the Coding Agent
  Index at xhigh.
- So the 6.2 scores equal their predecessors' here: the gains are in price, science and long workflows, not in
  coding-agent quality. Re-rank after real use, and read a 6.2 worker's "nothing blocked me" as unproven.

Launch data of December 2026 (opus-5-6 and sonnet-5-6 on 2026-12-21, all from Anthropic's launch post):

- FrontierCode 2.0 Main: opus-5-6 57.6% and sonnet-5-6 52.1% (both xhigh), gpt-6.3-astra 44.1%. In November
  fable-5-2 had 50.2% and opus-5-5 45.5%.
- Terminal-Bench 4.1: opus-5-6 73.0%, sonnet-5-6 67.9%, gpt-6.3-astra 67.3%. Terminal-Bench-Science 0.1: 79.3%,
  74.9%, 78.9%.
- Artificial Analysis Intelligence Index v5.1: opus-5-6 65, gpt-6.3-astra 61, sonnet-5-6 59. The November figures
  above are v5, so do not compare the two lists.
- sonnet-5-6 costs about 10% more than sonnet-5-5 at default effort in Claude Code, because it pulls more tools into
  its context. At low effort it costs less and still beats sonnet-5-5. Its default effort is medium (sonnet-5-5: high).
- Both decline more biology, cryptography and LLM-pretraining requests than their predecessors.

opus-5-6 is the default Claude worker for work that ships: it is above fable-5-2 on FrontierCode 2.0 at half the
price per token. fable-5-2 stays at intelligence 10 as a second top-tier view on the hardest ambiguous reasoning; the
launch post has no direct comparison of the two. The opus-5-6 and sonnet-5-6 scores are provisional, from vendor data
only; re-rank after real use. The grok-4.7 scores are
provisional (added 2026-09-23 from launch data only); re-rank after real use.

How to apply:

- Defaults, not limits. Standing permission to override: if a cheaper model's output misses the bar, rerun with a smarter one without asking. **Judge the output, not the price tag. Escalating costs less than shipping mediocre work.**
- Cost is a tie-breaker only. When axes conflict for anything that ships: intelligence > taste > cost.
- Codex mechanical work and bounded exploration use Luna, and implementation requiring judgment uses GPT-6.2 Sol (`gpt-6.2-sol`, the `sol` alias). Use GPT-6.3 Astra (`gpt-6.3-astra`, the `astra` alias) for the difficult cases described below.
- Anything user-facing (UI, copy, API design) needs taste ≥ 7.
- Claude plan/implementation reviews: opus-5-6 by default, fable-5-2 when the problem needs the deepest reasoning. Codex code-review workers use gpt-6.2-sol unless the user requests another model. For a cheaper Claude worker, use sonnet-5-6.
- Never Haiku 4.5 for work that ships (thin wrapper/relay agents are fine). Haiku 5.5 beats gpt-6-luna on Anthropic's launch benchmarks (Terminal-Bench 4.0 39.2% against 16.4%, OSWorld 2.1 72.4% against 48.9%), so it fits the same mechanical and exploration work Luna does; not design or user-facing work.
- GPT-6.3 Astra, GPT-6.2 Sol and Luna use native Codex collaboration when exposed by the host, or the Codex CLI otherwise. Codex native run aliases include Astra, Sol, Terra (`gpt-6.1-terra`) and Luna; see its reference for named-account launch. Grok supports subscription and explicit API-key worker auth as described in its reference. Claude models use Claude Code's `Agent`/`Workflow`, or the separate process in `references/claude.md`. A native Codex GPT subagent can drive that process, but remains the driver rather than the Claude execution model.
- **Spreading load across Claude accounts is a billing decision, not a quality one.** `references/claude.md` changes who pays; it does not change how good the model is. Pick the model first from this table, then decide which account runs it.
- Grok's niche: cheap parallel second opinions and bounded fix-it work in a scratch dir or worktree. Its harness has no mid-turn approvals, so route work needing supervised writes in a live checkout to Codex instead.

## Codex model selection

Follow the user's explicit model choice and live AGENTS.md routing first.
Set a model explicitly; an Astra parent should not make every worker Astra.

| Task | Model | Default effort |
|---|---|---|
| Mechanical extraction, formatting, simple lookups, or a fully specified small edit | `gpt-6-luna` | low |
| Bounded repository exploration, tracing an established call path, or gathering evidence | `gpt-6-luna` | medium |
| Visual reasoning, computer use, form filling, or drafting internal text (not user-facing copy: taste 6 is below the gate of 7) | `gpt-6.1-terra` | medium |
| Normal implementation and reproducible debugging | `gpt-6.2-sol` | medium |
| Code review of a PR or branch | `gpt-6.2-sol` | `--mode review --base <ref>`: high up to 15 files and 800 lines, xhigh above |
| Difficult cross-system reasoning, ambiguous failures, or an evidence-backed escalation | `gpt-6.3-astra` | high |

`gpt-6.2-sol` accepts `low` to `max` effort only; `none` and `minimal` return an error, as on Astra.

**Effort is the review's depth: spawn every Codex review with `--mode review --base <ref>`.** Measured on
2026-10-22 with nine Sol reviews at `medium`: 1 to 4 minutes each, 8 to 26 tool calls, and 358 to 2,399
reasoning tokens, also for a 125-file, 6,200-line PR. The findings were real, but no worker could have read
every file. `--mode review` now does the depth work the brief used to ask for: it computes the manifest
(`git diff --numstat <base>...HEAD`), gives the worker its tier's review contract (read every hunk, callers and
tests, probes, the `Files reviewed: n of N` line), picks the tier from the diff size when `--effort` is omitted
(high up to about 15 files and 800 lines, xhigh above; `max` only when you name it for a risky cross-system PR;
`low` and `medium` need `--allow-shallow`), and proposes a split by folder above about 60 files (`--paths`).
After each turn it gates the depth (coverage against the manifest, reasoning tokens per 100 changed lines,
finding shape): a miss steers the same session once with the unread files, a second miss reruns one tier higher
in a new session (`<name>-<tier>`), and after that the review is `shallow`, never done. The brief names the
milestone, the PR and the negative constraints; it no longer restates depth rules. See every review run with
`tools codex reviews [--since 24h] [--pr <n>] [--label <text>] [--verdict shallow]`, and one in depth with
`tools codex review-depth <name>`.
Astra is the escalation tier, not the default for exploration. Keep the cheaper worker's
findings and failed verification when escalating. If a model is unavailable, disclose the
fallback and select the nearest suitable tier instead of silently choosing Astra.

Use native subagent model selection when the current host supports the requested model.
If an override cannot be combined with a full-history fork, use `fork_turns: "none"`
with a self-contained brief, or the smallest supported partial-history fork.
For a separate Codex CLI worker, read `references/codex.md` and use `--model` and `--effort`.

`review_model` controls built-in Codex review. It does not select arbitrary review
subagents, so explicitly choose Sol for those. Internal permission Auto Review is a
separate mechanism and is not selected through this routing table.

## Task routing

| Task | Route |
|---|---|
| Design decisions, naming, interface shape | Stay here — decide first, then hand the decision down |
| Spec'd mechanical implementation, boilerplate, big renames | Codex |
| Test writing against a fixed contract | Codex |
| Second-opinion code review | Codex, read-only only if the deliverable is inline. A vault note or report file is a writable job. See § Read-only tax |
| Ambiguous / underspecified work | Stay here until spec'd, THEN offload |
| Cross-file refactor requiring judgment calls | Stay here, use Sol for a bounded implementation, or Astra for difficult cross-system reasoning; opus/fable remain Claude options |
| Long-running bounded sweep while this session reviews | Codex, parallel drivers with `isolation: "worktree"` |

Rule of thumb: **taste stays here, precision ships out.**

## Readiness gate (applies to every route)

Do not dispatch until all five hold. If any fails, the task is not ready to offload — finish specifying it first.

1. The prompt is **self-contained**: the worker has none of this conversation's context.
2. There is a **verification command** the worker can run itself, with the expected observable output stated — **and the worker's sandbox can actually run it** (see § Read-only tax).
3. **Negative constraints are explicit** — "do NOT create new files", "do NOT commit", "do NOT touch `src/x/`", size limits. Workers obey these reliably when spelled out, and not otherwise.
4. **Checkpoints are named** — the points at which the worker must stop and report instead of pressing on. The generic contract (honour Stop-and-report, real verify output only, two failed verifies means stop, paths character for character, the `RESULT/AT/CHANGED/VERIFY/OPEN` report lines) is injected by every harness from `src/utils/worker/contract.ts`; the brief supplies only the task-specific milestone and negative constraints.
5. **The deliverable matches the sandbox.** A `--write deny` / `--readonly` worker cannot write a file. If the deliverable is a path on disk (Obsidian vault note, report.md, anything `mkdir`/`cp` would create), do **not** dispatch deny. `--writable-root` under deny does **not** make that write work (Codex, 2026-08-31 12:15: `apply_patch` still rejected with "writing is blocked by read-only sandbox"). Spawn recipe: `references/codex.md` § File deliverables. Inline chat text may use deny.

## 🛑 Read-only tax — decide this before you dispatch

"Read-only" does not mean "everything except editing your code". On both backends it also blocks the worker from **writing its own report** and from **running tests**. Observed on a real Codex review handoff (2026-08-27): the worker could not write the report file it was asked for, and two attempts to run Jest died on a read-only temp dir. It executed zero test assertions and still produced a confident "Test quality" section.

So when you route a review:

- **File deliverable** (vault, report.md, any path): not a deny job. Do not pass `--write deny` or grok `--readonly`. Codex recipe in `references/codex.md` § File deliverables. Grok: default jail with `--cwd` at the note folder, or write `/tmp` and copy.
- **Inline deliverable**: say so in the brief. Do not ask the worker to write a path.
- Expect **no executed verification** under deny unless you granted writable temp/cache dirs for the test runner. That is all `--writable-root` is for under deny. It is not a report-file hatch.
- **Any claim a read-only reviewer makes about test or runtime behavior is inference, not observation.** Ask it for the command it ran and that command's real output. If there is none, say so when you relay the finding.

Per-backend spawn flags live in the reference files. Do not invent a deny+writable-root hybrid for a vault write.

## Driver versus execution model

The **driver** owns the worker lifecycle: spawn, steer, read, status, approvals, and final verification. The **execution model** does the delegated task. Choose them separately.

- In Claude Code, a `genesis-tools:agent-driver` subagent normally drives external Codex, Grok, or Claude workers. Use sonnet by default; use opus when unplanned architecture or approval boundaries require more judgment.
- In Codex, use native collaboration for Codex-native work. When the execution model must be Claude, a native Codex GPT subagent may be the driver for `tools claude worker`; its GPT model does not turn the worker into GPT, and `spawn_agent` does not select Claude.
- External workers use the model flag of their own backend (`tools codex spawn --model`, `tools claude worker spawn -m`, or the Grok backend). That flag does not select the driver.

Treat process metadata and transcripts as authoritative over a driver's self-report. A driver has been observed omitting its final verdict and relaying stale state after work finished. Check `status` and `read` on the worker backend before waiting, retrying, or declaring completion.

## Never trust the self-report

Whatever the worker says it did, re-run the verification command yourself and read the diff before integrating.

## Experiment parity

The worker harness injects a shared contract covering checkpoints, verification evidence, scope changes, and final report fields. That contract can materially change how an ordinary runtime behaves. When comparing models or runtimes, give each arm an equivalent contract, project configuration, sandbox, tools, and stopping rule—or state that the comparison measures the handoff harness as well as the model.

## Account and history boundaries

Forward an account explicitly supplied by the orchestrator; do not substitute desktop login or duplicate a native auth file. Codex workers accept --account; human-driven `tools codex run <account>` uses the account-bound server. Native Claude/Codex/Grok history searches auto-index on use. Manual index maintenance is optional and separate from credential import or source migration, which requires authorization. See the provider references and `../claude-history/SKILL.md`.

Provider history uses the existing `~/.genesis-tools/claude-history/index.db`: bounded metadata and statistics, with source-backed text/context. That database also holds historical usage/spending observations. Optional history rebuild must preserve those rows; do not delete the database or recreate a parallel transcript mirror.
