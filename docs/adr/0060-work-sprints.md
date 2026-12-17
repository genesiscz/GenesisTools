---
status: Accepted
date: 2026-12-09
---

# Keep sprints in work.db as a table of day spans per project, with no overlap inside a project

The owner asked for a sprint band in the work web (w_jdvvcrif). The store needs a sprint shape that every door can
set and read, and a read that names the current sprint of a project.

A sprint lives in `work.db` (migration `2026-12-work-sprints`), table
`sprints (id, project, name, start_day, end_day, created_ts, updated_ts)`, reached through the method table:
`sprints { project?, projects?, current? }` (returns `today` and rows with `current`), `sprintSet { name?, id?,
project?, start?, end? }` and `sprintDelete { sprint, project? }` (`src/utils/work/sprints.ts`). The axis is the
project: a sprint belongs to one project, as the items do, and the project defaults to the folder's. Days are local
`YYYY-MM-DD`, and the end day belongs to the sprint. `sprintSet` refuses a span that shares a day with another
sprint of the same project (`SPRINT_OVERLAP`), checked under the write lock, so a project has one current sprint or
none, and the UI draws one band with no rule to pick between two. A name is unique within its project, so
`sprint-set "Sprint 12" --end …` changes the sprint it names and a second run of the same command changes nothing.
A sprint writes no `changes` row and starts no connector sync, like the tag registry (ADR 0057): it names days, and
it is not work.

Main disadvantage: an item does not point at a sprint. "What is in this sprint" is read as the items whose plan
days (start, due) fall in the span, so an item without days is in no sprint, and a team that plans by assigning
items to a sprint would need a field on the item later.

Rejected: a field `sprint` on each item (it repeats the span on every item, and moving a sprint's end would edit
every item in it); sprints as items of a new type (a sprint would show up in lists, READY and the outline, and would
need states that mean nothing for a span of days); sprints in the machine config file (that file holds rules agents
read, and a web edit would race the CLI); overlapping sprints with a "current" pick rule (the band would need a
tie-break that no one asked for).
