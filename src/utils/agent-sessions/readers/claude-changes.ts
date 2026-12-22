import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";
import { readPrefixMark } from "@genesiscz/utils/ai/transcripts/file-scan";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { SessionToolCall, SessionTranscript } from "@genesiscz/utils/session-changes/types";
import type { SessionChangesRead } from "../types";
import {
    CHUNK_BYTES,
    changesCache,
    factsStillHold,
    grownGeneration,
    type LineFold,
    readBuffer,
    sameGeneration,
} from "./changes-window-cache";
import {
    applyToolResult,
    backupReader,
    emptyParseState,
    finishTranscript,
    isParsedLine,
    type ParseCursor,
    type ParseState,
    parsedLineTexts,
    parseLines,
    readClaudeTranscript,
    subagentFiles,
    type UnmatchedResult,
} from "./claude-changes-parse";
import { canonicalClaudeTranscriptSync } from "./claude-locate";

const { log } = logger.scoped("session-changes");

/**
 * `NativeSessionReader.readChanges` for Claude: the session's canonical transcript (`canonicalClaudeTranscriptSync`,
 * so a title-only stub copy under another project folder never wins), read together with its sub-agents' transcripts.
 * Folded, so a resident process (the hub server) reads only what the files gained since its last ask. The line parser
 * is `claude-changes-parse.ts`.
 */
export function claudeSessionChanges(sessionId: string): SessionChangesRead | null {
    const transcriptPath = canonicalClaudeTranscriptSync(sessionId);

    return transcriptPath ? { transcriptPath, transcript: readClaudeTranscriptFolded(transcriptPath) } : null;
}

/** One transcript file read up to its last complete line, with what its lines leave for the merge. */
export interface FileFold {
    start: number;
    ino: number;
    /** Bytes up to and including the last newline already parsed. */
    consumed: number;
    mark: string;
    state: ParseState;
    cursor: ParseCursor;
    /** Sub-agent prompts, in line order (`ParseHooks.prompt`). */
    prompts: Array<[string, string]>;
    /** Tool results whose call is in another file, in line order (`ParseHooks.unmatched`). */
    unmatched: UnmatchedResult[];
}

interface SessionFolds {
    main: FileFold | null;
    agents: Map<string, FileFold>;
}

const sessions = changesCache<SessionFolds>("session-changes folds");

/**
 * `fold` brought up to the file's last complete line, or a new fold read from the start when the file was replaced,
 * shortened or rewritten. Null when the file ends in a line without its newline that the full parse would read
 * (it parses as JSON): the caller then parses the whole session.
 */
