---
status: Accepted
date: 2026-12-08
---

# Keep the dashboard's UI state in work.db, one revisioned row per namespaced key

The dashboard kept its settings, saved views and open rows in the browser's localStorage. A second browser, a private
window or a reset of the browser data started from nothing. The owner asked on 2026-12-08 for "a Settings on that page
which will have durable settings such as which columns to show, which to hide".

The state lives in `work.db` (migration `2026-12-work-v6-ui-state`), table `ui_state (key, value, rev, updated_ts)`,
reached through the method table: `uiGet { keys }` and `uiSet { key, value, ifRev? }`
(`src/utils/work/ui-state.ts`). A key is namespaced by its surface (`web.settings`, `web.views`, `web.favorites`,
`web.recents`) or, when surfaces share it, by its domain (`work.templates`), so the Mac app can add `mac.` keys with
no migration. Each value carries its own `v`, and the reader of a known key accepts every older shape (v0 is the
shape the browser kept in localStorage), so a writer never has to migrate the stored row first. Settings nest
`global` and `projects`, and a value of a project overrides the global one. `uiSet` checks `ifRev` under the write
lock and answers `REV_CONFLICT`, as the item writes do. It writes no `changes` row and starts no connector sync: UI
state is not work.

Main disadvantage: every surface's preferences share one database file with the work items, so a copy of `work.db`
carries them, and a bad writer can grow the file (one value is capped at about 512 KB).

Rejected: localStorage only (the loss the owner named); the machine config file `~/.genesis-tools/work/config.json`
(that file holds rules that agents read, and a settings change of the web would race the CLI writing a rule); one row
per setting (a settings page writes many at once, and one guarded document keeps them consistent); a journal entry
per change (it would put preference noise into the history of the work and wake the sync).
