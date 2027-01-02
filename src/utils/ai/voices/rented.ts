/** A message spoken by a copy on a rented GPU, or by the voice of this Mac that stands in for it. */
import { logger } from "@genesiscz/utils/logger";
import { withCues } from "../cues/perform";
import { type GpuModelId, isGpuModelId } from "../gpu/models";
import { wakeWords } from "../gpu/money";
import { type GpuDoor, GpuNotReady, gpuWaitsFor, openGpu } from "../gpu/open";
import { Zonos3SmallSpeech } from "../providers/zonos3-small/engine";
import { rentedDialect } from "../providers/zonos3-small/rented";
import { rentedCodes } from "./copy";
import { otherAccountWords } from "./gpu-rows";
import { type SayVoice, sayVoiceOf } from "./say-voice";
import { copySend } from "./sends";
import { getLearnedVoice } from "./store";

export type RentedSpeech =
    | { kind: "spoken"; audio: Buffer; contentType: string; note?: string }
    /** `standIn` null: the voice of macOS. */
    | { kind: "stand-in"; standIn: SayVoice | null; line: string; reason: string }
    | { kind: "refused"; line: string; reason: string };

function standInOf(id: string): SayVoice | null {
    const standIn = getLearnedVoice(id).rented?.standIn;
    return standIn ? sayVoiceOf(standIn) : null;
}

function otherAccount(id: string, model: GpuModelId): Error | null {
    const words = otherAccountWords(getLearnedVoice(id), model);
    return words ? new Error(words) : null;
}

/** A copy whose yes was taken back sends nothing. */
async function takenBack(id: string): Promise<Error | null> {
    const send = await copySend(id);

    if (send.kind === "allowed") {
        return null;
    }

    return new Error(
        send.kind === "gone"
            ? "What you said yes to for this copy is not on this Mac any more, so nothing is sent. Make the copy again"
            : `You have no yes for ${send.question.site} for this copy now, so nothing is sent. Speak it with --wake to be asked again`
    );
}

const nameOf = (standIn: SayVoice | null): string => standIn?.name ?? "macOS";

/** "[say] The rented GPU sleeps, so X speaks on this Mac. --wake starts it (about 65 s, about $0.19)" */
export function standInLine(error: unknown, standIn: SayVoice | null): string {
    const where = `so ${nameOf(standIn)} speaks on this Mac`;

    if (error instanceof GpuNotReady && error.code === "asleep") {
        const how = error.wake ? ` (${wakeWords(error.wake)})` : "";
        return `[say] The rented GPU sleeps, ${where}. --wake starts it${how}`;
    }

    const why = (error instanceof Error ? error.message : String(error)).replace(/[.\s]+$/, "");
    return `[say] ${why}, ${where}.`;
}

/** The line of a message that will not reach the GPU, for the command that speaks in the background. Nothing is asked. */
export async function rentedNotice(voice: SayVoice, { wake }: { wake: boolean }): Promise<string | null> {
    if (!isGpuModelId(voice.model)) {
        return null;
    }

    const other = otherAccount(voice.id, voice.model) ?? (await takenBack(voice.id));

    if (other) {
        return standInLine(other, standInOf(voice.id));
    }

    const waits = await gpuWaitsFor(voice.model);

    if (!waits) {
        return null;
    }

    if (wake && waits.code === "asleep") {
        const how = waits.wake ? ` (${wakeWords(waits.wake)})` : "";
        return `[say] Waking the rented GPU${how}, then it speaks.`;
    }

    return standInLine(waits, standInOf(voice.id));
}

export async function speakRented({
    voice,
    text,
    wake,
    mayStandIn,
    language,
    app,
    signal,
    progress,
    door,
    onRequest,
}: {
    voice: SayVoice;
    text: string;
    /** Only a flag of one message: no setting turns it on. */
    wake: boolean;
    /** False for a file: it never gets another voice. */
    mayStandIn: boolean;
    language?: string | null;
    app?: string;
    signal?: AbortSignal;
    progress?(share: number | null, words: string): void;
    door?: GpuDoor;
    onRequest?: NonNullable<Parameters<Zonos3SmallSpeech["synthesize"]>[1]>["onRequest"];
}): Promise<RentedSpeech> {
    try {
        const { model } = voice;

        if (!isGpuModelId(model)) {
            throw new Error(`${model} runs on no rented GPU`);
        }

        const other = otherAccount(voice.id, model) ?? (await takenBack(voice.id));

        if (other) {
            throw other;
        }

        const codes = rentedCodes(voice.id);
        const opened = await openGpu({ model, whenAsleep: wake ? "wake" : "refuse", app, signal, progress }, door);
        // A stop ends a sentence that is on its way too, not only a start.
        const site = signal
            ? {
                  fetch: (path: string, init: RequestInit = {}) =>
                      opened.fetch(path, {
                          ...init,
                          signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal,
                      }),
              }
            : opened;
        const engine = withCues(new Zonos3SmallSpeech(site, rentedDialect({ codes }), { modelId: model }));
        const spoken = language && language !== "auto" ? language : getLearnedVoice(voice.id).language;
        const result = await engine.synthesize(text, { language: spoken, onRequest });
        return { kind: "spoken", audio: result.audio, contentType: result.contentType, note: result.note };
    } catch (error) {
        signal?.throwIfAborted();
        const reason = error instanceof Error ? error.message : String(error);
        // A sleeping GPU is the usual case and not a fault.
        const isUsual = error instanceof GpuNotReady && error.code === "asleep";
        logger[isUsual ? "debug" : "warn"]({ error, voice: voice.id }, "[say] the rented voice did not speak");

        if (!mayStandIn) {
            const how = error instanceof GpuNotReady && error.code === "asleep" ? " Use --wake to start it." : "";
            return { kind: "refused", line: `[say] ${reason}${how}`, reason };
        }

        const standIn = standInOf(voice.id);
        return { kind: "stand-in", standIn, line: standInLine(error, standIn), reason };
    }
}
