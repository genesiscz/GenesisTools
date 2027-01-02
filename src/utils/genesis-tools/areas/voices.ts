/**
 * The area `voices`: the voices that were learned from a recording of a person, for the Voices window and for every tool
 * that speaks with one. What is saved is in `ai/voices/`. An agent reads the list, makes a sample and gives a voice to a
 * profile of `tools say`; only a person learns a voice or ends one.
 */
import {
    collectedSchema,
    collectFromMeetingsArgs,
    cueShownSchema,
    gpuCopyPlanSchema,
    learnedWaysSchema,
    learningNowSchema,
    learnVoiceArgs,
    loadingNowSchema,
    loadPartArgs,
    modelPartArgs,
    OWN_VOICE_LANGUAGES,
    rentedPlaySchema,
    sendQuestionsArgs,
    sendQuestionsSchema,
    sendYesArgs,
    voicesStateSchema,
} from "@genesiscz/utils/ai/voices/schemas";
import { LEARNED_VOICE_PROVIDERS } from "@genesiscz/utils/ai/voices/types";
import { agentHere } from "@genesiscz/utils/cli/person";
import { type ActionContext, defineAction, defineArea } from "@genesiscz/utils/genesis-tools/actions/define";
import { z } from "zod";

const id = z.string().min(1);
const okSchema = z.object({ ok: z.boolean() });
const PERSON_ONLY = "Only a person does this, in the Voices window or in a terminal of their own.";
/** A slow line needs hours for the 5.6 GB of the exact way. */
const LEARN_TIMEOUT_MS = 6 * 3_600_000;
const COLLECT_TIMEOUT_MS = 15 * 60_000;
/** Past the desk's own deadline, so the desk always answers first. */
const PLAY_TIMEOUT_MS = 21 * 60_000;

/** What works with a voice loads the drivers, and the list of the areas is read at the start of every tool. */
const desk = () => import("@genesiscz/utils/ai/voices/desk");
const gpuDesk = () => import("@genesiscz/utils/ai/voices/gpu-desk");

/** In the service the caller is somebody else. In this process it is whoever started it. */
const isAgent = ({ facts, service }: Pick<ActionContext<unknown, unknown>, "facts" | "service">) =>
    facts.isAgent() || (service === null && agentHere() !== null);

