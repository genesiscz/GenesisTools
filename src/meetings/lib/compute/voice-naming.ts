import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import {
    type Job,
    limits,
    type Profile,
    type Result,
    type VoiceNamesRequest,
    voiceNamesRequest,
    type WireVoiceName,
} from "./contract";
import type { WorkerBinding } from "./local";
import { type ModelWorkerOptions, TRANSCRIPT_IS_DATA, textJob, textWorker } from "./model-ask";

/** What the model is asked to return. Plain numbers and strings: the check below is the one that counts. */
export const rawVoiceNames = z.object({
    voices: z.array(
        z.object({
            voice: z.string(),
            person: z.string().nullable(),
            confidence: z.number(),
            lines: z.array(z.number()),
        })
    ),
});

const RULES = [
    TRANSCRIPT_IS_DATA,
    "Answer once for each voice id. Use only ids and names from the two lists below, spelled as they are there.",
    "person is null when the text does not show who the voice is. A wrong name is worse than null.",
    "confidence is 0 to 1. lines are the numbers of the transcript lines that show it.",
].join("\n");

/** The whole system text of a call: the task's own, then the rules and the closed lists, the same wherever it runs. */
export function voiceNamesSystem({
    system,
    voices,
    people,
}: Pick<VoiceNamesRequest, "system" | "voices" | "people">): string {
    return `${system}\n\n${RULES}\nVoice ids: ${SafeJSON.stringify(voices, { strict: true })}\nNames: ${SafeJSON.stringify(people, { strict: true })}`;
}

const spelled = (text: string) => text.trim().normalize("NFC");

/** Keeps the entries that name a voice and a person of the lists, as positions in them, and counts the others. */
function checkedNames(raw: z.infer<typeof rawVoiceNames>, request: VoiceNamesRequest) {
    const voices = new Map(request.voices.map((voice, index) => [voice, index]));
    const people = new Map(request.people.map((person, index) => [spelled(person), index]));
    const names = new Map<number, WireVoiceName>();
    let dropped = 0;

    for (const entry of raw.voices) {
        const voice = voices.get(entry.voice.trim());
        const person = entry.person === null ? undefined : people.get(spelled(entry.person));
        const strange = entry.person !== null && person === undefined;

        if (voice === undefined || strange || names.has(voice) || !(entry.confidence >= 0 && entry.confidence <= 1)) {
            dropped++;
            continue;
        }

        names.set(voice, {
            voice,
            ...(person === undefined ? {} : { person }),
            confidence: entry.confidence,
            lines: [...new Set(entry.lines)]
                .filter((line) => Number.isSafeInteger(line) && line >= 0)
                .slice(0, limits.citedLines),
        });
    }

    return { names: [...names.values()], dropped };
}

/** The one worker that names voices, here or behind a host. */
export function nameVoicesWorker(options: ModelWorkerOptions): WorkerBinding {
    return textWorker(options, {
        kind: "name-voices",
        request: voiceNamesRequest,
        raw: rawVoiceNames,
        system: voiceNamesSystem,
        checked: (raw, request) => ({ kind: "name-voices", ...checkedNames(raw, request) }),
    });
}

/** `route` is what the host decided to ask: a hash of it stands where the native kinds put their model files. */
export function nameVoicesProfile(route: unknown): Profile {
    return {
        id: "name-voices-v1",
        kind: "name-voices",
        implementationHash: sha256Json([RULES, z.toJSONSchema(rawVoiceNames)]),
        modelHashes: [sha256Json(route)],
    };
}

export function nameVoicesJob(request: VoiceNamesRequest, profile: string): Job {
    return textJob({
        request: voiceNamesRequest.parse(request),
        spec: {
            kind: "name-voices",
            format: "json",
            voices: request.voices.length,
            people: request.people.length,
        },
        profile,
    });
}

export interface VoiceNameEntry {
    voice: string;
    person?: string;
    confidence: number;
    lines: number[];
}

/** The client's side: the positions of a verified result as the ids and names the client sent. */
export function namedVoices(
    output: Extract<Result["output"], { kind: "name-voices" }>,
    lists: Pick<VoiceNamesRequest, "voices" | "people">
): { names: VoiceNameEntry[]; dropped: number } {
    return {
        names: output.names.map(({ voice, person, confidence, lines }) => ({
            voice: lists.voices[voice]!,
            ...(person === undefined ? {} : { person: lists.people[person]! }),
            confidence,
            lines,
        })),
        dropped: output.dropped,
    };
}
