/** The files `room-pairs.ts measure` leaves in the cache, read back only when they belong to the prepared lines. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Prepared } from "./diar/own";

export const MIN_SPEECH_SEC = 1;
export const DIARIZER_PARTS = ["global"] as const;
export type DiarizerPart = (typeof DIARIZER_PARTS)[number];

/** What `prepare` writes for one meeting: its lines and the cutoff that chose them. */
export interface PreparedRoom extends Prepared {
    readonly roomMinShare: number;
}

type Matrix = Array<Array<number | null>>;

export interface DiarizerRun {
    readonly piece: number;
    readonly kind: string;
    readonly turns: number;
    readonly groups: number;
    readonly reason?: string;
}

interface EmbedFile {
    readonly preparation?: string;
    readonly elapsedMs: number;
    readonly decodeMs: number;
    readonly missing: Record<string, number>;
    readonly cosines: Record<string, Matrix>;
}

interface DiarizerFile {
    readonly preparation?: string;
    readonly groups: Array<string | null>;
    readonly speechSec: number[];
    readonly runs: readonly DiarizerRun[];
    readonly elapsedMs: number;
    readonly unread?: number[];
}

export interface Loaded {
    readonly prepared: PreparedRoom;
    readonly embed: EmbedFile;
    readonly diarized: Record<DiarizerPart, DiarizerFile>;
    readonly usable: number[];
    readonly short: Set<number>;
    readonly avg3: Matrix;
}

/** The identity of a preparation as it stands in its file. A measurement names its lines by position, so it carries this. */
export function preparationDigest(prepared: PreparedRoom): string {
    // The rule that gives a line its group is part of it: a measurement of the whole-span rule is measured again.
    return sha256Json({ ...prepared, groupRule: "said" });
}

function readJson<T>(file: string): T {
    return SafeJSON.parse(readFileSync(file, "utf8"), { strict: true }) as T;
}

/** One meeting ready to score, or why it cannot be scored. The other meetings of the report go on without it. */
export function loadMeasured(dir: string, id: string): { meeting: Loaded } | { reason: string } {
    const file = (part: string) => join(dir, `${id}.${part}.json`);
    const absent = ["prepared", "embed", ...DIARIZER_PARTS].filter((part) => !existsSync(file(part)));
    if (absent.length) {
        return { reason: `not measured: ${absent.join(", ")}` };
    }

    const prepared = readJson<PreparedRoom>(file("prepared"));
    const embed = readJson<EmbedFile>(file("embed"));
    const diarized: Record<DiarizerPart, DiarizerFile> = { global: readJson<DiarizerFile>(file("global")) };
    const digest = preparationDigest(prepared);
    const stale = [["embed", embed] as const, ...Object.entries(diarized)].filter(
        ([, one]) => one.preparation !== digest
    );
    if (stale.length) {
        return { reason: `measured on another preparation, measure again: ${stale.map(([part]) => part).join(", ")}` };
    }

    // A route that refused a piece says nothing about its lines, and without its speech no line is known to be short.
    const refused = Object.entries(diarized).flatMap(([part, one]) =>
        one.runs.flatMap((run) =>
            run.kind === "ok" ? [] : [`${part} piece ${run.piece} ${run.kind}${run.reason ? ` (${run.reason})` : ""}`]
        )
    );
    if (refused.length) {
        return { reason: refused.join("; ") };
    }

    const { early, middle, late } = embed.cosines;
    const avg3 = early!.map((row, i) =>
        row.map((value, j) => {
            const three = [value, middle![i]![j]!, late![i]![j]!];
            return three.every((v) => v !== null) ? three.reduce((a, b) => a + b, 0) / 3 : null;
        })
    );
    // A line every embedding method could read; the others are reported and left out of every method alike.
    const usable = prepared.lines
        .map((_, i) => i)
        .filter((i) => ["early", "middle", "late", "weMiddle"].every((key) => embed.cosines[key]![i]![i] !== null));
    const speech = diarized.global.speechSec;
    const short = new Set(usable.filter((i) => speech[i]! < MIN_SPEECH_SEC));
    return { meeting: { prepared, embed, diarized, usable, short, avg3 } };
}
