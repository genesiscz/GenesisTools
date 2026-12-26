import { existsSync } from "node:fs";
import { AudioUnreadableError } from "@genesiscz/utils/audio/converter";
import { formatClock } from "@genesiscz/utils/transcribe/clock";
import type { EvidenceSegment } from "@genesiscz/utils/transcribe/evidence";
import { z } from "zod";
import { pieceSpan, type SoundTrack } from "../sound";

/**
 * The files of our own recording that the decoder refuses. One of them must not cost the words of all the others, so its
 * time is read as silence, and the transcript and the job say which time that is.
 */
export class UnreadFiles {
    private readonly errors = new Map<string, AudioUnreadableError>();
    private readonly cuts = new Map<string, number>();

    /** False: the file itself may be good (a stopped decoder, no decoder), so nobody may take it for silence. */
    add(path: string, error: unknown): boolean {
        if (!(error instanceof AudioUnreadableError)) {
            return false;
        }

        this.errors.set(path, error);
        return true;
    }

    /** A file that gives its first seconds only. */
    addCut(path: string, heardSec: number): void {
        this.cuts.set(path, heardSec);
    }

    has(path: string): boolean {
        return this.errors.has(path);
    }

    /** From which second of the file there is no sound; undefined for a whole file. A file that is gone has none. */
    lostFrom(path: string): number | undefined {
        return this.has(path) || !existsSync(path) ? 0 : this.cuts.get(path);
    }

    /** What the decoder said about the first one. */
    get problem(): string | undefined {
        return [...this.errors.values()][0]?.message.trim().split("\n").at(-1);
    }
}

export const unreadPartSchema = z.object({
    side: z.enum(["mic", "system"]),
    /** On the transcript clock. */
    fromSec: z.number(),
    toSec: z.number(),
});
export type UnreadPart = z.infer<typeof unreadPartSchema>;

const SIDE_OF: Partial<Record<SoundTrack["kind"], EvidenceSegment["channel"]>> = { "mic-raw": "mic", system: "system" };
/** Two files of one track that follow each other have a gap of some milliseconds. */
const JOIN_SEC = 1;

/** When our tracks have no sound although they were recorded: a file is refused, cut or gone. In time order per side. */
export function unreadParts(tracks: readonly SoundTrack[], unread: UnreadFiles): UnreadPart[] {
    return tracks.flatMap(({ kind, pieces }) => {
        const side = SIDE_OF[kind];
        const parts: UnreadPart[] = [];

        for (const piece of side ? pieces.toSorted((a, b) => pieceSpan(a).fromSec - pieceSpan(b).fromSec) : []) {
            const lostFrom = unread.lostFrom(piece.path);

            if (lostFrom === undefined) {
                continue;
            }

            const span = pieceSpan(piece);
            const { toSec } = span;
            const fromSec = Math.max(0, span.fromSec, piece.zeroSec + lostFrom);
            const last = parts.at(-1);

            if (toSec <= fromSec) {
                continue;
            }

            if (last && fromSec - last.toSec <= JOIN_SEC) {
                last.toSec = Math.max(last.toSec, toSec);
            } else {
                parts.push({ side: side!, fromSec, toSec });
            }
        }

        return parts;
    });
}

/** Which sound a transcript lacks, for its reader. */
export function unreadSentence(parts: readonly UnreadPart[]): string {
    const times = (side: UnreadPart["side"]) =>
        parts
            .filter((part) => part.side === side)
            .map(({ fromSec, toSec }) => `${formatClock(fromSec)} to ${formatClock(toSec)}`)
            .join(", ");
    const sides = [
        { name: "the microphone", at: times("mic") },
        { name: "the call", at: times("system") },
    ].filter(({ at }) => at);
    return `The sound of ${sides.map(({ name, at }) => `${name} from ${at}`).join(" and of ")} could not be read, so the words said there are missing.`;
}
