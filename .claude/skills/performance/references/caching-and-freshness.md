# Caches that never show older data

Contents: 1. the rule · 2. file identity · 3. `FileIdentityCache` · 4. time-derived fields · 5. the session rows
cache and the daemon · 6. the hub server · 7. incremental scans of append-only files · 8. what was rejected.

## 1. The rule

The user's requirement (2026-10-12): no change may ever show staler, less live or older content; more live is the
goal. A cache is acceptable only when it can skip work for input that provably did not change, and the proof is
taken fresh on every use. Ask of every cache: "what input could change without this cache noticing?" If the
answer is not "none", the cache is wrong, however rare the case.

## 2. File identity

- A file's identity is its inode, size, mtime and ctime (`fileIdentity(path)` in `src/utils/fs/identity-cache.ts`).
  Any write moves the ctime, and a replaced file gets a new inode, so a rewrite that keeps size and mtime still
  shows. The mtime alone is not enough.
- Take the identity BEFORE reading the file. A write during the read then leaves a newer identity than the one
  stored, and the next use reads the file again. Taking it after the read can pin old content to a new identity.
- A `stat` costs about 2.5 µs; re-reading identities on every call is cheap. Never replace it with "the folder did
  not change" (APFS does not update a folder's mtime on an append) or with a time-to-live.

## 3. `FileIdentityCache` (`src/utils/fs/identity-cache.ts`)

- Folder identity can cache names alone, not file contents or metadata. For the settled-folder guard and tests, see `filesystem.md` (84020755ac).

```ts
const cache = new FileIdentityCache<Header>({
    limit: 10_000,
    persist: { path: () => toolDataDir("x", "cache", "headers.json"), version: 1, isValue: isHeader },
});
await cache.load();                       // once per process; merges a saved file under in-memory entries
const identity = await fileIdentity(path);
const hit = cache.get(path, identity);    // only when the identity matches exactly
if (!hit) { const value = read(path); if (identity) cache.set(path, identity, value); }
await cache.save();                       // temporary file + rename, only when something changed
```

- Bump `version` whenever the meaning of a cached value changes (a parser change, a new field). A file of another
  version is ignored, never half-trusted. `isValue` checks every saved entry; one that fails is dropped.
- Do not cache failures (a missing header, a read error): read again and report again next time.
- **The limit must exceed what one pass touches.** A cache smaller than one pass evicts each entry just before the
  pass needs it and never hits: the tail cache held 2,000 entries for 2,404 transcripts and missed every one on every
  full listing (1,832 ms against 911 ms once the limit was 20,000). The cache is least-recently-used, and evicting an
  entry the same process used logs a warning (`[identity-cache] evicted an entry this process used`), so a limit
  that has become too small shows in the day log instead of silently costing a second.
- `fileIdentity` is a synchronous `statSync`: the async `stat` cost about 4 times the CPU (cold Codex discovery
  40 → 27 ms, warm 27 → 14 ms).
- Users: Codex rollout headers (`codex-discovery.ts`, persisted), Claude tail usage (`session-rows.ts`, persisted).
  The Grok summary cache (`grok-discovery.ts`) is the same idea in memory with a string identity.
- Effect: a fresh process re-reads only changed files. The usage daemon's row build went from 1,180 to 423 ms of
  CPU; Claude tail usage of 627 transcripts costs about 390 ms uncached and a `stat` per file cached.
- Tests run with a sandboxed `GENESIS_TOOLS_HOME` (bunfig preload), so a persisted cache never touches real data.

## 4. Time-derived fields

A cached answer must not freeze a value that depends on the clock. The session list's `cacheStatus` and
`cacheTtlSec` are computed when the answer is SERVED, from `lastCacheAt` and `cacheLifetimeSec` (facts of the
transcript): `withLiveCacheClocks` in `src/ai/lib/sessions/rows-cache.ts`, `computeCacheStatus` in
`src/claude/lib/usage/cache-clock.ts` (a small module, so the cheap cached path does not load the listing code).
Before, those fields were as old as the cached rows, up to 90 s.

