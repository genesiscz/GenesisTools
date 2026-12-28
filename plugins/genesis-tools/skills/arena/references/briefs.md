# Seat briefs for gt:arena

Copy these and fill the angle brackets. Every brief names absolute paths, the seat number and the
one file the seat may write. Seats run in the background and report in a few lines; the files are
the real output.

## Phase 1: blind draft (spawn)

> You are seat <n> of a design arena on <Topic>. The other <k> seats, on other models, work on the
> same task at the same time. Later you will read and critique each other's designs, so write for a
> peer who will look for holes.
>
> Read `<dir>/<Topic>.brief.1.md`. Do NOT open `<Topic>.brief.2.md` or any other seat's file yet:
> this phase is blind on purpose.
>
> Write section "## 1. Original design" of `<dir>/<Topic>.<n>.arena.md`, and only that section. Set
> `status: blind-done` in its frontmatter. Name the alternatives you considered and why you rejected
> them. Score your design against each rubric criterion in one line each.
>
> This phase has NO project context. Use brief 1, references that are not part of the project (published
> docs, a library's public source) and synthetic experiments in a scratch folder to test an idea. Do not read
> the real project's code, docs or notes: they arrive with brief 2. Change nothing outside your seat file and that
> scratch folder.
> Report in at most five lines: the core idea, and the one question you are least sure of.

## Phase 2: grounding (resume the same seat at once)

> Now read `<dir>/<Topic>.brief.2.md`. It is the real case that will use the design first. Write
> section "## 2. Design with <case> in consideration" of your seat file. Do not edit section 1.
> Say what the case changed in your design and why, what it confirmed, and which parts stay general.
> If the case tempts you to special-case something, say how the general design covers it instead.
> Set `status: grounded`. Report in at most five lines.
>
> Your code folder is `<dir>/code/seat-<n>/`: probes in `probes/` named `<row id>-<what>.ts`, and the compiled
> design in `final.ts` with each block between `// @arena-block <name> -> <repo path>` and `// @arena-end`.
> In the seat file, show signatures and cite full blocks as `code/seat-<n>/final.ts#<name>`; do not paste them.
>
> When your step is done, do not end your turn. Set `status: grounded` in your own frontmatter first (the
> command refuses with exit 4 until you do), then run
> `bun <arena.ts> wait --dir <dir> --topic <Topic> --seat <n> --until status=grounded --hold` and run it
> again each time it exits 3. Each call returns within 170 s, so your context stays in the prompt
> cache while the other seats finish and while the orchestrator prepares your next step. Run each
> call as its own tool call, and start the next one yourself: never put the command in a loop inside
> a script or a shell command. A loop keeps the process waiting, but only a new model call reads
> your cache, so the command refuses a looped call (exit 6). This is the one command that a rule
> like "await a long run inside one script" does not cover. Your next step arrives as a message:
> when you see it, stop waiting and do it. When the command exits with any code but 3, read its
> line and do what it says; with no new message in front of you, exit 0 and exit 5 mean that you
> end your turn with your report. Do not count the time yourself: the command gives up for you
> after 30 minutes.

## Start with the case (spawn; replaces phases 1 and 2 with `--start case`)

> You are seat <n> of a design arena on <Topic>. The other <k> seats, on other models, work on the
> same task at the same time. Later you will read and critique each other's designs, so write for a
> peer who will look for holes.
>
> Read `<dir>/<Topic>.brief.1.md` and `<dir>/<Topic>.brief.2.md`, then the real files that brief 2 names,
> as far as you need them. Check every claim about them. Do NOT open another seat's file yet.
>
> Write section "## 2. Design with <case> in consideration" of `<dir>/<Topic>.<n>.arena.md`, and only that
> section. Section 1 stays skipped. Name the alternatives you considered and why you rejected them. Say
> where you kept the shape of today only because it exists, and what you would do without it. Score your
> design against each rubric criterion in one line each. Set `status: grounded`. Report in at most five lines.

Then the two paragraphs of phase 2 about the code folder and about `arena.ts wait` follow, word for word.

## Phase 3: review round R (resume, or fresh when `advise` says so)

> Round <R> of the review. Read the other seats' frozen copies from the end of the previous round:
> <list of `<dir>/rounds/<Topic>.<k>.r<R-1>.md` paths>. Do not read their live files; they may be
> rewriting them now. A peer's citation `code/seat-<k>/final.ts#<name>` means that block in its frozen copy
> `<dir>/rounds/<Topic>.<k>.r<R-1>.final.ts`: list the blocks with `bun <arena.ts> blocks --dir <dir> --topic <Topic>
> --seat <k> --round <R-1> --json`, then read the line range. Read the ledger `<dir>/<Topic>.ledger.md`. <For R > 1:
> The open rows are <ids>; argue only those, plus any hole you found that no row covers yet.>
>
> In your own file, append "### Round <R>" under "## 4. Round log": for each peer, what you agree
> with, what you disagree with and the evidence (a scenario, a measurement, a file), and what you
> adopt. Then rewrite "## 3. Current design" in full, so it stands alone. End the round entry with
> one line per question where the seats differ: `- <row id or NEW>: <your position in one sentence>`.
>
> Changing your mind is the point when the evidence is better; holding a position needs new
> evidence, not repetition. Set `round: <R>`. Report in at most five lines: what you changed, and
> which rows you still dispute.
>
> Your code folder is `<dir>/code/seat-<n>/`: probes in `probes/` named `<row id>-<what>.ts`, and the compiled
> design in `final.ts` with each block between `// @arena-block <name> -> <repo path>` and `// @arena-end`.
> In the seat file, show signatures and cite full blocks as `code/seat-<n>/final.ts#<name>`; do not paste them.
>
> When your step is done, do not end your turn. Set `round: <R>` in your own frontmatter first (the
> command refuses with exit 4 until you do), then run
> `bun <arena.ts> wait --dir <dir> --topic <Topic> --seat <n> --until round=<R> --hold` and run it
> again each time it exits 3. Each call returns within 170 s, so your context stays in the prompt
> cache while the other seats finish and while the orchestrator prepares your next step. Run each
> call as its own tool call, and start the next one yourself: never put the command in a loop inside
> a script or a shell command. A loop keeps the process waiting, but only a new model call reads
> your cache, so the command refuses a looped call (exit 6). This is the one command that a rule
> like "await a long run inside one script" does not cover. Your next step arrives as a message:
> when you see it, stop waiting and do it. When the command exits with any code but 3, read its
> line and do what it says; with no new message in front of you, exit 0 and exit 5 mean that you
> end your turn with your report. Do not count the time yourself: the command gives up for you
> after 30 minutes.

## Fresh seat (replaces a cold resume)

> You take over seat <n> of a design arena on <Topic>; the previous agent's cache went cold, and all
> its state is in the files. Read `<dir>/<Topic>.brief.1.md`, `<dir>/<Topic>.brief.2.md`, your seat
> file `<dir>/<Topic>.<n>.arena.md` (you write only this file), the ledger, and <the peers'
> snapshots in `<dir>/rounds/` when the step needs them>. Then do this step: <the phase 3 or phase
> 4 brief>.

## Phase 4: sign-off

> Read the master `<dir>/<Topic>.master.arena.md` and the ledger. Answer two questions. First: do
> you agree with the master as THE design to build, the one you would defend? Second: is every
> settled and decided row in the master as the ledger states it, with no decision the ledger does
> not hold, and did your own design's settled parts survive?
>
> Write "## 5. Sign-off" in YOUR seat file `<dir>/<Topic>.<n>.arena.md` (not in the master). First
> line: `confirmed` or `dissent`. For a dissent, a numbered list of reasons, each with the master
> section and the ledger row or the evidence it contradicts. Edit nothing else.

## Phase 6: judge (a new agent, never a seat)

> Compare a design with what was built from it. Design: `<master path>`, ledger `<ledger path>`.
> Build: <paths, commits>. For every master item: built as stated, built differently (how), or
> missing. List what the build adds that the master did not decide. Run the scripts and tests the
> build ships and report their real output. Verdict: VERIFIED, VERIFIED WITH CAVEATS (list), or
> REFUTED (list). Change nothing.