export const voices = defineArea({
    area: "voices",
    summary: "The voices that were learned from a recording of a person",
    events: {
        changed: z.object({}),
        progress: learningNowSchema,
        loading: loadingNowSchema,
        waking: learningNowSchema,
    },
    actions: {
        state: defineAction({
            summary: "The learned voices, the ways to learn one, and who speaks for each profile of spoken messages",
            /** `meetings`: also the people of meetings, which takes time to read. */
            args: z.object({ meetings: z.boolean().optional() }),
            result: voicesStateSchema,
            native: async ({ args }) => (await desk()).voicesState(undefined, args),
        }),
        collectFromMeetings: defineAction({
            summary: "Take your own voice out of the voice samples of meetings into the library (a person only)",
            args: collectFromMeetingsArgs,
            result: collectedSchema,
            timeoutMs: COLLECT_TIMEOUT_MS,
            native: async (ctx) => {
                if (isAgent(ctx)) {
                    return ctx.pass(PERSON_ONLY);
                }

                const { collectFromMeetingsAtDesk } = await desk();
                const collected = await collectFromMeetingsAtDesk(ctx.args);
                ctx.emit("changed", {});
                return collected;
            },
        }),
        removeRecording: defineAction({
            summary: "Take a recording out of the library, into the trash (a person only)",
            args: z.object({ id }),
            result: okSchema,
            native: async (ctx) => {
                if (isAgent(ctx)) {
                    return ctx.pass(PERSON_ONLY);
                }

                const { removeRecording } = await import("@genesiscz/utils/ai/voices/recordings");
                removeRecording(ctx.args.id);
                ctx.emit("changed", {});
                return { ok: true };
            },
        }),
        learn: defineAction({
            summary: "Learn a voice from a recording, which is kept in the library (a person only)",
            args: learnVoiceArgs,
            result: learnedWaysSchema,
            timeoutMs: LEARN_TIMEOUT_MS,
            native: async (ctx) => {
                if (isAgent(ctx)) {
                    return ctx.pass(PERSON_ONLY);
                }

                const { learnAtDesk } = await desk();
                const { voices: learned, failed } = await learnAtDesk({
                    args: ctx.args,
                    signal: ctx.signal,
                    told: (now) => ctx.emit("progress", now),
                });
                ctx.emit("changed", {});
                return { voices: learned.map((voice) => ({ id: voice.id, name: voice.name })), failed };
            },
        }),
        stop: defineAction({
            summary: "Stop the voice that is being made or the part of a model that is being loaded (a person only)",
            args: z.object({}),
            result: okSchema,
            native: async (ctx) => {
                if (isAgent(ctx)) {
                    return ctx.pass(PERSON_ONLY);
                }

                (await desk()).stopAtDesk();
                return { ok: true };
            },
        }),
        sample: defineAction({
            summary: "Speak one sentence with a voice of this Mac into a file; nothing is played",
            args: z.object({
                id,
                /** With its cues. */
                text: z.string().max(2_000).optional(),
                language: z.enum(OWN_VOICE_LANGUAGES).optional(),
            }),
            result: z.object({ path: z.string(), note: z.string().nullable() }),
            native: async (ctx) => (await desk()).sampleVoice(ctx.args),
        }),
        cues: defineAction({
            summary: "What a voice can be asked for in its text: pauses, pace, whisper, moods and stress",
            args: z.object({ provider: z.string().min(1), model: z.string().nullable() }),
            result: z.object({ cues: z.array(cueShownSchema) }),
            native: async ({ args: { provider, model } }) => {
                const { CUE_GROUP_TITLES, cuesFor } = await import("@genesiscz/utils/ai/cues/guide");
                return {
                    cues: cuesFor(provider, model).map((cue) => ({ ...cue, group: CUE_GROUP_TITLES[cue.group] })),
                };
            },
        }),
        useFor: defineAction({
            summary: "Give a profile of spoken messages a learned voice, or with no voice what it spoke with before",
            args: z.object({ app: z.string().min(1), id: id.nullable() }),
            result: okSchema,
            native: async (ctx) => {
                const { speakForSay } = await import("@genesiscz/utils/ai/voices/say-voice");
                await speakForSay(ctx.args);
                ctx.emit("changed", {});
                return { ok: true };
            },
        }),
        forget: defineAction({
            summary: "End a learned voice (a person only)",
            args: z.object({ id }),
            result: okSchema,
            native: async (ctx) => {
                if (isAgent(ctx)) {
                    return ctx.pass(PERSON_ONLY);
                }

                await (await desk()).forgetAtDesk(ctx.args.id);
                ctx.emit("changed", {});
                return { ok: true };
            },
        }),
        sendQuestions: defineAction({
            summary:
                "What has to be asked before a recording with lines of meetings, or a voice older than the library, is sent",
            args: sendQuestionsArgs,
            result: sendQuestionsSchema,
            native: async ({ args }) => (await desk()).sendQuestionsAtDesk(args),
        }),
        allowSend: defineAction({
            summary: "Say yes to one site and account for one recording or voice (a person only)",
            args: sendYesArgs,
            result: okSchema,
            native: async (ctx) => {
                if (isAgent(ctx)) {
                    return ctx.pass(PERSON_ONLY);
                }

                (await desk()).allowSendAtDesk(ctx.args);
                ctx.emit("changed", {});
                return { ok: true };
            },
        }),
        takeBackSend: defineAction({
            summary: "Take back a yes to send a recording or a voice to a site",
            args: sendYesArgs,
            result: okSchema,
            native: async (ctx) => {
                (await desk()).takeBackSendAtDesk(ctx.args);
                ctx.emit("changed", {});
                return { ok: true };
            },
        }),
        gpuCopyPlan: defineAction({
            summary: "What a copy of an exact voice for a rented GPU would send and cost; nothing is sent",
            args: z.object({ id }),
            result: gpuCopyPlanSchema,
            native: async ({ args }) => (await gpuDesk()).gpuCopyPlanAtDesk(args.id),
        }),
        copyToGpu: defineAction({
            summary: "Make a copy of an exact voice that speaks on a rented GPU (a person only)",
            args: z.object({ id, name: z.string().trim().min(1).max(60), sendsTo: z.string().min(1) }),
            result: z.object({ id: z.string(), name: z.string() }),
            native: async (ctx) => {
                if (isAgent(ctx)) {
                    return ctx.pass(PERSON_ONLY);
                }

                const copy = await (await gpuDesk()).copyAtDesk(ctx.args);
                ctx.emit("changed", {});
                return copy;
            },
        }),
        playRented: defineAction({
            summary:
                "Speak a sentence with a copy on a rented GPU into a file; a sleeping GPU is not woken without wake, which costs money (a person only)",
            args: z.object({
                id,
                wake: z.boolean(),
                text: z.string().max(2_000).optional(),
                language: z.enum(OWN_VOICE_LANGUAGES).optional(),
            }),
            result: rentedPlaySchema,
            timeoutMs: PLAY_TIMEOUT_MS,
            native: async (ctx) => {
                if (ctx.args.wake && isAgent(ctx)) {
                    return ctx.pass(PERSON_ONLY);
                }

                const { playRentedAtDesk } = await gpuDesk();

                try {
                    return await playRentedAtDesk({
                        ...ctx.args,
                        signal: ctx.signal,
                        told: (now) => {
                            ctx.emit("waking", now);
                        },
                    });
                } finally {
                    // The state of the copy changed: awake now, or asleep again after a start that failed.
                    ctx.emit("changed", {});
                }
            },
        }),
        stopRented: defineAction({
            summary: "Stop the start of a rented GPU or the sentence that it speaks",
            args: z.object({}),
            result: okSchema,
            native: async () => {
                (await gpuDesk()).stopRentedAtDesk();
                return { ok: true };
            },
        }),
        loadPart: defineAction({
            summary: "Load a part of a voice model to this Mac (a person only)",
            args: loadPartArgs,
            result: okSchema,
            timeoutMs: LEARN_TIMEOUT_MS,
            native: async (ctx) => {
                if (isAgent(ctx)) {
                    return ctx.pass(PERSON_ONLY);
                }

                const { loadPartAtDesk } = await desk();
                await loadPartAtDesk({
                    args: ctx.args,
                    signal: ctx.signal,
                    told: (now) => ctx.emit("loading", now),
                });
                ctx.emit("changed", {});
                return { ok: true };
            },
        }),
        removePart: defineAction({
            summary: "Take a part of a voice model away from this Mac; the learned voices stay (a person only)",
            args: modelPartArgs,
            result: okSchema,
            native: async (ctx) => {
                if (isAgent(ctx)) {
                    return ctx.pass(PERSON_ONLY);
                }

                await (await desk()).removePartAtDesk(ctx.args);
                ctx.emit("changed", {});
                return { ok: true };
            },
        }),
        usePart: defineAction({
            summary: "Speak with a part of a voice model that is a choice, or without it",
            args: modelPartArgs.extend({ on: z.boolean() }),
            result: okSchema,
            native: async (ctx) => {
                const { chooseModelPart } = await import("@genesiscz/utils/ai/voices/models");
                chooseModelPart(ctx.args);
                ctx.emit("changed", {});
                return { ok: true };
            },
        }),
        setService: defineAction({
            summary: "Turn a service that learns a voice on or off; nothing is sent by this (a person only)",
            args: z.object({ provider: z.enum(LEARNED_VOICE_PROVIDERS), on: z.boolean() }),
            result: okSchema,
            native: async (ctx) => {
                if (isAgent(ctx)) {
                    return ctx.pass(PERSON_ONLY);
                }

                const { turnVoiceService } = await import("@genesiscz/utils/ai/voices/services");
                turnVoiceService(ctx.args.provider, ctx.args.on);
                ctx.emit("changed", {});
                return { ok: true };
            },
        }),
    },
});

declare module "@genesiscz/utils/genesis-tools/actions/registry" {
    interface GenesisToolsAreas {
        voices: typeof voices;
    }
}
