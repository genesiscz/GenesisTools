import { join } from "node:path";
import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { buildVideo, HandEditAsks } from "../../studio/build";
import { checkVideo, videoNeeds } from "../../studio/check";
import { openDoor } from "../../studio/door";
import { DRAWINGS } from "../../studio/drawings";
import { addFound, type NewFound } from "../../studio/found";
import { ASK_ABOUT_HAND_EDIT } from "../../studio/hand-edit";
import { makeAgain, makeParts } from "../../studio/make";
import { UNTIL, type Until } from "../../studio/needs";
import { needRow, studioDetail } from "../../studio/overview";
import { sceneGuide } from "../../studio/scenes/guide";
import { pickTake, type ScriptChange, setScript } from "../../studio/script";
import { searchPictures } from "../../studio/search";
import { type SeriesChange, setSeries } from "../../studio/series";
import { addFact, addSource } from "../../studio/sources";
import { stillOfShot } from "../../studio/stills";
import { listSeries, listVideos, newVideo, readVideo, studioDir } from "../../studio/store";
import { LICENCES, type StudioVideo } from "../../studio/types";
import { judgeStudioVideo, writeVideo } from "../../studio/writer/run";
import type { AgentArea, Eyes } from "../area";
import { saveStrip } from "../pictures";
import { within } from "../start";

const LOAD_MS = 2 * 60_000;
const BUILD_MS = 10 * 60_000;
const WRITE_MS = 15 * 60_000;
const video = z.string().min(1);
const text = z.string().min(1);

/** What a change answers: enough to go on, without the whole script. */
async function stateOf(now: StudioVideo) {
    const door = await openDoor();
    const needs = videoNeeds(now, door, "draft");
    const { scenes, notes, seconds } = checkVideo(now, needs);
    return {
        id: now.id,
        revision: now.revision,
        seconds: Math.round(seconds * 10) / 10,
        notes,
        faults: scenes.flatMap(({ scene, faults }) => faults.map(({ claim, why }) => ({ scene, claim, why }))),
        /** What code cannot compare. A person has to read it. */
        open: scenes.flatMap(({ scene, open }) => open.map((why) => ({ scene, why }))),
        needs: needs
            .filter(({ state }) => state !== "have")
            .map(({ scene, part, state, why }) => ({ scene, part, state, why })),
    };
}

async function lookAt(
    name: string,
    { scene, shot, atSec, width }: { scene?: string; shot?: string; atSec?: number; width?: number },
    eyes: Eyes
) {
    const now = readVideo(name);
    const door = await openDoor();
    const wanted = now.scenes
        .filter(({ id }) => !scene || id === scene)
        .flatMap(({ id, say, shots }) =>
            shots.filter((item) => !shot || item.id === shot).map((item) => ({ scene: id, shot: item.id, say }))
        );

    if (wanted.length === 0) {
        throw new Error(`The video has no shot ${[scene, shot].filter(Boolean).join("/")}`);
    }

    if (wanted.length === 1) {
        const [only] = wanted;
        const still = await stillOfShot({
            videoId: name,
            scene: only?.scene ?? "",
            shot: only?.shot,
            atSec,
            width,
            door,
        });
        await eyes.show(still.path);
        return still;
    }

    const cells = [];

    for (const item of wanted) {
        const { path } = await stillOfShot({
            videoId: name,
            scene: item.scene,
            shot: item.shot,
            atSec,
            width: 270,
            door,
        });
        cells.push({
            picture: Buffer.from(await Bun.file(path).arrayBuffer()),
            label: `${item.scene}/${item.shot}`,
            lines: [item.say],
        });
    }

    const sheet = await saveStrip([{ name: "", cells }], join(studioDir(name, "stills"), "sheet.jpg"));
    await eyes.show(sheet.path);
    return { path: sheet.path, shots: wanted.map((item) => `${item.scene}/${item.shot}`) };
}

