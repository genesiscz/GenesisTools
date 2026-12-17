/**
 * The shared half of `NativeSessionReader.lastPrompt`: the growing tail read, the newest-first scan, the cleaning and
 * the cap. Each harness supplies its row dialect (`claude-prompt.ts`, `codex-prompt.ts`, Grok's in `grok.ts`).
 */
import { cleanTranscriptText } from "@genesiscz/utils/ai/transcripts/clean-text";
import { isHarnessDeliveryText, withoutDelegationLabel } from "@genesiscz/utils/ai/transcripts/prompt-parts";
import { type EdgeLines, readLastLines } from "@genesiscz/utils/fs/read-lines";
import { logger } from "@genesiscz/utils/logger";
import { truncateText } from "@genesiscz/utils/string";
import type { LastPromptRead } from "../types";

/**
 * The longest prompt `lastPrompt` returns, in characters; a longer one is cut and ends in "...". Measured on
 * 2026-12-17 over 26 live Claude sessions: the typed prompts were 14 to 480 characters long, while a pasted log or a
 * transcript can be any size (10 rows then held a compaction summary of 11,000 to 24,000 characters, and
 * `who --json` was 166 KB). 1,000 keeps every typed prompt measured whole for a script that matches on it and bounds
 * the JSON at about 1 KB per session.
 */
export const LAST_PROMPT_MAX_CHARS = 1_000;

/**
 * The first tail read. A busy session's last 64 KiB can be nothing but tool results and sub-agent traffic, so the
 * read doubles while the prompt (or the clock) is still missing, up to {@link LAST_PROMPT_MAX_TAIL_BYTES}.
 */
export const LAST_PROMPT_FIRST_TAIL_BYTES = 64 * 1024;
export const LAST_PROMPT_MAX_TAIL_BYTES = 1024 * 1024;

/** What one transcript row says about the session's last prompt. */
export interface PromptRow {
    /** When the row was written (epoch ms), or null when it carries no time. */
    at: number | null;
    /** The raw text a person typed in this row, or null when the row is no typed prompt. */
    typed: string | null;
}

/** How one harness's rows answer `lastPrompt`. */
export interface PromptDialect {
    /** What one line says, or undefined for a line outside the session's own conversation (or one cut by the read). */
    row(line: string): PromptRow | undefined;
    /** False for a harness whose rows carry no time (Grok): the read then stops as soon as it has the prompt. */
    timedRows: boolean;
}

/** An ISO time of a row as epoch ms, or null. */
export function rowTime(value: unknown): number | null {
    if (typeof value !== "string") {
        return null;
    }

    const at = Date.parse(value);
    return Number.isFinite(at) ? at : null;
}

/**
 * A typed prompt as one line: the harness blocks a prompt carries (a system reminder, a slash command's tags) and the
 * label in front of a task delegated through T3 ({@link withoutDelegationLabel}) go, and the whitespace collapses so a
 * table row never wraps. Empty when the text was only such blocks.
 */
export function cleanTypedPrompt(raw: string): string {
    return withoutDelegationLabel(cleanTranscriptText(raw, { slashFallback: false }));
}

/**
 * The newest typed prompt and the newest row time in `lines` (oldest first), scanned from the end. Not cut. A row whose
 * cleaned text is a harness delivery ({@link isHarnessDeliveryText}: a peer's message, an Esc marker, a T3 pull-request
 * notice) is no prompt in any harness, as in session titles. A task delegated through T3 is the session's own prompt,
 * without T3's label.
 */
export function lastPromptIn(lines: readonly string[], dialect: PromptDialect): LastPromptRead {
    let prompt: string | null = null;
    let lastActivityAt: number | null = null;

    for (let index = lines.length - 1; index >= 0; index--) {
        const found = dialect.row(lines[index]);

        if (!found) {
            continue;
        }

        if (lastActivityAt === null && found.at !== null) {
            lastActivityAt = found.at;
        }

        if (prompt === null && found.typed !== null) {
            const cleaned = cleanTypedPrompt(found.typed);
            prompt = cleaned && !isHarnessDeliveryText(cleaned) ? cleaned : null;
        }

        if (prompt !== null && (lastActivityAt !== null || !dialect.timedRows)) {
            break;
        }
    }

    return { prompt, lastActivityAt };
}

/** The read with its prompt cut to {@link LAST_PROMPT_MAX_CHARS}; the cut copy does not keep the long text. */
function capped(path: string, read: LastPromptRead): LastPromptRead {
    if (read.prompt === null || read.prompt.length <= LAST_PROMPT_MAX_CHARS) {
        return read;
    }

    logger.debug(
        { path, chars: read.prompt.length, cap: LAST_PROMPT_MAX_CHARS },
        "[last-prompt] prompt cut to the cap"
    );
    return { ...read, prompt: truncateText(read.prompt, LAST_PROMPT_MAX_CHARS) };
}

/**
 * `lastPrompt` for one harness: the tail of the transcript, grown until the prompt and the clock are both found, the
 * whole file was read, or the cap is reached (logged, with what is missing). A missing or unreadable transcript
 * answers nulls (logged at debug).
 */
export function readLastPrompt(path: string, dialect: PromptDialect): LastPromptRead {
    let bytes = LAST_PROMPT_FIRST_TAIL_BYTES;

    for (;;) {
        let edge: EdgeLines;

        try {
            edge = readLastLines(path, { maxBytes: bytes });
        } catch (error) {
            logger.debug({ error, path }, "[last-prompt] transcript tail read failed");
            return { prompt: null, lastActivityAt: null };
        }

        const read = lastPromptIn(edge.lines, dialect);
        const complete = read.prompt !== null && (read.lastActivityAt !== null || !dialect.timedRows);

        if (complete || edge.wholeFile) {
            return capped(path, read);
        }

        if (bytes >= LAST_PROMPT_MAX_TAIL_BYTES) {
            logger.debug(
                {
                    path,
                    cap: LAST_PROMPT_MAX_TAIL_BYTES,
                    missing: read.prompt === null ? "prompt" : "lastActivityAt",
                },
                "[last-prompt] tail cap reached; the older rows were not read"
            );
            return capped(path, read);
        }

        bytes = Math.min(LAST_PROMPT_MAX_TAIL_BYTES, bytes * 2);
    }
}
