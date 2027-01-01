import { runFaceProcess } from "@app/recorder/lib/library";
import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { renderStill } from "../../clip-still";
import { ASK_ABOUT_WORK, WorkAsks } from "../../compilation/ask";
import { type BuildRequest, buildCompilation, layPlan } from "../../compilation/build";
import { FORMAT_IDS, type PlanChange, planChangeSchema } from "../../compilation/change";
import { changeCompilation, redoCompilation, startCompilation, undoCompilation } from "../../compilation/edit-plan";
import { entryNamed } from "../../compilation/entry-name";
import { exportCompilation } from "../../compilation/export";
import { stillOfWhole } from "../../compilation/still";
import { readCompilation } from "../../compilation/store";
import { QUALITIES, type Quality } from "../../compilation/types";
import { chaptersNow, compilationDetail, compilationList, formatsAndFields } from "../../compilation/view";
import { videoPostAnswer } from "../../service/areas/video-post/handlers";
import type { AgentArea } from "../area";
import { within } from "../start";

const BUILD_MS = 60 * 60_000;
const STILL_MS = 2 * 60_000;
const video = z.string().min(1);

/** A change as an agent sends it: an entry by its place from 1 or by its id. */
function named(id: string, change: PlanChange): PlanChange {
    return "entry" in change ? { ...change, entry: entryNamed(readCompilation(id), change.entry) } : change;
}

async function made<T>(
    eyes: { say(text: string): void },
    work: (request: Omit<BuildRequest, "id" | "quality">) => Promise<T>
) {
    try {
        return await work({
            signal: within(BUILD_MS),
            deps: { renderExport: runFaceProcess },
            progress: (_, message) => eyes.say(message),
        });
    } catch (error) {
        if (error instanceof WorkAsks) {
            const { question, lost, touched } = error.ask;
            return { asks: question, lost, touched, way: ASK_ABOUT_WORK };
        }

        throw error;
    }
}

