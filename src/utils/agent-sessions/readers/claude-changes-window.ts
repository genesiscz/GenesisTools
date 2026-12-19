import { statSync } from "node:fs";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { logger } from "@genesiscz/utils/logger";
import { cpuMeta, profiler } from "@genesiscz/utils/profile";
import type { ChangesWindowRead, ChangesWindowRequest, SessionChangesWindow } from "../types";
import { advanceLines, CHUNK_BYTES, changesCache, type LineFold } from "./changes-window-cache";
import { advanceFrom, type FileFold, merge } from "./claude-changes";
import { advanceClaudeFacts, type FoldedFacts, sessionFacts } from "./claude-changes-facts";
import { loadClaudeFacts, saveClaudeFacts } from "./claude-changes-facts-store";
import {
    backupFiles,
    backupReader,
    emptyParseState,
    finishTranscript,
    type ParseState,
    parseLines,
    subagentFiles,
} from "./claude-changes-parse";
import { canonicalClaudeTranscriptSync } from "./claude-locate";

interface Cache {
    files: Map<string, FoldedFacts>;
    facts?: ReturnType<typeof sessionFacts>;
    main?: FileFold;
    lookbehind?: LineFold<ParseState>;
    agents: Map<string, FileFold>;
}
const windows = changesCache<Cache>("session-changes window folds");
const prof = profiler.scope("session-changes");
const { log } = logger.scoped("session-changes");
const historyMarker = Buffer.from('"file-history-');
/** Reads of one window while its live transcript keeps growing, before it falls back to the full computation. */
const RACE_ATTEMPTS = 3;

function readFacts(cache: Cache, paths: string[], sessionId: string) {
    if (!cache.facts && !cache.files.size) {
        cache.files = loadClaudeFacts(sessionId);
    }
    const current = new Map<string, FoldedFacts>();
    let changed = paths.length !== cache.files.size;
    const previous = cache.files.keys();
    for (const [i, path] of paths.entries()) {
        const kept = cache.files.get(path);
        const mark = kept?.mark;
        const fold = advanceClaudeFacts(path, i === 0, kept);
        current.set(path, fold);
        changed ||= fold.mark !== mark || fold !== kept || path !== previous.next().value;
    }
    cache.files = current;
    if (changed) {
        saveClaudeFacts(sessionId, current);
    }
    if (changed || !cache.facts) {
        cache.facts = sessionFacts(current);
    }
    return cache.facts;
}

function checkedFold(
    path: string,
    agentId: string | null,
    kept: FileFold | undefined,
    start: number,
    facts: FoldedFacts,
    end?: number
) {
    if (
        kept?.start === start &&
        kept.ino === facts.ino &&
        kept.consumed === (end ?? facts.consumed) &&
        kept.mark === facts.mark
    ) {
        return kept;
    }
    const fold = prof.measure("window parse", () =>
        advanceFrom({ path, agentId, fold: kept ?? null, start, verified: facts, until: end })
    );
    if (!fold || fold.ino !== facts.ino || fold.mark !== facts.mark) {
        throw new Error("transcript changed between facts and window parse");
    }
    return fold;
}

