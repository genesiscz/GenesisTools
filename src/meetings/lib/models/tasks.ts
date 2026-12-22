import type { z } from "zod";
import {
    kindLimits,
    type SummaryRequest,
    summaryRequest,
    type VoiceNamesRequest,
    voiceNamesRequest,
    type WireSummaryPoint,
} from "../compute/contract";
import { summarizeJob, summarizeProfile, summarizeWorker, summarySystem } from "../compute/summarizing";
import {
    namedVoices,
    nameVoicesJob,
    nameVoicesProfile,
    nameVoicesWorker,
    type VoiceNameEntry,
    voiceNamesSystem,
} from "../compute/voice-naming";
import type { ModelTask } from "./types";

/**
 * The questions meetings may ask a model. Each one is a `ModelTask`: the door (`door.ts`) runs its plan and knows no
 * question by name, so a new question is a kind of the compute contract, a worker and one function here.
 */

function problemOf(schema: z.ZodType, request: unknown): string | undefined {
    const issue = schema.safeParse(request).error?.issues[0];
    return issue && `The task is not valid (${issue.path.join(".")}): ${issue.message}`;
}

/** What a `name-voices` answer holds once it is checked. A voice without `person` is one the model could not name. */
export interface NamedVoices {
    names: VoiceNameEntry[];
    /** Entries the check took out: a voice or a name outside the lists, a voice twice, a confidence outside 0 to 1. */
    dropped: number;
}

/** The task the words witness asks: who is each of these voices, from these people. */
export function nameVoicesTask(
    input: Pick<VoiceNamesRequest, "system" | "prompt" | "voices" | "people"> & { maxOutputTokens?: number }
): ModelTask<NamedVoices> {
    const { voices, people, maxOutputTokens = 4096, ...text } = input;
    return {
        ...text,
        maxOutputTokens,
        plan: (asked) => {
            const request: VoiceNamesRequest = { ...asked, voices: [...voices], people: [...people] };
            const facts = { task: "name-voices", voices: voices.length, people: people.length } as const;
            return {
                facts,
                system: voiceNamesSystem(request),
                maxBytes: kindLimits["name-voices"].bytes,
                lifetimeMs: kindLimits["name-voices"].lifetime,
                problem:
                    voices.length === 0 || people.length === 0
                        ? "The task names no voice or no person, so there is nothing to ask."
                        : problemOf(voiceNamesRequest, request),
                job: (profile) => nameVoicesJob(request, profile),
                profile: nameVoicesProfile,
                worker: nameVoicesWorker,
                read: (output) => {
                    if (output.kind !== "name-voices") {
                        return undefined;
                    }

                    const value = namedVoices(output, request);
                    const named = value.names.filter((name) => name.person !== undefined).length;
                    return { value, log: { ...facts, outcome: { state: "ok", named, dropped: value.dropped } } };
                },
            };
        },
    };
}

/** A checked point: `lines` are line numbers of the prompt, and `owner` is a name of the list the client sent. */
export interface SummaryDraftPoint extends Omit<WireSummaryPoint, "owner"> {
    owner?: string;
}

export interface SummaryDraft {
    points: SummaryDraftPoint[];
    dropped: number;
}

/** The task of a meeting's summary: its decisions, asks and open questions, each with the lines that show it. */
export function summarizeTask(
    input: Pick<SummaryRequest, "system" | "prompt" | "lines" | "owners"> & { maxOutputTokens?: number }
): ModelTask<SummaryDraft> {
    const { lines, owners, maxOutputTokens = 8192, ...text } = input;
    return {
        ...text,
        maxOutputTokens,
        plan: (asked) => {
            const request: SummaryRequest = { ...asked, lines, owners: [...owners] };
            const facts = { task: "summarize", lines, owners: owners.length } as const;
            return {
                facts,
                system: summarySystem(request),
                maxBytes: kindLimits.summarize.bytes,
                lifetimeMs: kindLimits.summarize.lifetime,
                problem: problemOf(summaryRequest, request),
                job: (profile) => summarizeJob(request, profile),
                profile: summarizeProfile,
                worker: summarizeWorker,
                read: (output) => {
                    if (output.kind !== "summarize") {
                        return undefined;
                    }

                    const { dropped } = output;
                    const points = output.points.map(({ owner, ...point }) => ({
                        ...point,
                        ...(owner === undefined ? {} : { owner: owners[owner]! }),
                    }));
                    return {
                        value: { points, dropped },
                        log: { ...facts, outcome: { state: "ok", points: points.length, dropped } },
                    };
                },
            };
        },
    };
}