/** Videos that are made from a script: a question, its sources, sentences with drawings, a voice, and then a normal clip. */
export const studioArea: AgentArea = {
    name: "studio",
    about: "Short videos that are made from a script, with sources, drawings by code and a voice of this Mac.",
    notes: [
        "clips.studio makes a video from nothing: new(question), source(url) for each page, fact() with a quote word for word, set() with the sentences, look() at the shots, make(), build(). build() answers the id of a normal clip for clips.open().",
        'A sentence is { id, say, sayAs?, claims: [{ part, kind, facts, sum }], shots: [{ id, fromWord, see }] }. Every number and every strong word of it stands in a claim. Write digits in say and words in sayAs. sayAs may also hold cues for the voice, such as "[whisper]" or "[pause 0.4s]": `tools say syntax` lists them and which voice performs which. see is { from: "drawing", drawing, values } or { from: "found", picture, move }.',
        "Five things are for a person only: the spending limit, a yes to something that costs, the answer to an order whose end nobody knows, the yes to a sentence before a post, and the yes to a music, a made picture or a changed edit in the movie. Nothing here does them.",
    ],
    methods: [
        defineMethod({
            name: "list",
            params: z.object({}).strict(),
            result: z.unknown(),
            resultName: "{ videos: { id, question, series, language, sentences, clip }[], series: { id, title }[] }",
            doc: "The videos on this Mac and the kinds of videos.",
            effect: "read",
        }),
        defineMethod({
            name: "drawings",
            params: z.object({ id: z.string().optional() }).strict(),
            positional: ["id"],
            result: z.unknown(),
            resultName: "{ id, title, values }[]",
            doc: 'What a shot can draw. With an id also the JSON schema of its values, and for "scene" a guide: places with their spots, actors, acts and cameras. Take a scene first: a viewer stays for a place where something happens.',
            effect: "read",
        }),
        defineMethod({
            name: "new",
            params: z
                .object({
                    question: text,
                    options: z
                        .object({
                            id: z.string().optional(),
                            series: z.string().optional(),
                            language: z.string().optional(),
                            voice: z.string().optional(),
                        })
                        .strict()
                        .optional(),
                })
                .strict(),
            positional: ["question", "options"],
            result: z.unknown(),
            resultName: "{ id, revision, notes, faults, needs }",
            doc: 'Starts a video: new("Why does a cloud not fall?", { language: "cs" }).',
            effect: "reversible",
        }),
        defineMethod({
            name: "get",
            params: z.object({ video }).strict(),
            positional: ["video"],
            result: z.unknown(),
            resultName: "the whole video with check, needs, limit and post",
            doc: "Everything about a video: the script with its revision, sources, facts, pictures, what is wrong, what is still needed, and what stops a post.",
            effect: "read",
        }),
        defineMethod({
            name: "source",
            params: z.object({ video, url: z.string().url() }).strict(),
            positional: ["video", "url"],
            result: z.unknown(),
            resultName: "{ id, title, site, text }",
            doc: "Loads a page, keeps its words, and gives them, so that you can quote from them. Two pages of one publisher count as one site.",
            effect: "reversible",
        }),
        defineMethod({
            name: "fact",
            params: z
                .object({
                    video,
                    fact: z.object({ source: text, says: text, quote: text, id: z.string().optional() }).strict(),
                })
                .strict(),
            positional: ["video", "fact"],
            result: z.unknown(),
            resultName: "{ id, says, source, quote }",
            doc: "A row of the fact sheet. The quote has to stand in the page word for word; when it does not, the error shows the nearest passage.",
            effect: "reversible",
        }),
        defineMethod({
            name: "find",
            params: z
                .object({
                    video,
                    item: z
                        .object({
                            id: text,
                            from: text,
                            page: text,
                            title: text,
                            archive: text,
                            licence: z.enum(LICENCES),
                            licenceText: z.string().optional(),
                            author: z.string().optional(),
                            kind: z.enum(["picture", "music", "sound"]).optional(),
                        })
                        .strict(),
                })
                .strict(),
            positional: ["video", "item"],
            result: z.unknown(),
            resultName: "{ id, title, licence, file }",
            doc: "Takes a found picture or music into the video: from is a file or its address, page is where the licence stands. A cut-out png with a clear background can carry a face in the drawings.",
            effect: "reversible",
        }),
        defineMethod({
            name: "series",
            params: z.object({ change: z.record(z.string(), z.unknown()) }).strict(),
            positional: ["change"],
            result: z.unknown(),
            resultName: "{ id, title, language, voice }",
            doc: 'Makes a kind of video from another one, series({ from: "science", title: "Deep sea" }), or changes one by its id: title, language, voice, look. Licences and the rule of made pictures are for a person.',
            effect: "reversible",
        }),
        defineMethod({
            name: "set",
            params: z.object({ video, revision: z.number().int(), change: z.record(z.string(), z.unknown()) }).strict(),
            positional: ["video", "revision", "change"],
            result: z.unknown(),
            resultName: "{ id, revision, notes, faults, needs }",
            doc: "Changes scenes (all sentences in their order), facts, question, music { found, volume }, look or voice. What is left out stays. An older revision than the newest is refused.",
            effect: "reversible",
        }),
        defineMethod({
            name: "look",
            params: z
                .object({
                    video,
                    options: z
                        .object({
                            scene: z.string().optional(),
                            shot: z.string().optional(),
                            atSec: z.number().nonnegative().optional(),
                            width: z.number().int().min(90).max(1080).optional(),
                        })
                        .strict()
                        .optional(),
                })
                .strict(),
            positional: ["video", "options"],
            result: z.unknown(),
            resultName: "{ path }",
            doc: "Shows every shot in one picture, also before there is a voice, or one shot at one second.",
            effect: "read",
        }),
        defineMethod({
            name: "make",
            params: z
                .object({
                    video,
                    options: z
                        .object({ until: z.enum(UNTIL).optional(), only: z.array(z.string()).optional() })
                        .strict()
                        .optional(),
                })
                .strict(),
            positional: ["video", "options"],
            result: z.unknown(),
            resultName: "{ made, needs, waitsForPerson }",
            doc: "Makes the parts that cost nothing. What costs something is only named.",
            effect: "reversible",
        }),
        defineMethod({
            name: "again",
            params: z.object({ video, scene: text, part: text }).strict(),
            positional: ["video", "scene", "part"],
            result: z.unknown(),
            resultName: "{ order, take, state }",
            doc: "Makes one free part once more. The newest take shows.",
            effect: "reversible",
        }),
        defineMethod({
            name: "search",
            params: z.object({ video, words: text }).strict(),
            positional: ["video", "words"],
            result: z.unknown(),
            resultName: "{ pictures: { title, author, archive, page, from, licence }[], leftOut, failed }",
            doc: "Searches free archives for a picture under a licence that the series takes. Then take one with find(video, { id, from, title, author, archive, page, licence }).",
            effect: "read",
        }),
        defineMethod({
            name: "pick",
            params: z.object({ video, scene: text, part: text, order: text }).strict(),
            positional: ["video", "scene", "part", "order"],
            result: z.unknown(),
            resultName: "{ id, revision, notes, faults, needs }",
            doc: "Chooses which take of a part shows, by the id of its order.",
            effect: "reversible",
        }),
        defineMethod({
            name: "write",
            params: z
                .object({
                    video,
                    options: z
                        .object({
                            language: z.string().optional(),
                            notes: z.string().optional(),
                            again: z.boolean().optional(),
                            brave: z.boolean().optional(),
                        })
                        .strict()
                        .optional(),
                })
                .strict(),
            positional: ["video", "options"],
            result: z.unknown(),
            resultName: "{ revision, seconds, sentences, sources, unproved, used }",
            doc: "From the question of a new video to its script: pages, facts with quotes, 8 to 11 sentences with drawings. Uses the Claude subscription only and takes some minutes. Read unproved: it says what no page carries.",
            effect: "reversible",
        }),
        defineMethod({
            name: "judge",
            params: z
                .object({ video, options: z.object({ again: z.boolean().optional() }).strict().optional() })
                .strict(),
            positional: ["video", "options"],
            result: z.unknown(),
            resultName: "{ sentences: { scene, grade, words, why }[], used }",
            doc: "A second look at every sentence: says-it, says-less, says-other or cannot-tell, with the words of the page. It only makes a sign stricter; the yes of a person before a post is still needed.",
            effect: "reversible",
        }),
        defineMethod({
            name: "build",
            params: z.object({ video }).strict(),
            positional: ["video"],
            result: z.unknown(),
            resultName: "{ clip, seconds, drawn, parts, isNew } or { asks, lost, touched, movedSec, way }",
            doc: "Joins everything to a normal clip with captions, music and sounds; open it with clips.open(clip). Only what changed is made again. When a person changed the edit and something of it would move or go, it answers asks and does nothing: only that person says yes to it, in the window.",
            effect: "reversible",
        }),
    ],
    calls: (eyes) => ({
        list: () => ({
            videos: listVideos().map(({ id, question, series, scenes, built }) => ({
                id,
                question,
                series: series.id,
                language: series.language,
                sentences: scenes.length,
                clip: built?.clipId ?? null,
            })),
            series: listSeries().map(({ id, title }) => ({ id, title })),
        }),
        drawings: (id?: string) =>
            DRAWINGS.filter((item) => !id || item.id === id).map((item) => ({
                id: item.id,
                title: item.title,
                values: id ? z.toJSONSchema(item.values, { io: "input" }) : Object.keys(item.values.shape),
                // The schema of a scene cannot say which spots a place has.
                ...(id === "scene" ? { guide: sceneGuide() } : {}),
            })),
        new: async (
            question: string,
            options: { id?: string; series?: string; language?: string; voice?: string } = {}
        ) => stateOf(await newVideo({ series: "science", ...options, question })),
        get: async (name: string) => studioDetail(readVideo(name), await openDoor()),
        source: async (name: string, url: string) => {
            const { video: now, id, text: words } = await addSource({ videoId: name, url, signal: within(LOAD_MS) });
            const { title = "", site = "" } = now.sources.find((item) => item.id === id) ?? {};
            return { id, title, site, text: words };
        },
        fact: async (name: string, fact: { source: string; says: string; quote: string; id?: string }) =>
            (await addFact({ videoId: name, ...fact })).fact,
        find: async (
            name: string,
            {
                licenceText,
                author,
                kind = "picture",
                ...item
            }: Omit<NewFound, "videoId" | "licenceText" | "author" | "kind"> & {
                licenceText?: string;
                author?: string;
                kind?: NewFound["kind"];
            }
        ) => {
            const now = await addFound(
                { ...item, videoId: name, kind, licenceText: licenceText ?? item.licence, author: author ?? null },
                within(LOAD_MS)
            );
            return now.found.find(({ id }) => id === item.id);
        },
        search: (name: string, words: string) =>
            searchPictures({ words, licences: readVideo(name).series.rules.licences, signal: within(LOAD_MS) }),
        series: (change: SeriesChange) => {
            // The service asks for a person here, but this call does not go through the service.
            if (change.licences !== undefined || change.madePictures !== undefined) {
                throw new Error(
                    "Which licences a kind of video takes, and whether pictures may be made for it, is a rule that only the person sets, with `tools clips studio series set`."
                );
            }

            return setSeries(change);
        },
        set: async (name: string, revision: number, change: ScriptChange) =>
            stateOf(await setScript({ videoId: name, revision, change })),
        look: (name: string, options: Parameters<typeof lookAt>[1] = {}) => lookAt(name, options, eyes),
        make: async (name: string, { until = "draft", only }: { until?: Until; only?: string[] } = {}) => {
            const { made, needs, bill } = await makeParts({
                videoId: name,
                until,
                only,
                door: await openDoor(),
                signal: within(BUILD_MS),
                onPart: ({ scene, part }, { done, of }) => eyes.say(`${done + 1} of ${of}: ${scene}/${part}`),
            });
            return {
                made,
                needs: needs.filter(({ state }) => state !== "have").map(needRow),
                waitsForPerson: bill.wishes.length > 0 ? { parts: bill.wishes.length, maxUsd: bill.maxUsd } : null,
            };
        },
        again: async (name: string, scene: string, part: string) => {
            const order = await makeAgain({
                videoId: name,
                scene,
                part,
                until: "draft",
                door: await openDoor(),
                signal: within(BUILD_MS),
            });
            return { order: order.id, take: order.take, state: order.state };
        },
        pick: async (name: string, scene: string, part: string, order: string) =>
            stateOf(await pickTake({ videoId: name, scene, part, orderId: order })),
        write: (name: string, options: { language?: string; notes?: string; again?: boolean; brave?: boolean } = {}) =>
            writeVideo({ videoId: name, ...options, signal: within(WRITE_MS), onStep: (message) => eyes.say(message) }),
        judge: (name: string, { again }: { again?: boolean } = {}) =>
            judgeStudioVideo({
                videoId: name,
                again,
                signal: within(WRITE_MS),
                onSentence: (done, of) => eyes.say(`Judging ${done + 1} of ${of}`),
            }),
        build: async (name: string) => {
            try {
                const { clip, seconds, drawn, parts, isNew } = await buildVideo({
                    videoId: name,
                    door: await openDoor(),
                    signal: within(BUILD_MS),
                    progress: (_, message) => eyes.say(message),
                });
                return { clip: clip.id, seconds, drawn, parts, isNew };
            } catch (error) {
                if (error instanceof HandEditAsks) {
                    const { question, ...rest } = error.ask;
                    return { asks: question, ...rest, way: ASK_ABOUT_HAND_EDIT };
                }

                throw error;
            }
        },
    }),
};
