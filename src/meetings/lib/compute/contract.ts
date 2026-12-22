import { createHash, randomUUID } from "node:crypto";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import { capturedTurns, type TurnResult } from "../engine/diarization/turns";
import type { VerifiedPcm } from "../engine/signal/VerifiedPcm";

export const limits = {
    audio: 1920000,
    text: 8192,
    excerptBytes: 2400,
    header: 2048,
    output: 65536,
    lifetime: 30000,
    retention: 300000,
    retrieval: 60000,
    voices: 64,
    people: 128,
    citedLines: 64,
    points: 64,
    pointChars: 400,
    pointLines: 12,
    answerTokens: 16_384,
} as const;
export const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const count = z.number().int().nonnegative();
export const intent = z.string().uuid();
const profileId = z.string().regex(/^[a-z0-9-]{1,48}$/);
const spec = z.discriminatedUnion("kind", [
    z.strictObject({
        kind: z.literal("turns"),
        format: z.literal("f32le"),
        hz: z.literal(16000),
        frames: count.min(1).max(limits.audio / 4),
    }),
    z.strictObject({ kind: z.literal("select"), format: z.literal("json"), choices: count.min(1).max(12) }),
    z.strictObject({
        kind: z.literal("name-voices"),
        format: z.literal("json"),
        voices: count.min(1).max(limits.voices),
        people: count.min(1).max(limits.people),
    }),
    z.strictObject({
        kind: z.literal("summarize"),
        format: z.literal("json"),
        lines: count.min(1),
        owners: count.max(limits.people),
    }),
]);
export type Kind = z.infer<typeof spec>["kind"];
/** What each kind may send and how long it may run. A meeting's whole transcript needs more of both than an excerpt. */
export const kindLimits = {
    turns: { bytes: limits.audio, lifetime: limits.lifetime },
    select: { bytes: limits.text, lifetime: limits.lifetime },
    "name-voices": { bytes: 524_288, lifetime: 180_000 },
    summarize: { bytes: 524_288, lifetime: 180_000 },
} as const satisfies Record<Kind, { bytes: number; lifetime: number }>;
export const submissionSchema = z
    .strictObject({
        v: z.literal(1),
        intent,
        createdMs: count,
        profile: profileId,
        spec,
        bytes: count.min(1).max(limits.audio),
        sha256: hash,
    })
    .refine((s) =>
        s.spec.kind === "turns" ? s.bytes === s.spec.frames * 4 : s.bytes <= kindLimits[s.spec.kind].bytes
    );
export const choices = z.strictObject({
    candidates: z.array(z.strictObject({ key: count, excerpt: z.string().min(1).max(480) })).max(12),
});
/** A name as the lists compare it: one name in two Unicode spellings is one name. */
export function spelled(name: string): string {
    return name.trim().normalize("NFC");
}