## 5. The session rows cache and the daemon

- `~/.genesis-tools/ai/usage-sessions.json` holds one query and its rows; it is served for 90 s
  (`SESSION_ROWS_MAX_AGE_MS`), and the daemon refreshes it every minute while someone asked within the hour.
- The one deliberate exception to section 1: the hub server answers from a file up to 10 minutes old
  (`SESSION_ROWS_SERVE_STALE_MS`) while one rebuild on a worker refreshes it (6354386436). A late daemon had made the
  hub's minute refresh wait 13 to 86 s for a rebuild inside the request. Do not copy it to another cache without the
  owner's yes.
- The daemon tick (`src/ai/commands/usage/poll-daemon.ts`) does two jobs: account usage over HTTP (must stay: the
  providers keep no history of the % windows) and, as a passenger, the session rows rebuild.
- The rebuild re-reads everything every tick and re-parses only changed files. It does not skip.

## 6. The hub server

`tools hub serve` (TypeScript, unix socket `~/.genesis-tools/hub/server/hub.sock`, `src/hub/server/`) answers the
doors of `doors/index.ts` from warm memory. Every caller works without it. Started by the GenesisTools.app hub
window, and by the daemon's tick when a health probe finds nothing listening (`ensureHubServer`, at most once per 5 minutes; a busy
server is left alone). It exits after 10 minutes without a connection or when its source changes.

- Above its cap (`DEFAULT_MAX_MB` in `command.ts`, 1,536 MB), the server drops rebuildable caches and checks again
  before it restarts: cold restarts repeated four times in two hours, while a cache drop cut the footprint from 276 to
  176 MB (950d78c91a). Test both recovery below the cap and draining when the next check stays above it.
- **Work that holds the event loop goes to a worker.** A door whose first ask of a large session blocks is wrapped in
  `offEventLoop`, and the rows rebuild runs on a resident worker: the longest wait of the other doors fell from 432 to 740
  ms to 11 to 31 ms. Measure a door with `scripts/benchmarks/hub/big-session.ts` (`stallMs`).

## 7. Incremental scans of append-only files

A cache that counts what was appended since the last read (the Codex agents' tool-call scan,
`src/hub/lib/agents/codex-agents.ts`) assumes the file only grows. "The file is at least as large as before" is not
proof of that: a file replaced by a larger one passes. Keep the inode beside the size and offset, and start over when
it differs (the old code kept the old file's count for a replaced rollout; fixed with a test that fails on it). An
in-place rewrite that keeps the inode and grows is still not caught; if that can happen, also compare the prefix
that was read. The transcript scans hash it with xxHash3 over 4 KB blocks: 0.09 ms of CPU per MB, against 0.41 with
SHA-256 (7b79314715).

## 7a. Change events must cover every writer (2026-10-25)

A model refreshed by change events is only as fresh as its event source. GenesisKit's `GitRepoModel` listened to the
`.git` folder and to saves in the viewer, so edits by other programs never refreshed the status or the file dates:
"Last update" showed a note 5 h old while files changed minutes ago. It now also watches the working tree (`.git`
excluded, throttled to 3 s). Ask of every event-driven model: "which writer does not produce this event?"

- Reload on the first event after quiet, then merge roots and reload at most once per stated gap. One busy watcher caused 394 reloads and 2,173 git runs in an hour (e5123a600a). A view may lag by that gap; test continuous writes and the first event after quiet.

## 8. Rejected

- **Skip the daemon's rebuild when no session file changed.** The rows also depend on the pin journal, cmux
  references, Grok account files, the history index and the clock; a skip check that missed one would serve old
  rows until another file changed. The identity cache gets most of the saving exactly.
- **A time-to-live on file-derived data.** Always older by up to the TTL.
- **Caching an mtime and not stat'ing.** The `stat` is the check.