export function advanceFrom(options: {
    path: string;
    agentId: string | null;
    fold: FileFold | null;
    start: number;
    /** The facts this read belongs to: only the bytes they covered are read. */
    verified?: LineFold<unknown>;
    /** With `verified`: the read ends at this turn start, inside the verified bytes. */
    until?: number;
}): FileFold | null {
    const { path, agentId, fold, start, verified, until } = options;
    const fd = openSync(path, "r");
    try {
        const stat = fstatSync(fd);
        const { ino } = stat;
        // A live session grows while it is read: only the bytes its facts covered are read, and hashed to prove them.
        const grown = verified !== undefined && grownGeneration(verified, stat);
        if (verified && !grown && !sameGeneration(verified, stat)) {
            return null;
        }
        // A window bounded at its end reads up to a turn start inside the verified bytes and hashes none of them.
        const bounded = verified !== undefined && until !== undefined && until < verified.consumed;
        const size = bounded ? until : verified ? verified.consumed : stat.size;
        if (start > size) {
            return null;
        }
        // A bounded fold resumes only as the same range of the same facts.
        const candidate =
            fold?.start === start &&
            fold.ino === ino &&
            fold.consumed <= size &&
            (!bounded || fold.mark === verified.mark);
        if (verified && candidate && fold.consumed === size && fold.mark === verified.mark) {
            return fold;
        }
        let prefix =
            bounded || (verified && !candidate && !grown)
                ? undefined
                : readPrefixMark(fd, candidate ? fold.consumed : start);
        const usable = candidate && (bounded || prefix?.digest() === fold.mark);
        const current: FileFold =
            usable && fold
                ? fold
                : {
                      ino,
                      consumed: start,
                      start,
                      mark: "",
                      state: emptyParseState(),
                      cursor: { currentTurn: null },
                      prompts: [],
                      unmatched: [],
                  };
        if (candidate && !usable && !bounded) {
            prefix = readPrefixMark(fd, start);
        }

        const hooks = {
            prompt: (promptId: string, prompt: string) => current.prompts.push([promptId, prompt]),
            unmatched: (result: UnmatchedResult) => current.unmatched.push(result),
        };
        let at = current.consumed;
        // One read buffer for every chunk: a new one per chunk, and a copy of each carried tail, were a fold's largest
        // garbage (two 8 MB buffers per chunk), and the allocator kept their pages long after the fold.
        let buffer = readBuffer(Math.min(CHUNK_BYTES, size - at));
        let kept = 0;
        while (at < size) {
            if (kept === buffer.length) {
                const grown = Buffer.allocUnsafe(buffer.length * 2);
                buffer.copy(grown, 0, 0, kept);
                buffer = grown;
            }

            const got = readSync(fd, buffer, kept, Math.min(buffer.length - kept, size - at), at);
            if (got === 0) {
                break;
            }

            at += got;
            const bytes = buffer.subarray(0, kept + got);
            const lastNewline = bytes.lastIndexOf(10);
            if (lastNewline === -1) {
                kept = bytes.length;
                continue;
            }

            // Only the lines a parse reads are decoded: decoding the whole chunk made a string of every line, about 30%
            // of them lines no rule reads. A cold fold of a 329 MB session (170 sub-agent files) peaked at 630 MB RSS
            // that way and at 450 MB this way (2026-11-03, three interleaved runs each).
            const lines = parsedLineTexts(bytes.subarray(0, lastNewline), current.state);
            parseLines(lines, agentId, current.state, current.cursor, hooks);
            current.consumed += lastNewline + 1;
            prefix?.update(bytes.subarray(0, lastNewline + 1));
            kept = bytes.length - lastNewline - 1;
            buffer.copyWithin(0, lastNewline + 1, bytes.length);
        }

        const carry = buffer.subarray(0, kept);
        const checkpoint = prefix?.finish();
        const now = fstatSync(fd);
        if (bounded) {
            // The read hashed nothing. A generation that moved since the facts is accepted only after their bytes
            // hash the same: an append can follow a rewrite in place.
            if (
                current.consumed !== size ||
                (!sameGeneration(verified, now) && (!grownGeneration(verified, now) || !factsStillHold(fd, verified)))
            ) {
                return null;
            }
        } else if (grown) {
            if (current.consumed !== verified.consumed || checkpoint?.digest !== verified.mark || now.ino !== ino) {
                return null;
            }
        } else if (
            checkpoint?.stable === false ||
            (verified && (current.consumed !== verified.consumed || !sameGeneration(verified, now)))
        ) {
            return null;
        }

        current.mark = checkpoint?.digest ?? verified?.mark ?? "";
        const tail = carry.toString("utf8");
        if (tail.length > 0 && isParsedLine(tail)) {
            try {
                SafeJSON.parse(tail, { strict: true });
                return null;
            } catch (error) {
                // A partial line, as a full parse sees it too: skipped.
                log.debug({ error }, "partial tail line skipped");
            }
        }

        return current;
    } finally {
        closeSync(fd);
    }
}

/**
 * The full parse's state from the folds, on copies, in the full parse's order: main, then each sub-agent as
 * `subagentFiles` lists them. A sub-agent's results for calls of earlier files apply first, then its prompts fill
 * main turns still without one, then its calls join, and the calls it added take the launching call's turn when
 * their own turn is not a main turn (`parseClaudeTranscript`).
 */
