import type { MarkKind, TrackLine } from "./track";

/** A recording is read in pieces: one joke is a minute long, and a model that reads four hours at once skims them. */

export const PIECE_SEC = 15 * 60;
/** A story that runs over the end of a piece stands whole in the next one. */
export const OVERLAP_SEC = 90;
/** A line for the model holds about one breath; every line of its own would cost a time for each three words. */
const LINE_SEC = 9;
const LINE_CHARS = 160;
const PAUSE_SEC = 2.5;

export interface Piece {
    index: number;
    fromSec: number;
    toSec: number;
    /** "3634| >> No můžeš jako psa tady můžeš pohladit. (scream)" */
    text: string;
}

const SIGNS: Record<MarkKind, string> = {
    laugh: "(laugh)",
    scream: "(scream)",
    cheer: "(applause)",
    music: "(music)",
    breath: "(sigh)",
};

/** Nothing that somebody says can look like a sign or a time of ours. */
const clean = (text: string) =>
    text
        .replace(/[|()<>]/gu, " ")
        .replace(/\s+/gu, " ")
        .trim();

function lineText({ text, startsTurn, marks, hidden }: TrackLine): string {
    return [
        startsTurn ? ">>" : "",
        clean(text),
        ...Array.from({ length: hidden }, () => "(swear word)"),
        ...marks.map(({ kind }) => SIGNS[kind]),
    ]
        .filter(Boolean)
        .join(" ");
}

/** The lines as a model reads them: the second, and what is said and heard from there on. */
export function textOfLines(lines: readonly TrackLine[]): string {
    const rows: Array<{ atSec: number; toSec: number; text: string }> = [];

    for (const line of lines) {
        const text = lineText(line);
        const last = rows.at(-1);

        if (!text) {
            continue;
        }

        const goesOn =
            last &&
            !line.startsTurn &&
            line.fromSec - last.toSec < PAUSE_SEC &&
            line.toSec - last.atSec <= LINE_SEC &&
            last.text.length + text.length < LINE_CHARS;

        if (goesOn) {
            last.text += ` ${text}`;
            last.toSec = line.toSec;
        } else {
            rows.push({ atSec: line.fromSec, toSec: line.toSec, text });
        }
    }

    return rows.map(({ atSec, text }) => `${Math.floor(atSec)}| ${text}`).join("\n");
}

export function piecesOf(lines: readonly TrackLine[], { fromSec, toSec }: { fromSec: number; toSec: number }): Piece[] {
    const pieces: Piece[] = [];

    for (let at = fromSec; at < toSec; at += PIECE_SEC) {
        const isLast = at + PIECE_SEC + OVERLAP_SEC >= toSec;
        const end = isLast ? toSec : at + PIECE_SEC + OVERLAP_SEC;
        const text = textOfLines(lines.filter((line) => line.fromSec >= at && line.fromSec < end));

        if (text) {
            pieces.push({ index: pieces.length, fromSec: at, toSec: end, text });
        }

        if (isLast) {
            break;
        }
    }

    return pieces;
}

/** Czech and Slovak take more tokens than English. A guess on the careful side, until a real run says the number. */
const CHARS_PER_TOKEN = 2.7;
const tokensIn = (text: string) => text.length / CHARS_PER_TOKEN;

/** An answer about one piece, measured on the shape of an answer with three moments. */
const ANSWER_TOKENS = 700;
const RANK_TOKENS_EACH = 30;
/** The text of a moment in the second round. */
const RANK_TEXT_TOKENS = 260;
const USUAL_MOMENTS = 2;

/** What reading a recording costs, before anybody is asked. */
export function readPlan(
    pieces: readonly Piece[],
    system: string
): { calls: number; inputTokens: number; outputTokens: number } {
    const rules = tokensIn(system);
    const texts = pieces.reduce((sum, piece) => sum + tokensIn(piece.text), 0);
    const found = pieces.length * USUAL_MOMENTS;
    return {
        calls: pieces.length + 1,
        inputTokens: Math.round(texts + pieces.length * rules + rules + found * RANK_TEXT_TOKENS),
        outputTokens: pieces.length * ANSWER_TOKENS + found * RANK_TOKENS_EACH,
    };
}