/** Full videos from many clips: a plan, its build, and one normal clip that comes out of it. */
export const compilationsArea: AgentArea = {
    name: "compilations",
    about: "Full videos from many clips, wide, upright or square, with a note on each clip, transitions, cards, music and chapters.",
    notes: [
        `clips.compilations puts finished clips together: new({ format, clips }), set(video, change) for each change, build(video), look(video, second), export(video). The shapes are ${FORMAT_IDS.join(", ")}. build() makes a normal clip, compilation-<video>, that clips.open() opens; what somebody changes there stays, and get() names it in byHand.`,
        'A note has lines with fields: "{streamer}", "{title}", "{game}", "{clipper}", "{date}", "{number}". A line whose fields say nothing for a clip is left out, so look at entries[].shows.note.filled before you build.',
        "A note, a transition, a card and the music cost nothing and show at once. Another order costs a join. Another trim or a change of a clip renders that one clip.",
    ],
    methods: [
        defineMethod({
            name: "list",
            params: z.object({}).strict(),
            result: z.unknown(),
            resultName: "{ compilations: { id, title, format, entries, durationSec, state, made }[], formats, fields }",
            doc: "The videos made of clips on this Mac, the shapes there are and the fields of a note.",
            effect: "read",
        }),
        defineMethod({
            name: "new",
            params: z
                .object({
                    options: z
                        .object({
                            format: z.string(),
                            title: z.string().optional(),
                            clips: z.array(z.string()).optional(),
                        })
                        .strict(),
                })
                .strict(),
            positional: ["options"],
            result: z.unknown(),
            resultName: "the same as get()",
            doc: "Starts a video. clips are clip ids in the order they play. Nothing is rendered.",
            effect: "reversible",
        }),
        defineMethod({
            name: "get",
            params: z.object({ video }).strict(),
            positional: ["video"],
            result: z.unknown(),
            resultName:
                "{ compilation, state, entries: { id, clip, playsSec, startsSec, shows }[], toRender, byHand, chapters }",
            doc: "The whole plan, what a build would render, and what a person changed in the editor.",
            effect: "read",
        }),
        defineMethod({
            name: "set",
            params: z.object({ video, change: planChangeSchema }).strict(),
            positional: ["video", "change"],
            result: z.unknown(),
            resultName: "the same as get()",
            doc: 'One change and one step of undo, such as { op: "move", entry: "3", to: 0 }, { op: "defaults", note: { style: "strip" }, captions: { style: "comic" } } { op: "transition", entry: "2", transition: { look: "whip" } } or { op: "audience", audience: "every-app" }, who may watch all of it. An entry is its place from 1 or its id.',
            effect: "reversible",
        }),
        defineMethod({
            name: "undo",
            params: z.object({ video }).strict(),
            positional: ["video"],
            result: z.unknown(),
            resultName: "the same as get()",
            doc: "Takes the last change of the plan back.",
            effect: "reversible",
        }),
        defineMethod({
            name: "redo",
            params: z.object({ video }).strict(),
            positional: ["video"],
            result: z.unknown(),
            resultName: "the same as get()",
            doc: "Does the change again that was taken back.",
            effect: "reversible",
        }),
        defineMethod({
            name: "reset",
            params: z.object({ video, items: z.array(z.string()).min(1) }).strict(),
            positional: ["video", "items"],
            result: z.unknown(),
            resultName: "the same as get()",
            doc: "Gives elements back to the plan that a person changed in the editor, by byHand[].item. Do it only when he asked for it.",
            effect: "reversible",
        }),
        defineMethod({
            name: "build",
            params: z.object({ video, quality: z.enum(QUALITIES).optional() }).strict(),
            positional: ["video", "quality"],
            result: z.unknown(),
            resultName: "{ clipId, movie, seconds, rendered, reused } or { asks, lost, touched, way }",
            doc: "Renders the clips that changed and joins all of them, as a draft unless you say full. When it would lose something that a person did in the editor, it answers asks and does nothing.",
            effect: "reversible",
        }),
        defineMethod({
            name: "look",
            params: z.object({ video, atSec: z.number().nonnegative(), width: z.number().int().optional() }).strict(),
            positional: ["video", "atSec", "width"],
            result: z.unknown(),
            resultName: "{ path, atSec }",
            doc: "Shows one second of the finished video as it is now. A note stands about a second after its clip starts (entries[].startsSec).",
            effect: "read",
        }),
        defineMethod({
            name: "export",
            params: z.object({ video }).strict(),
            positional: ["video"],
            result: z.unknown(),
            resultName: "{ path, clipId, loudness } or { asks, lost, touched, way }",
            doc: "Makes the finished file in full quality. It takes about as long as the video plays.",
            effect: "reversible",
        }),
        defineMethod({
            name: "post",
            params: z.object({ video }).strict(),
            positional: ["video"],
            result: z.unknown(),
            resultName:
                "{ title, titles, text, chapters, credits, thumbnail: { chosen, proposals: { path, choice }[] } }",
            doc: 'The title and the text for YouTube, made from the hooks and first sentences of the clips (no model), and three proposals of its picture. Save a choice with set: { op: "post", post } or { op: "thumbnail", thumbnail }. Nothing is posted.',
            effect: "read",
        }),
        defineMethod({
            name: "chapters",
            params: z.object({ video }).strict(),
            positional: ["video"],
            result: z.unknown(),
            resultName: "{ chapters: { atSec, title }[], text, why }",
            doc: "The chapter lines for YouTube, or why there are none.",
            effect: "read",
        }),
    ],
    calls: (eyes) => ({
        list: async () => ({ compilations: await compilationList(), ...formatsAndFields() }),
        new: ({ format, title, clips = [] }: { format: string; title?: string; clips?: string[] }) =>
            compilationDetail(startCompilation({ format, title, clipIds: clips }).id),
        get: (id: string) => compilationDetail(id),
        set: async (id: string, change: PlanChange) => {
            await changeCompilation(id, named(id, change));
            return compilationDetail(id);
        },
        undo: async (id: string) => {
            await undoCompilation(id);
            return compilationDetail(id);
        },
        redo: async (id: string) => {
            await redoCompilation(id);
            return compilationDetail(id);
        },
        reset: async (id: string, items: string[]) => {
            await layPlan(id, new Set(items));
            return compilationDetail(id);
        },
        build: (id: string, quality: Quality = "draft") =>
            made(eyes, (request) => buildCompilation({ id, quality, ...request })),
        look: async (id: string, atSec: number, width?: number) => {
            const still = await stillOfWhole({ id, atSec, width, render: renderStill, signal: within(STILL_MS) });
            await eyes.show(still.path);
            return still;
        },
        export: (id: string) => made(eyes, (request) => exportCompilation({ id, ...request })),
        chapters: (id: string) => chaptersNow(id),
        post: (id: string) => videoPostAnswer(id),
    }),
};