export function merge(
    main: FileFold,
    agents: Array<{ fold: FileFold; parentToolUseId: string | null }>,
    isMainTurn: (id: string) => boolean = (id) => main.state.turns.has(id)
): ParseState {
    const state: ParseState = {
        calls: new Map([...main.state.calls].map(([id, call]) => [id, { ...call }])),
        inputs: new Map(main.state.inputs),
        turns: new Map([...main.state.turns].map(([id, turn]) => [id, { ...turn }])),
        cwds: new Set(main.state.cwds),
        promptOfMessage: new Map(main.state.promptOfMessage),
        backups: [...main.state.backups],
    };

    for (const { fold, parentToolUseId } of agents) {
        for (const cwd of fold.state.cwds) {
            state.cwds.add(cwd);
        }

        for (const result of fold.unmatched) {
            const call = state.calls.get(result.toolUseId);
            if (call) {
                applyToolResult(state, call, result);
            }
        }

        for (const [promptId, prompt] of fold.prompts) {
            const turn = state.turns.get(promptId);
            if (turn && turn.prompt === "") {
                turn.prompt = prompt;
            }
        }

        for (const [id, input] of fold.state.inputs) {
            state.inputs.set(id, input);
        }

        // Only this file's own calls are walked: a walk of every call of the session per sub-agent file cost
        // 28,345 calls times 151 files on each refresh of one large session (650 to 870 ms warm, 2026-11-11).
        const added: SessionToolCall[] = [];
        for (const [id, call] of fold.state.calls) {
            const copy = { ...call };
            if (!state.calls.has(id)) {
                added.push(copy);
            }

            state.calls.set(id, copy);
        }

        const parentTurn = parentToolUseId ? state.calls.get(parentToolUseId)?.turnId : undefined;
        if (parentTurn) {
            for (const call of added) {
                if (!isMainTurn(call.turnId)) {
                    call.turnId = parentTurn;
                }
            }
        }
    }

    return state;
}

/**
 * `readClaudeTranscript`, reading only what each file gained since the last call in this process: a resident
 * process (the hub server) answers the hub's per-tool-row asks for a live session without reading the whole
 * session again (223 MB main + 366 MB of sub-agents cost ~1.5 s per ask, 2026-10-08). Falls back to the full read
 * when a file ends in a complete line without its newline, or a file cannot be read.
 */
export function readClaudeTranscriptFolded(
    transcriptPath: string,
    { minBytes = CHUNK_BYTES }: { minBytes?: number } = {}
): SessionTranscript {
    const sessionId = basename(transcriptPath).replace(/\.jsonl$/, "");
    try {
        // A small session parses whole in a few ms: not worth the memory a fold holds.
        if (statSync(transcriptPath).size < minBytes) {
            sessions.delete(transcriptPath);
            return readClaudeTranscript(transcriptPath);
        }

        const kept = sessions.get(transcriptPath, () => ({ main: null, agents: new Map() }));
        const main = advanceFrom({ path: transcriptPath, agentId: null, fold: kept.main, start: 0 });
        kept.main = main;
        if (!main) {
            return readClaudeTranscript(transcriptPath);
        }

        const files = subagentFiles(transcriptPath);
        const agents: Array<{ fold: FileFold; parentToolUseId: string | null }> = [];
        const seen = new Set<string>();
        for (const file of files) {
            seen.add(file.path);
            const fold = advanceFrom({
                path: file.path,
                agentId: file.agentId,
                fold: kept.agents.get(file.path) ?? null,
                start: 0,
            });
            if (!fold) {
                kept.agents.delete(file.path);
                return readClaudeTranscript(transcriptPath);
            }

            kept.agents.set(file.path, fold);
            agents.push({ fold, parentToolUseId: file.parentToolUseId });
        }

        for (const path of kept.agents.keys()) {
            if (!seen.has(path)) {
                kept.agents.delete(path);
            }
        }

        log.debug({ transcriptPath, subagents: agents.length }, "session transcript from folds");
        return finishTranscript(sessionId, merge(main, agents), backupReader(sessionId));
    } catch (error) {
        log.debug({ error, transcriptPath }, "session transcript fold failed; reading it whole");
        sessions.delete(transcriptPath);
        return readClaudeTranscript(transcriptPath);
    }
}
