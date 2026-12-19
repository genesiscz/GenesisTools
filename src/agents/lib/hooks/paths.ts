import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeSessionId } from "@genesiscz/utils/agents/session-id";
import { SafeJSON } from "@genesiscz/utils/json";

/**
 * Per-command scratch: it must not survive a reboot, and it must never land inside a user
 * repository where `git status` would show it.
 *
 * `tmpdir()` rather than a literal `/tmp`, for two reasons. It is the only Windows-portable
 * form (`scripts/ci/lint-rules.ts` enforces that), and on macOS it resolves to the per-user
 * `$TMPDIR` under `/var/folders`, which is mode 700. A capture holds copies of dirty files,
 * which can include a `.env` a command just wrote, so a user-private directory is the right
 * home for it and world-readable `/tmp` was not.
 *
 * It is a FUNCTION, not a constant: `TMPDIR` is what the test suite moves to keep its captures
 * private, and a value frozen at import time would ignore it.
 */
export function hookDataRoot(): string {
    // The `ai` segment is what the GenesisClaude hook this port replaced wrote, and the parity
    // harness (retired 2026-10-12) compared both renderings over ONE tree. It stays: renaming it
    // would orphan every capture already on disk from `gc`. It says `ai` while the command is
    // `agents`: deliberate continuity, not an oversight.
    return join(tmpdir(), "GenesisTools", "ai", "hooks", "data");
}

/**
 * 🛑 Every identifier that becomes a path segment is validated HERE, at the boundary.
 *
 * `parseHookPayload` takes `session_id` and `tool_use_id` verbatim from the payload, and the
 * post phase ends with `rmSync(dir, { recursive: true, force: true })`. A `toolUseId` of
 * `../../..` would therefore resolve the capture directory back up to `hookDataRoot()` or
 * beyond, and the sweep would delete it. The harness is the only writer of those fields
 * today, which makes this unlikely rather than impossible — and the blast radius is a
 * recursive delete, so it is validated rather than trusted. The test is the shared session-id
 * one (`@genesiscz/utils/agents/session-id`): one segment, no `.`/`..`, no control character.
 */
export function safeSegment(value: string | undefined): string | null {
    return safeSessionId(value);
}

function requireSegment(kind: string, value: string): string {
    const safe = safeSegment(value);

    if (safe === null) {
        throw new Error(`refusing to build a capture path from an unsafe ${kind}: ${SafeJSON.stringify(value)}`);
    }

    return safe;
}

/**
 * The admission record of the `narrow-git` status mode for one worktree: a sibling of `hookDataRoot()`, so the capture
 * sweep never reads it as a harness folder. Named by a hash of the root path.
 */
export function narrowAdmissionPath(root: string): string {
    const name = createHash("sha256").update(root).digest("hex").slice(0, 20);
    return join(hookDataRoot(), "..", "narrow-admission", `${name}.json`);
}

export function sessionDir(harness: string, sessionId: string): string {
    return join(hookDataRoot(), requireSegment("harness", harness), requireSegment("session id", sessionId));
}

export function callDir(harness: string, sessionId: string, toolUseId: string): string {
    return join(sessionDir(harness, sessionId), "diff", requireSegment("tool call id", toolUseId));
}

/**
 * Sibling of `hookDataRoot()`, holding one tiny record per rendered file change.
 *
 * It is deliberately NOT under the data root: `collectStaleCaptures` walks that as
 * `<harness>/<session>/diff/<call>`, and a directory of loose files there would be read as a
 * harness full of sessions.
 */
export function claimsRoot(): string {
    return join(tmpdir(), "GenesisTools", "ai", "hooks", "claims");
}

/**
 * Sibling of `claimsRoot()`: one index per session of every path its tool inputs named, and
 * the transcript offset that index was read up to. Outside the data root for the same reason
 * the claims are: `collectStaleCaptures` walks that tree as `<harness>/<session>/diff/<call>`.
 */
export function mentionsRoot(): string {
    return join(tmpdir(), "GenesisTools", "ai", "hooks", "mentions");
}

/** When a post phase last swept abandoned captures (`sweepAbandonedCaptures`): its mtime is the time. */
export function sweepStampPath(): string {
    return join(tmpdir(), "GenesisTools", "ai", "hooks", "sweep.stamp");
}

/** When a code-mode script's call last ran and when the id self-check last spoke (`scriptCallIdNotice`). */
export function scriptCallStampPath(): string {
    return join(tmpdir(), "GenesisTools", "ai", "hooks", "script-calls.json");
}

/** The unpushed reminder's per-repository cache and its once-per-interval claims. */
export function unpushedRoot(): string {
    return join(tmpdir(), "GenesisTools", "ai", "hooks", "unpushed");
}

/** The machine-wide ledger of which session took which changed file; see `diff/attribution.ts`. */
/** The sessions at work, as the last hook process found them (`active-snapshot.ts`); beside the touches ledger. */
export function activeSessionsPath(): string {
    return join(tmpdir(), "GenesisTools", "ai", "hooks", "active-sessions.json");
}

export function touchesPath(): string {
    return join(tmpdir(), "GenesisTools", "ai", "hooks", "touches.log");
}
