import { statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { logger } from "@genesiscz/utils/logger";
import type { ChangesWindowRead, ChangesWindowRequest, WindowWriter } from "../types";
import { advanceLines, CHUNK_BYTES, changesCache, type LineFold, sameGeneration } from "./changes-window-cache";
import { parseCodexRollout, visitRolloutLine } from "./codex-changes";
import { findCodexRollout } from "./codex-locate";

interface LedgerEntry {
    id: string;
    offset: number;
    cwd: string | null;
    /** When the turn started (epoch ms), from its `task_started` line; null without a readable time. */
    at: number | null;
}
/** One path of a completed change line: where the line is, its turn, and the path a move sends the file to. */
interface ChangeSpan {
    offset: number;
    end: number;
    turnId: string;
    path: string;
    movedTo: string | null;
}
function emptyFacts() {
    return {
        ledger: new Map<string, LedgerEntry>(),
        cwds: new Set<string>(),
        cwd: null as string | null,
        dirs: new Set<string>(),
        writers: new Map<string, WindowWriter[]>(),
        offsets: new Map<string, number>(),
        firstChange: new Map<string, number>(),
        /** The turn each change names, so a covered change keeps its turn in a window bounded at its end. */
        callTurns: new Map<string, string>(),
        /** Every change path in file order, so a period's read ends where the states of its changes are settled. */
        spans: [] as ChangeSpan[],
    };
}

/**
 * Where a read from `from` may stop and still give each change it keeps the states the whole rollout gives it.
 * `fillStates` walks a file back from the disk through every later change of that file, and a move walks its old path
 * back from the state of the new one. So the read holds every kept change (a change may be recorded after its turn
 * ended), then every later change of a file a held change touched, and of every file a held move went to.
 */
function readEnd(spans: ChangeSpan[], from: number, least: number, kept: (turnId: string) => boolean): number {
    let end = least;
    const files = new Set<string>();
    for (const span of spans) {
        if (span.offset >= from && kept(span.turnId)) {
            end = Math.max(end, span.end);
            files.add(span.path);
        }
    }
    for (let grew = true; grew; ) {
        grew = false;
        for (const span of spans) {
            if (span.offset < from || !files.has(span.path)) {
                continue;
            }
            end = Math.max(end, span.end);
            if (span.movedTo !== null && !files.has(span.movedTo)) {
                files.add(span.movedTo);
                grew = true;
            }
        }
    }
    return end;
}
interface Cache {
    facts?: LineFold<ReturnType<typeof emptyFacts>>;
    lines?: LineFold<string[]>;
}
const windows = changesCache<Cache>("session-changes codex windows");
const markers = ["\\u", '"task_started"', '"turn_context"', '"FileChange"'].map((s) => Buffer.from(s));
// The window also keeps user message items, so its turns carry the prompts the full parse gives them.
const windowMarkers = [...markers, Buffer.from('"user"')];

export function codexChangesWindow(sessionId: string, request: ChangesWindowRequest): ChangesWindowRead | null {
    const path = findCodexRollout(sessionId);
    if (!path) {
        return null;
    }
    try {
        if (path.endsWith(".zst")) {
            windows.delete(path);
            return { supported: false, reason: "F6: compressed rollout has no raw line offsets" };
        }
        if (statSync(path).size < CHUNK_BYTES) {
            windows.delete(path);
            return { supported: false, reason: "F5: small rollout" };
        }
        const cache = windows.get(path, () => ({}));
        const identity = fileIdentity(path);
        cache.facts = advanceLines({
            path,
            kept: cache.facts,
            initial: emptyFacts,
            line(facts, bytes, offset) {
                if (!markers.some((marker) => bytes.includes(marker))) {
                    return;
                }
                visitRolloutLine(bytes.toString(), facts.cwd, {
                    turn(id, at) {
                        if (!facts.ledger.has(id)) {
                            const ms = at === null ? Number.NaN : Date.parse(at);
                            facts.ledger.set(id, { id, offset, cwd: facts.cwd, at: Number.isNaN(ms) ? null : ms });
                        }
                    },
                    context(cwd) {
                        facts.cwd = cwd;
                        facts.cwds.add(cwd);
                    },
                    change(change) {
                        facts.dirs.add(dirname(change.path));
                        facts.offsets.set(change.callId, Math.min(offset, facts.offsets.get(change.callId) ?? offset));
                        facts.callTurns.set(change.callId, change.turnId);
                        facts.spans.push({
                            offset,
                            end: offset + bytes.length + 1,
                            turnId: change.turnId,
                            path: change.path,
                            movedTo: change.movedTo,
                        });
                        facts.firstChange.set(
                            change.turnId,
                            Math.min(offset, facts.firstChange.get(change.turnId) ?? offset)
                        );
                        const path = resolve(change.path);
                        const writers = facts.writers.get(path) ?? [];
                        writers.push({ callId: change.callId, at: change.at, wildcard: false });
                        facts.writers.set(path, writers);
                    },
                    prompt() {},
                });
            },
        });
        const facts = cache.facts.state;
        const ledger = [...facts.ledger.values()];
        let index = Math.max(0, ledger.length - request.turns);
        // A period starts the window at the last turn before it, so its first read already reaches back far enough.
        if (request.since !== undefined) {
            const since = request.since;
            const first = ledger.findIndex((entry) => entry.at !== null && entry.at >= since);
            index = Math.min(index, Math.max(0, first === -1 ? ledger.length - 1 : first - 1));
        }
        let start = ledger[index]?.offset ?? 0;
        for (const call of request.cover ?? []) {
            const offset = facts.offsets.get(call);
            if (offset === undefined) {
                return { supported: false, reason: "F7: unknown rollout call" };
            }
            start = Math.min(start, offset);
        }
        // Hold changes with a trailing turn id, even an item recorded before its turn started. `earliest[i]` is the first
        // change of any turn from ledger[i] on, and a change whose turn the ledger never saw always counts, so each pass
        // reads one number instead of every turn's first change.
        const earliest = new Array<number>(ledger.length + 1).fill(Infinity);
        for (let i = ledger.length - 1; i >= 0; i--) {
            earliest[i] = Math.min(earliest[i + 1]!, facts.firstChange.get(ledger[i]!.id) ?? Infinity);
        }
        let orphanMin = Infinity;
        for (const [id, offset] of facts.firstChange) {
            if (!facts.ledger.has(id)) {
                orphanMin = Math.min(orphanMin, offset);
            }
        }
        let previousStart: number;
        do {
            previousStart = start;
            while (index > 0 && ledger[index].offset > start) {
                index--;
            }
            start = Math.min(ledger[index]?.offset ?? 0, earliest[index]!, orphanMin);
        } while (index > 0 && start < previousStart);
        const cut = ledger[index];
        const earlierTurns = new Set(ledger.slice(0, index).map((entry) => entry.id));
        // A period leaves out the turns that start after `until`, past one turn of margin, and any covered change keeps
        // its turn. The read stops where the states of the changes it keeps are settled (`readEnd`).
        const { until } = request;
        const past =
            until === undefined
                ? -1
                : ledger.findIndex((entry, i) => i > index && entry.at !== null && entry.at > until);
        let keepTo = past === -1 ? ledger.length : past + 1;
        const positions = new Map(ledger.map((entry, i) => [entry.id, i]));
        for (const call of request.cover ?? []) {
            const turn = positions.get(facts.callTurns.get(call) ?? "");
            if (turn !== undefined) {
                keepTo = Math.max(keepTo, turn + 1);
            }
        }
        const laterTurns = new Set(ledger.slice(keepTo).map((entry) => entry.id));
        const complete = index === 0;
        const end = readEnd(
            facts.spans,
            cut?.offset ?? 0,
            ledger[keepTo]?.offset ?? cache.facts.consumed,
            (turnId) => !laterTurns.has(turnId)
        );
        if (!complete) {
            const kept = cache.lines;
            const reusable =
                kept?.start === cut.offset &&
                kept.consumed === end &&
                kept.ino === cache.facts.ino &&
                kept.size === cache.facts.size &&
                kept.mtime === cache.facts.mtime &&
                kept.ctime === cache.facts.ctime;
            // A range of the generation the facts just read: no hash of the bytes before the cut. The rollout must
            // still be that generation after the read, as when the window read to the end and matched the facts' mark.
            cache.lines = reusable
                ? kept
                : advanceLines({
                      path,
                      start: cut.offset,
                      until: end,
                      verified: cache.facts,
                      initial: (): string[] => [],
                      line(lines, bytes) {
                          if (windowMarkers.some((marker) => bytes.includes(marker))) {
                              lines.push(bytes.toString());
                          }
                      },
                  });
            if (cache.lines.ino !== cache.facts.ino || !sameGeneration(cache.facts, statSync(path))) {
                throw new Error("rollout changed between facts and window");
            }
        }
        // The parse, and the full read a complete window falls back to, rebuild update states from the files on disk
        // now. Every path a change named is such a file, so a reused answer rechecks them all, missing ones included.
        const working = [...facts.writers.keys()].map((file) => [file, fileIdentity(file)] as const);
        const transcript = parseCodexRollout(
            sessionId,
            complete ? [] : (cache.lines?.state ?? []),
            undefined,
            cut?.cwd
        );
        transcript.turns = transcript.turns.filter(
            (turn) => !earlierTurns.has(turn.turnId) && !laterTurns.has(turn.turnId)
        );
        transcript.calls = transcript.calls.filter((call) => !laterTurns.has(call.turnId));
        transcript.cwds = [...facts.cwds];
        logger.debug(
            {
                transcriptPath: path,
                cutOffset: cut?.offset ?? 0,
                skippedTurns: index,
                laterTurns: laterTurns.size,
                readEnd: complete ? null : end,
                bytesTotal: cache.facts.size,
            },
            "rollout changes window"
        );
        return {
            supported: true,
            window: {
                transcriptPath: path,
                unchanged: () =>
                    findCodexRollout(sessionId) === path &&
                    isDeepStrictEqual(fileIdentity(path), identity) &&
                    working.every(([file, before]) => isDeepStrictEqual(fileIdentity(file), before)),
                transcript,
                earlierTurns,
                laterTurns,
                editedDirs: [...facts.dirs],
                shellCalls: new Set(),
                writersOf: (path) => facts.writers.get(path) ?? [],
                complete,
                windowTurns: ledger.length - index,
                sessionTurns: ledger.length,
            },
        };
    } catch (error) {
        windows.delete(path);
        logger.info({ error, transcriptPath: path }, "F6: rollout window unavailable");
        return { supported: false, reason: "F6: unstable or unreadable rollout" };
    }
}