function readWindow(path: string, request: ChangesWindowRequest, cache: Cache, query: string): ChangesWindowRead {
    const sessionId = basename(path, ".jsonl");
    const agents = subagentFiles(path);
    const inputs = (files: typeof agents) => [
        fileIdentity(path),
        ...files.map((file) => [file.path, file.parentToolUseId, fileIdentity(file.path)]),
    ];
    const before = inputs(agents);
    const backups = new Map<string, ReturnType<typeof fileIdentity>>();
    const unchanged = () =>
        canonicalClaudeTranscriptSync(query) === path &&
        isDeepStrictEqual(before, inputs(subagentFiles(path))) &&
        [...backups].every(([file, identity]) => isDeepStrictEqual(identity, fileIdentity(file)));
    const facts = prof.measure(
        "facts",
        () => readFacts(cache, [path, ...agents.map((agent) => agent.path)], sessionId),
        prof.enabled ? cpuMeta() : undefined
    );
    const mainFacts = cache.files.get(path);
    if (!mainFacts || facts.ambiguous) {
        return { supported: false, reason: "F6: ambiguous or unavailable transcript facts" };
    }
    const ledger = [...mainFacts.state.ledger.values()];
    const isMainTurn = (id: string) => mainFacts.state.ledger.has(id);
    const indexOf = new Map(ledger.map((entry, i) => [entry.id, i]));
    let index = Math.max(0, ledger.length - request.turns);
    // A period starts the window at the last turn before it, so its first read already reaches back far enough.
    if (request.since !== undefined) {
        const since = request.since;
        const first = ledger.findIndex((entry) => entry.at !== null && entry.at >= since);
        index = Math.min(index, first === -1 ? ledger.length - 1 : Math.max(0, first - 1));
    }
    const previous = cache.main ? ledger.findIndex((entry) => entry.offset === cache.main?.start) : -1;
    if (previous >= 0 && ledger.length - previous <= Math.max(4 * request.turns, request.turns + 64)) {
        index = Math.min(index, previous);
    }
    const forced = new Set<string>();
    // The end a covered main call needs: the turn after the one it starts in, as `endAfter` keeps one turn past a
    // period. Its result may land later still, which `lateEnd` follows once the call is read.
    let coverEnd = 0;
    const coverCall = (id: string) => {
        const call = facts.calls.get(id);
        if (!call) {
            return false;
        }
        if (call.path === path) {
            while (index > 0 && ledger[index].offset > call.offset) {
                index--;
            }
            const turn = ledger.findLastIndex((entry) => entry.offset <= call.offset);
            coverEnd = Math.max(coverEnd, Math.min(ledger.length, turn + 2));
        } else {
            forced.add(call.path);
        }
        return true;
    };
    for (const id of request.cover ?? []) {
        if (!coverCall(id)) {
            return { supported: false, reason: "F7: unknown Claude call" };
        }
    }
    // A main call before the first prompt can produce a trailing turn, even when every prompt is outside the window.
    if (mainFacts.state.unplaced) {
        index = 0;
    }
    let lateResultCovers = 0;
    const { until } = request;
    // The first turn the window leaves out at its end: past `until`, plus one turn for the checkpoints Claude writes
    // when the next prompt starts.
    const endAfter = (from: number) => {
        const first = until === undefined ? -1 : ledger.findIndex((e, i) => i > from && e.at !== null && e.at > until);
        return first === -1 ? ledger.length : Math.min(ledger.length, first + 1);
    };
    // A result in a later turn finishes a call of the window and moves it into that turn, as the full parse does.
    const lateEnd = (main: FileFold, end: number) => {
        let next = end;
        for (const call of main.state.calls.values()) {
            if (call.finishedAt !== null || !mainFacts.state.resultIds.has(call.id)) {
                continue;
            }

            // The turn the result line is in: its promptId may name an earlier turn, but the line is read only here.
            const at = mainFacts.state.landedTurns.get(call.id);
            if (at === undefined) {
                return ledger.length;
            }

            next = Math.max(next, Math.min(ledger.length, at + 2));
        }

        return next;
    };
    for (let round = 0; round <= 16; round++) {
        const complete = index === 0;
        const earlierTurns = new Set(ledger.slice(0, index).map((entry) => entry.id));
        const laterTurns = new Set<string>();
        const base: SessionChangesWindow = {
            transcriptPath: path,
            earlierTurns,
            laterTurns,
            editedDirs: facts.editedDirs,
            shellCalls: facts.shellCalls,
            finishedShellTurns: facts.finishedShellTurns,
            writersOf: facts.writersOf,
            sessionTurns: ledger.length,
            windowTurns: ledger.length - index,
            complete,
            lateResultCovers,
            transcript: { sessionId, calls: [], cwds: facts.cwds, turns: [] },
        };
        if (complete) {
            const checkpoints = backupFiles(sessionId);
            for (const file of checkpoints) {
                backups.set(file, fileIdentity(file));
            }
            return {
                supported: true,
                window: {
                    ...base,
                    unchanged: () => unchanged() && isDeepStrictEqual(checkpoints, backupFiles(sessionId)),
                },
            };
        }

        const cut = ledger[index];
        let end = Math.max(endAfter(index), coverEnd);
        let main: FileFold;
        for (;;) {
            main = checkedFold(path, null, cache.main, cut.offset, mainFacts, ledger[end]?.offset);
            cache.main = main;
            const next = lateEnd(main, end);
            if (next === end) {
                break;
            }

            end = next;
        }
        for (const entry of ledger.slice(end)) {
            laterTurns.add(entry.id);
        }
        const opened: Array<{ fold: FileFold; parentToolUseId: string | null }> = [];
        const held = new Set(main.state.calls.keys());
        const unmatched = [...main.unmatched];
        let phantomCapable = 0;
        let missingLauncher = false;
        let bytesParsed = main.consumed - cut.offset;
        let bytesTotal = mainFacts.size;
        const oldIndex = index;
        const oldForced = forced.size;
        for (const file of agents) {
            const agentFacts = cache.files.get(file.path);
            if (!agentFacts) {
                throw new Error("subagent disappeared");
            }
            bytesTotal += agentFacts.size;
            const ids = [...agentFacts.state.promptIds];
            const phantom = agentFacts.state.unplaced || ids.some((id) => !isMainTurn(id));
            phantomCapable += Number(phantom);
            // An explicit turn or a result for a held call takes precedence over the file's newest line time. That time,
            // not the mtime, says when it ended: a copy or a sync gives a file of old turns a new mtime.
            if (
                !forced.has(file.path) &&
                !phantom &&
                cut.at !== null &&
                agentFacts.state.lastAt !== null &&
                agentFacts.state.lastAt < cut.at - 5000 &&
                ids.every((id) => earlierTurns.has(id)) &&
                ![...agentFacts.state.resultIds].some((id) => held.has(id))
            ) {
                cache.agents.delete(file.path);
                continue;
            }
            // A sub-agent of turns after the window's end only.
            if (
                !forced.has(file.path) &&
                !phantom &&
                ids.length > 0 &&
                ids.every((id) => laterTurns.has(id)) &&
                ![...agentFacts.state.resultIds].some((id) => held.has(id))
            ) {
                cache.agents.delete(file.path);
                continue;
            }
            const fold = checkedFold(file.path, file.agentId, cache.agents.get(file.path), 0, agentFacts);
            cache.agents.set(file.path, fold);
            bytesParsed += fold.consumed;
            for (const result of fold.unmatched) {
                if (!held.has(result.toolUseId)) {
                    unmatched.push(result);
                }
            }
            if (
                phantom &&
                file.parentToolUseId &&
                !held.has(file.parentToolUseId) &&
                [...fold.state.calls.values()].some((call) => !isMainTurn(call.turnId))
            ) {
                missingLauncher = true;
            }
            for (const id of fold.state.calls.keys()) {
                held.add(id);
            }
            opened.push({ fold, parentToolUseId: file.parentToolUseId });
        }
        for (const result of unmatched) {
            if (result.promptId && earlierTurns.has(result.promptId)) {
                continue;
            }
            if (!held.has(result.toolUseId) && coverCall(result.toolUseId)) {
                lateResultCovers++;
            }
        }
        if (oldIndex !== index || oldForced !== forced.size) {
            index = Math.max(0, Math.min(index, ledger.length - 2 * base.windowTurns));
            continue;
        }
        // A late result covered a call after the window's end: read again up to its turn.
        if (coverEnd > end) {
            continue;
        }
        const state = prof.measure("merge", () => merge(main, opened, isMainTurn));
        for (const id of request.cover ?? []) {
            const turn = state.calls.get(id)?.turnId;
            const earlier = turn === undefined ? undefined : indexOf.get(turn);
            if (earlier !== undefined) {
                index = Math.min(index, earlier);
            }
        }
        if (oldIndex !== index) {
            index = Math.max(0, Math.min(index, ledger.length - 2 * base.windowTurns));
            continue;
        }
        if (missingLauncher) {
            return { supported: false, reason: "F3: phantom subagent with a launching call outside the window" };
        }
        // A moved or copied transcript may have a checkpoint even before the preceding prompt. Its message
        // still identifies it exactly. Widen the backup-only lookbehind to the first such checkpoint.
        let start = ledger[index - 1].offset;
        for (const [message, turn] of state.promptOfMessage) {
            if (!earlierTurns.has(turn)) {
                start = Math.min(start, mainFacts.state.backupOffsets.get(message) ?? start);
            }
        }
        const behind = cache.lookbehind;
        if (
            !behind ||
            behind.start !== start ||
            behind.consumed !== cut.offset ||
            behind.ino !== mainFacts.ino ||
            behind.ctime !== mainFacts.ctime
        ) {
            cache.lookbehind = advanceLines({
                path,
                start,
                until: cut.offset,
                verified: mainFacts,
                initial: emptyParseState,
                line(state, bytes) {
                    if (bytes.includes(historyMarker)) {
                        parseLines([bytes.toString()], null, state);
                    }
                },
            });
        }
        if (cache.lookbehind?.ctime !== mainFacts.ctime || cache.lookbehind.ino !== mainFacts.ino) {
            throw new Error("transcript changed during checkpoint lookbehind");
        }
        state.backups = [...(cache.lookbehind?.state.backups ?? []), ...state.backups];
        const transcript = finishTranscript(
            sessionId,
            state,
            backupReader(sessionId, (file) => backups.set(file, fileIdentity(file))),
            mainFacts.state.newestBackupTime
        );
        transcript.turns = transcript.turns.filter(
            (turn) => !earlierTurns.has(turn.turnId) && !laterTurns.has(turn.turnId)
        );
        transcript.calls = transcript.calls.filter((call) => !laterTurns.has(call.turnId));
        transcript.cwds = facts.cwds;
        for (const key of cache.agents.keys()) {
            if (!cache.files.has(key)) {
                cache.agents.delete(key);
            }
        }
        log.debug(
            {
                transcriptPath: path,
                windowTurns: base.windowTurns,
                sessionTurns: ledger.length,
                cutOffset: cut.offset,
                bytesParsed: bytesParsed + cut.offset - start,
                bytesTotal,
                laterTurns: laterTurns.size,
                subagentsOpened: opened.length,
                subagentsTotal: agents.length,
                forcedOpens: forced.size,
                phantomCapable,
                lateResultCovers,
                skippedTurns: index,
                skippedBytes: cut.offset,
            },
            "Claude changes window"
        );
        return { supported: true, window: { ...base, transcript, lateResultCovers, unchanged } };
    }
    return { supported: false, reason: "F2: too many Claude cover rounds" };
}

export function claudeChangesWindow(sessionId: string, request: ChangesWindowRequest): ChangesWindowRead | null {
    const path = canonicalClaudeTranscriptSync(sessionId);
    if (!path) {
        return null;
    }
    for (let attempt = 1; ; attempt++) {
        try {
            if (statSync(path).size < CHUNK_BYTES || path.endsWith(".zst")) {
                windows.delete(path);
                return { supported: false, reason: "F5: small or compressed Claude transcript" };
            }
            return readWindow(
                path,
                request,
                windows.get(path, () => ({ agents: new Map(), files: new Map() })),
                sessionId
            );
        } catch (error) {
            // A live session appends between the facts and the window parse. The kept folds resume at their end, so
            // another attempt reads only what was appended.
            if (attempt < RACE_ATTEMPTS && error instanceof Error && error.message.startsWith("transcript changed")) {
                log.debug({ error, transcriptPath: path, attempt }, "Claude transcript grew during a window read");
                continue;
            }

            windows.delete(path);
            log.info({ error, transcriptPath: path, attempt }, "F6: Claude changes window unavailable");
            return { supported: false, reason: "F6: unstable or unreadable Claude transcript" };
        }
    }
}
