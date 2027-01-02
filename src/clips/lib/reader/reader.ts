import { createHash } from "node:crypto";
import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { readJsonFile, writeJsonFile } from "../json-file";
import { clipsDir } from "../paths";
import { BadAnswerError, type FirstRequest, type TitleDoor } from "../titles";
import { type Piece, piecesOf, readPlan } from "./pieces";
import {
    checkPiece,
    inRankedOrder,
    pieceAnswerSchema,
    type ReadMoment,
    rankAnswerSchema,
    readMomentSchema,
} from "./reader-check";
import { RANK_SYSTEM, rankPrompt, readPrompt, readSystem } from "./reader-prompt";
import type { TrackLine } from "./track";

const { log } = logger.scoped("clips-reader");

/** A new set of rules reads a recording again; the moments of the old one stay until then. */
export const READER_VERSION = 1;

const thrownSchema = z.object({ fromSec: z.number(), quote: z.string(), why: z.string() });
const pieceStateSchema = z.object({
    fromSec: z.number(),
    toSec: z.number(),
    /** Names the text that was read, so a piece is asked once. */
    mark: z.string(),
    moments: z.array(readMomentSchema),
    thrown: z.array(thrownSchema),
});
const readingSchema = z.object({
    version: z.literal(1),
    rules: z.number().int(),
    provider: z.string(),
    model: z.string(),
    effort: z.string(),
    updatedAt: z.string(),
    calls: z.number().int(),
    durationMs: z.number().int(),
    /** Null when the provider names no price. */
    costUsd: z.number().nullable(),
    pieces: z.array(pieceStateSchema),
    /** The best of all pieces, compared with each other. Null while pieces are open. */
    moments: z.array(readMomentSchema).nullable(),
});
export type Reading = z.infer<typeof readingSchema>;

const readingPath = (vodId: string) => join(clipsDir("vods", vodId), "reading.json");
export const savedReading = (vodId: string): Reading | undefined => readJsonFile(readingPath(vodId), readingSchema);

/** How much of the shorter one of two moments lies in the other. */
function sharedPart(a: ReadMoment, b: ReadMoment): number {
    const overlap = Math.min(a.toSec, b.toSec) - Math.max(a.fromSec, b.fromSec);
    return Math.max(0, overlap) / Math.max(1, Math.min(a.toSec - a.fromSec, b.toSec - b.fromSec));
}

/** The overlap of two pieces is read twice, so one moment can come twice; the better one stays. */
export function withoutTwins(moments: readonly ReadMoment[]): ReadMoment[] {
    const kept: ReadMoment[] = [];

    for (const moment of [...moments].sort((a, b) => b.score - a.score)) {
        if (kept.every((other) => sharedPart(moment, other) < 0.5)) {
            kept.push(moment);
        }
    }

    return kept.sort((a, b) => a.fromSec - b.fromSec);
}

export interface ReadInput {
    vodId: string;
    streamer: string | null;
    language: string | null;
    lines: readonly TrackLine[];
    fromSec: number;
    toSec: number;
    isForbidden(text: string): boolean;
    /** Opened only when a piece is asked, so a saved reading needs no account. */
    door(first: FirstRequest): Promise<TitleDoor>;
    onPiece?(done: number, all: number): void;
    signal?: AbortSignal;
}

/** Opens the door once, for the first request that is asked. */
type Open = (first: { system: string; prompt: string }) => Promise<TitleDoor>;

const markOf = (system: string, prompt: string) =>
    createHash("sha256").update(system).update("\0").update(prompt).digest("hex").slice(0, 16);

/** Asks once, and once more when the answer has another shape. Null: neither had it. */
async function ask<S extends z.ZodType>(
    door: TitleDoor,
    { system, prompt, schema, signal }: { system: string; prompt: string; schema: S; signal?: AbortSignal }
): Promise<{ answer: z.infer<S> | null; costs: Array<number | null> }> {
    const costs: Array<number | null> = [];

    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const { object, costUsd } = await door.ask({ system, prompt, schema, signal });
            costs.push(costUsd);
            const parsed = schema.safeParse(object);

            if (parsed.success) {
                return { answer: parsed.data, costs };
            }
        } catch (error) {
            if (!(error instanceof BadAnswerError)) {
                throw error;
            }

            costs.push(error.costUsd);
        }
    }

    return { answer: null, costs };
}

/** The best so many are compared; what was weak alone does not win a comparison. */
const MOST_COMPARED = 40;

/**
 * Reads the words of a recording piece by piece and compares the best of all pieces. Each finished piece is saved, so a
 * stop loses nothing and nobody pays twice.
 */
