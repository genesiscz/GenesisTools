---
status: Accepted
date: 2026-12-01
---

# Watch classified ads in a new tool with typed source chains and a completeness-gated event history

The owner asked on 2026-12-01 for a monitor that finds a PS5 Pro on Bazos.cz, Sbazar.cz and Datart.cz, keeps
baselines so an agent can see what was created, removed or repriced between the last run, the last 3 or the last 10,
pre-classifies each listing (Pro, Slim, original, unknown), and composes sources from reusable steps
("defineSource() and defineSourceType() so you can go rss -> normalize or someshop -> rss -> normalize"). The design
came from an arena: a Fable and an Opus candidate converged, and a Codex cross-judge picked the Fable one (24/30
against 20/30). The design notes live in the owner's notes, outside the repository.

`tools bazar` (`src/bazar/`) owns bazaar ads and shop products alike. A step kind is `defineSourceType`, a
factory that keeps its generics, and a source is `defineSource` with routes built as `pipe(step).to(step).normalize(fn)`;
the compiler checks that the output of each step is the input of the next. Sources sit in one table, `SOURCES`, and
`SourceId` and the config types derive from it, so a source is one folder plus one line. Datart is a bazar source
with `lifecycle: "stock"`, not a `tools shops` client: shops has no removal, event or completeness model, its matcher
and notification reasons are grocery shaped, and each shop there edits two shared files. A later shop source (Smarty
was named as one) would be another stock-lifecycle bazar source; none ships today.

History is an append-only `events` table keyed by run. A read is `CompleteRead`, `PartialRead` or `FailedRead`,
and `markMissing` accepts only the complete type, so a blocked, cut or failed read cannot remove a listing; a missing
listing becomes `removed` only after a probe confirms it. Windows (`--runs N`, `--since`, a cursor by event id) are
SQL over finished runs. Each event stores the class at event time. A run snapshot file is written before the
database apply. The ps5 classifier is data plus a tier ladder; storage and price fill `likely` and flags, never the
class, and an agent verdict overrides the ladder while the listing text hash still matches.

Main disadvantage: two tools now know about retail shops, and `tools shops` price history does not see Datart. The
generic `jsonld` and `html-attr-json` steps are the seam a later shops client can reuse.

Rejected: Datart in `tools shops`; one `fetchAll()` interface per site with no steps (every shop would repeat
fetch and extraction); a tuple-typed chain (unreadable errors); a per-run observations table (about 1,000 rows per
full run for answers the events give); `tools monitor` as the store (one guid set, no removal or price change);
weighted voting in the classifier (weights can beat the model-code precedence).