/** Only text and two closed lists: anonymous voice ids and the names an answer may use. */
export const voiceNamesRequest = z
    .strictObject({
        system: z.string().min(1),
        prompt: z.string().min(1),
        voices: z.array(z.string().regex(/^[\w.:#/-]{1,64}$/)).max(limits.voices),
        people: z.array(z.string().trim().min(1).max(200)).max(limits.people),
        maxOutputTokens: count.min(1).max(limits.answerTokens),
    })
    .refine(
        ({ voices, people }) =>
            new Set(voices).size === voices.length && new Set(people.map(spelled)).size === people.length,
        { message: "A voice id and a name each stand in their list once" }
    )
    // A voice id that is a person's name would tell the host who the client thinks it is.
    .refine(({ voices, people }) => !voices.some((voice) => people.includes(voice)), {
        message: "A voice id must be anonymous",
    });
export type VoiceNamesRequest = z.infer<typeof voiceNamesRequest>;
/** `voice` and `person` are positions in the request's lists, so an answer cannot carry a name the client did not send. */
const voiceName = z.strictObject({
    voice: count,
    person: count.optional(),
    confidence: z.number().min(0).max(1),
    lines: z.array(count).max(limits.citedLines),
});
export type WireVoiceName = z.infer<typeof voiceName>;
/** The transcript as numbered lines, 1 to `lines`, and the closed list of names an ask may give as its owner. */
export const summaryRequest = z
    .strictObject({
        system: z.string().min(1),
        prompt: z.string().min(1),
        lines: count.min(1),
        owners: z.array(z.string().trim().min(1).max(200)).max(limits.people),
        maxOutputTokens: count.min(1).max(limits.answerTokens),
    })
    .refine(({ owners }) => new Set(owners).size === owners.length, { message: "A name stands in the list once" });
export type SummaryRequest = z.infer<typeof summaryRequest>;
export const SUMMARY_SECTIONS = ["decision", "ask", "question"] as const;
/** `owner` is a position in the request's list and `lines` are line numbers of its prompt. Only an ask has an owner. */
const summaryPoint = z.strictObject({
    section: z.enum(SUMMARY_SECTIONS),
    text: z.string().min(1).max(limits.pointChars),
    owner: count.optional(),
    lines: z.array(count.min(1)).min(1).max(limits.pointLines),
});
export type WireSummaryPoint = z.infer<typeof summaryPoint>;
export const resultSchema = z.strictObject({
    v: z.literal(1),
    intent,
    requestHash: hash,
    profile: profileId,
    implementationHash: hash,
    modelHashes: z.array(hash).min(1).max(8),
    output: z.discriminatedUnion("kind", [
        z.strictObject({
            kind: z.literal("turns"),
            turns: z
                .array(z.strictObject({ first: count, end: count, group: count.max(511) }))
                .min(1)
                .max(512),
            overlap: z.enum(["unknown", "observed"]),
        }),
        z.strictObject({ kind: z.literal("silence") }),
        z.strictObject({ kind: z.literal("select"), keys: z.array(count).max(12) }),
        z.strictObject({
            kind: z.literal("name-voices"),
            names: z.array(voiceName).max(limits.voices),
            /** Entries of the raw answer that named a voice or a person outside the lists, or a voice twice. */
            dropped: count,
        }),
        z.strictObject({
            kind: z.literal("summarize"),
            points: z.array(summaryPoint).max(limits.points),
            /** Points of the raw answer that had no text, cited no line or a line that does not exist, or were too many. */
            dropped: count,
        }),
    ]),
});
export const fault = z.enum([
    "invalid",
    "unauthenticated",
    "missing",
    "conflict",
    "limit",
    "unavailable",
    "timeout",
    "cancelled",
    "failed",
    "unknown",
    "expired",
]);
export const errorSchema = z.strictObject({ v: z.literal(1), fault });
export const stateSchema = z.discriminatedUnion("state", [
    z.strictObject({ state: z.enum(["awaiting", "queued", "running"]) }),
    z.strictObject({ state: z.literal("done"), resultHash: hash }),
    z.strictObject({ state: z.literal("stopped"), fault }),
]);
export const statusSchema = z
    .strictObject({
        v: z.literal(1),
        intent,
        seq: count,
        requestHash: hash,
        expiresMs: count,
        status: stateSchema,
    })
    .refine(({ seq, status }) => {
        if (status.state === "stopped") {
            return seq >= 1 && seq <= 3;
        }
        // Only the three accepted transitions advance an active job's version.
        return seq === { awaiting: 0, queued: 1, running: 2, done: 3 }[status.state];
    });
export type Status = z.infer<typeof statusSchema>;
export type Submission = z.infer<typeof submissionSchema>;
export type Result = z.infer<typeof resultSchema>;
export type Fault = z.infer<typeof fault>;
export type Failure = z.infer<typeof errorSchema>;
export interface Profile {
    id: string;
    kind: Kind;
    implementationHash: string;
    modelHashes: readonly string[];
}
export interface Job {
    submission: Submission;
    body: Uint8Array;
}
export interface Scope {
    signal: AbortSignal;
    deadlineMs: number;
    onProgress: (seq: number) => void;
}
export interface Compute {
    run(job: Job, scope: Scope): Promise<Result | Failure>;
}
export function fail(reason: Fault): Failure {
    return { v: 1, fault: reason };
}
export function digest(data: Uint8Array) {
    return createHash("sha256").update(data).digest("hex");
}
export function encode(value: unknown) {
    return new TextEncoder().encode(SafeJSON.stringify(value));
}
export function parse(bytes: Uint8Array): unknown {
    return SafeJSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes), { strict: true });
}

export function audioJob(pcm: VerifiedPcm, profile: string): Job {
    const { sampleRate, fromSample, toSample } = pcm.address;
    if (
        sampleRate !== 16000 ||
        toSample - fromSample > limits.audio / 4 ||
        new Uint8Array(new Uint16Array([1]).buffer)[0] !== 1
    ) {
        throw new Error("Unsupported sample format or length");
    }
    const body = new Uint8Array(pcm.copySamples().buffer);
    return {
        submission: submissionSchema.parse({
            v: 1,
            intent: randomUUID(),
            createdMs: Date.now(),
            profile,
            spec: { kind: "turns", format: "f32le", hz: 16000, frames: body.length / 4 },
            bytes: body.length,
            sha256: digest(body),
        }),
        body,
    };
}

function readRequest<T>(schema: z.ZodType<T>, body: Uint8Array): T | undefined {
    try {
        return schema.safeParse(parse(body)).data;
    } catch {
        return undefined;
    }
}

export function validateJob({ submission, body }: { submission: unknown; body: Uint8Array }) {
    const data = submissionSchema.safeParse(submission);
    if (
        !data.success ||
        !(body instanceof Uint8Array) ||
        body.byteLength !== data.data.bytes ||
        digest(body) !== data.data.sha256
    ) {
        return false;
    }
    const spec = data.data.spec;
    if (spec.kind === "turns") {
        return new Float32Array(Uint8Array.from(body).buffer).every(Number.isFinite);
    }
    if (spec.kind === "name-voices") {
        const request = readRequest(voiceNamesRequest, body);
        return request?.voices.length === spec.voices && request.people.length === spec.people;
    }
    if (spec.kind === "summarize") {
        const request = readRequest(summaryRequest, body);
        return request?.lines === spec.lines && request.owners.length === spec.owners;
    }
    try {
        const result = choices.parse(parse(body));
        return (
            result.candidates.length === spec.choices &&
            result.candidates.reduce((sum, item) => sum + Buffer.byteLength(item.excerpt), 0) <= limits.excerptBytes &&
            result.candidates.every((c, i) => c.key === i && Buffer.byteLength(c.excerpt) <= 480)
        );
    } catch {
        return false;
    }
}

export function validateResult({
    raw,
    submission,
    profile,
}: {
    raw: unknown;
    submission: Submission;
    profile: Profile;
}): Result | undefined {
    const parsed = resultSchema.safeParse(raw);
    if (!parsed.success) {
        return;
    }
    const r = parsed.data;
    if (
        r.intent !== submission.intent ||
        r.requestHash !== sha256Json(submissionSchema.parse(submission)) ||
        r.profile !== submission.profile ||
        r.profile !== profile.id ||
        submission.spec.kind !== profile.kind ||
        r.implementationHash !== profile.implementationHash ||
        !Bun.deepEquals(r.modelHashes, profile.modelHashes) ||
        encode(r).length > limits.output
    ) {
        return;
    }
    const { output } = r;
    const { spec } = submission;
    if (spec.kind === "select") {
        return output.kind === "select" &&
            new Set(output.keys).size === output.keys.length &&
            output.keys.every((k) => k < spec.choices)
            ? r
            : undefined;
    }
    if (spec.kind === "name-voices") {
        return output.kind === "name-voices" &&
            new Set(output.names.map((name) => name.voice)).size === output.names.length &&
            output.names.every(
                ({ voice, person }) => voice < spec.voices && (person === undefined || person < spec.people)
            )
            ? r
            : undefined;
    }
    if (spec.kind === "summarize") {
        return output.kind === "summarize" &&
            output.points.every(
                ({ section, owner, lines }) =>
                    lines.every((line) => line <= spec.lines) &&
                    (owner === undefined || (section === "ask" && owner < spec.owners))
            )
            ? r
            : undefined;
    }
    if (output.kind === "silence") {
        return r;
    }
    return output.kind === "turns" && output.turns.every((t) => t.first < t.end && t.end <= spec.frames)
        ? r
        : undefined;
}

/** Only after validating the result and rechecking the local source revision. */
export function decodedOutput(pcm: VerifiedPcm, result: Result): TurnResult {
    const { output } = result;
    if (output.kind === "silence") {
        return { kind: "empty", reason: "silence", pcmDigest: pcm.address.pcmDigest, turns: [] };
    }
    if (output.kind !== "turns") {
        return { kind: "unavailable", reason: "wrong result kind" };
    }
    return capturedTurns({
        pcm,
        lines: output.turns.map((t) => ({
            group: String(t.group),
            fromSample: pcm.address.fromSample + t.first,
            toSample: pcm.address.fromSample + t.end,
        })),
    });
}