export async function readRecordingWords(input: ReadInput): Promise<Reading> {
    const opened: TitleDoor[] = [];
    const open: Open = async ({ system, prompt }) => {
        const sources = [{ count: 1, one: "stream transcript", many: "stream transcripts" }];
        opened[0] ??= await input.door({ system, prompt, sources });
        return opened[0];
    };

    try {
        return await readWith(input, open);
    } finally {
        await opened[0]?.close?.();
    }
}

async function readWith(input: ReadInput, open: Open): Promise<Reading> {
    const { vodId, lines, signal } = input;
    const system = readSystem(input.language);
    const pieces = piecesOf(lines, input);
    const kept = savedReading(vodId);
    // What another set of rules found is not taken again. What it cost stays counted.
    const saved = kept && kept.rules !== READER_VERSION ? { ...kept, pieces: [], moments: null } : kept;
    const known = new Map((saved?.pieces ?? []).map((piece) => [piece.mark, piece]));
    let state: Reading = {
        version: 1,
        rules: READER_VERSION,
        provider: saved?.provider ?? "",
        model: saved?.model ?? "",
        effort: saved?.effort ?? "",
        updatedAt: new Date().toISOString(),
        calls: saved?.calls ?? 0,
        durationMs: saved?.durationMs ?? 0,
        costUsd: saved ? saved.costUsd : 0,
        pieces: [],
        moments: null,
    };
    const count = (started: number, costs: ReadonlyArray<number | null>, { provider, model, effort }: TitleDoor) => {
        state = {
            ...state,
            ...{ provider, model, effort },
            calls: state.calls + costs.length,
            durationMs: state.durationMs + Math.round(performance.now() - started),
            costUsd: costs.reduce<number | null>(
                (sum, cost) => (sum === null || cost === null ? null : sum + cost),
                state.costUsd
            ),
        };
    };
    const keep = () => {
        state = writeJsonFile(readingPath(vodId), readingSchema, { ...state, updatedAt: new Date().toISOString() });
    };
    let isNew = false;

    for (const [index, piece] of pieces.entries()) {
        signal?.throwIfAborted();
        const prompt = readPrompt(input.streamer, piece);
        const mark = markOf(system, prompt);
        const before = known.get(mark);

        if (before) {
            state = { ...state, pieces: [...state.pieces, before] };
        } else {
            const started = performance.now();
            const asked = await open({ system, prompt });
            const { answer, costs } = await ask(asked, { system, prompt, schema: pieceAnswerSchema, signal });
            count(started, costs, asked);
            const checked = answer
                ? checkPiece(answer, { lines, piece, isForbidden: input.isForbidden })
                : unread(piece);
            log.info(
                { vodId, piece: index, found: checked.moments.length, thrown: checked.thrown },
                "a piece was read"
            );
            state = {
                ...state,
                pieces: [...state.pieces, { fromSec: piece.fromSec, toSec: piece.toSec, mark, ...checked }],
            };
            isNew = true;
            // The pieces of an older reading that come later stay in the file until they are reached.
            const later = (saved?.pieces ?? []).filter((old) => !state.pieces.some((own) => own.mark === old.mark));
            writeJsonFile(readingPath(vodId), readingSchema, { ...state, pieces: [...state.pieces, ...later] });
        }

        input.onPiece?.(index + 1, pieces.length);
    }

    if (!isNew && saved?.moments && saved.pieces.length === state.pieces.length) {
        return saved;
    }

    const found = withoutTwins(state.pieces.flatMap((piece) => piece.moments));
    const best = [...found].sort((a, b) => b.score - a.score).slice(0, MOST_COMPARED);

    if (best.length > 1) {
        const started = performance.now();
        const prompt = rankPrompt(best, lines);
        const asked = await open({ system: RANK_SYSTEM, prompt });
        const { answer, costs } = await ask(asked, { system: RANK_SYSTEM, prompt, schema: rankAnswerSchema, signal });
        count(started, costs, asked);
        state = { ...state, moments: inRankedOrder(best, answer ?? { order: [] }) };
    } else {
        state = { ...state, moments: inRankedOrder(best, { order: [] }) };
    }

    keep();
    return state;
}

/** A piece whose answer never had the asked shape counts as thrown away, and is not asked for ever. */
const unread = (piece: Piece) => ({
    moments: [],
    thrown: [{ fromSec: piece.fromSec, quote: "", why: "the answer did not have the asked shape" }],
});

/** What a reading costs, for the question before it. */
export function planOf({
    lines,
    language,
    fromSec,
    toSec,
}: Pick<ReadInput, "lines" | "language" | "fromSec" | "toSec">) {
    return readPlan(piecesOf(lines, { fromSec, toSec }), readSystem(language));
}
