import { describe, expect, test } from "bun:test";
import { SafeJSON } from "@genesiscz/utils/json";
import { formatNamed, formatOfAspect } from "@genesiscz/utils/recording-editor/formats";
import { transitionJoins } from "@genesiscz/utils/recording-editor/fx";
import { libraryLook } from "@genesiscz/utils/recording-editor/looks";
import { introCardSchema } from "@genesiscz/utils/recording-editor/overlays";
import {
    applyOp,
    type EditProject,
    type EditTextNote,
    editProjectSchema,
    outputDurationUs,
    textNoteSchema,
    wholeProject,
} from "@genesiscz/utils/recording-editor/project";
import type { TextLook } from "@genesiscz/utils/recording-editor/text-look";
import { transitionsSchema } from "@genesiscz/utils/recording-editor/transition-data";
import { TRANSITIONS } from "@genesiscz/utils/recording-editor/transitions";
import { textBands } from "./note-place";
import { planTop, type TopAnswer, type TopRequest } from "./plan-top";
import { shaOf } from "./top-items";
import type { PlacedPart, TopLooks } from "./top-write";
import { type Entry, FIRST_DEFAULTS, type Plan } from "./types";

describe("the edit over the whole", () => {
    const MOVIE = { video: "/c/draft.mp4", width: 960, height: 540 };
    const entry = (id: string, extra: Partial<Entry> = {}): Entry => ({
        ...{ id, clipId: id, trim: null, note: null, transition: null, captions: null },
        ...extra,
    });
    const LENGTHS: Record<string, number> = { a: 40, b: 30, c: 20, d: 50, e: 35, f: 25 };
    /** Parts one after the other. `plays` says what of the clip plays; else all of it. */
    const placed = (ids: readonly string[], plays: Record<string, Array<[number, number]>> = {}): PlacedPart[] => {
        let at = 0;
        return ids.map((id) => {
            const stretches = plays[id] ?? [[0, LENGTHS[id]]];
            const length = stretches.reduce((sum, [from, to]) => sum + to - from, 0);
            const part = {
                ...{ entry: id, key: `${id}-key`, fromSec: at, toSec: at + length },
                plays: stretches.map(([fromSec, toSec]) => ({ fromSec, toSec, speed: 1 })),
                texts: [],
                ...{ title: `Clip ${id}`, lines: [`Streamer ${id}`, `Clip ${id}`] },
            };
            at += length;
            return part;
        });
    };
    const planWith = (entries: Entry[], extra: Partial<Plan> = {}): Plan => ({
        ...{ title: "Week", format: "16x9", entries, defaults: FIRST_DEFAULTS, loudness: { lufs: -14 } },
        ...{ intro: null, end: null, music: null, thumbnail: null, post: null, audience: null, clipMusic: "keep" },
        ...extra,
    });
    const looks: TopLooks = {
        notes: Object.fromEntries(["bar-plate", "strip"].flatMap((id) => [[id, libraryLook(id)]])) as TopLooks["notes"],
        transitions: Object.fromEntries(TRANSITIONS.map((row) => [row.id, row.look])),
    };
    const made = (plan: Plan, parts: PlacedPart[], more: Partial<TopRequest> = {}) =>
        planTop({ plan, parts, movie: MOVIE, kept: null, looks, ...more });
    /** What the next build finds: the edit as somebody left it, saved and read. */
    const left = (
        answer: TopAnswer,
        parts: PlacedPart[],
        change: (edit: EditProject) => EditProject = (edit) => edit
    ) => ({
        edit: editProjectSchema.parse(SafeJSON.parse(SafeJSON.stringify(change(answer.edit)))),
        ...{ parts, planned: answer.planned },
    });
    const six = ["a", "b", "c", "d", "e", "f"];
    const textAt = (edit: EditProject, id: string) => edit.texts?.find((text) => text.id === id);
    const free = (text: string, startSec: number, endSec: number) =>
        textNoteSchema.parse({ id: `t-${text}`, text, startUs: startSec * 1e6, endUs: endSec * 1e6 });
    const adding =
        (...texts: EditTextNote[]) =>
        (edit: EditProject) => ({ ...edit, texts: [...(edit.texts ?? []), ...texts] });

    test("six entries give six pieces, five joins, six chapter marks and six notes with their words", () => {
        const plan = planWith(
            six.map((id) => entry(id, id === "c" ? { transition: { look: "whip" } } : {})),
            {
                intro: { title: "The week", seconds: 3 },
                end: { text: "Bye", seconds: 4 },
                music: { file: "/m.mp3", volume: 0.2 },
            }
        );
        const { edit, planned, byHand, lost } = made(plan, placed(six));
        expect(edit.source).toMatchObject({ video: "/c/draft.mp4", durationUs: 200e6 });
        expect(edit.clips.map(({ id, fromUs, toUs: end }) => [id, fromUs / 1e6, end / 1e6])).toEqual([
            ...[
                ["plan-a", 0, 40],
                ["plan-b", 40, 70],
                ["plan-c", 70, 90],
                ["plan-d", 90, 140],
                ["plan-e", 140, 175],
            ],
            ["plan-f", 175, 200],
        ]);
        expect(transitionJoins(edit).map(({ clip, look }) => [clip, look])).toEqual([
            ...[
                ["plan-b", "crossfade"],
                ["plan-c", "whip"],
                ["plan-d", "crossfade"],
                ["plan-e", "crossfade"],
            ],
            ["plan-f", "crossfade"],
        ]);
        expect(edit.markers?.map(({ label, atUs }) => [label, atUs / 1e6])).toEqual([
            ...[
                ["Clip a", 0],
                ["Clip b", 40],
                ["Clip c", 70],
                ["Clip d", 90],
                ["Clip e", 140],
                ["Clip f", 175],
            ],
        ]);
        expect(edit.texts).toHaveLength(6);
        expect(textAt(edit, "plan-note-b")).toMatchObject({
            ...{ text: "Streamer b\nClip b", look: "bar-plate", startUs: 40.6e6, endUs: 45.6e6 },
        });
        expect([edit.cards, edit.audio.music?.volume]).toEqual([undefined, 0.2]);
        expect(formatOfAspect(edit.frame?.aspect)?.id).toBe("16x9");
        expect(Object.keys(planned)).toHaveLength(6 + 5 + 6 + 6 + 2 + 3);
        expect([byHand, lost]).toEqual([[], []]);
    });

    test("nothing that nobody touched is called changed, in any order of the clips", () => {
        const parts = placed(six);
        const first = made(planWith(six.map((id) => entry(id))), parts);
        const turned = ["f", "b", "a", "e", "c"];
        const next = made(planWith(turned.map((id) => entry(id))), placed(turned), { kept: left(first, parts) });
        expect(next).toMatchObject({ byHand: [], lost: [], touched: [] });
        // The same as a plan that was made like this from the start.
        const fresh = made(planWith(turned.map((id) => entry(id))), placed(turned));
        expect(next.edit).toEqual(fresh.edit);
        expect(next.planned).toEqual(fresh.planned);
    });

    test("a note that was moved by hand stays through a new plan, until it is given back", () => {
        const parts = placed(["a", "b", "c"]);
        const plan = planWith(["a", "b", "c"].map((id) => entry(id)));
        const kept = left(made(plan, parts), parts, (edit) => ({
            ...edit,
            texts: edit.texts?.map((text) =>
                text.id === "plan-note-b" ? { ...text, x: 0.7, startUs: text.startUs + 2e6 } : text
            ),
        }));
        const strip = { ...plan, defaults: { ...plan.defaults, note: { ...plan.defaults.note, style: "strip" } } };
        const next = made(strip, parts, { kept });
        expect(next.byHand).toEqual([{ item: "plan-note-b", entry: "b", say: "The note of Clip b" }]);
        expect(textAt(next.edit, "plan-note-b")).toMatchObject({ x: 0.7, startUs: 42.6e6, look: "bar-plate" });
        expect(textAt(next.edit, "plan-note-a")).toMatchObject({ look: "strip" });

        const turned = made(strip, placed(["b", "c", "a"]), { kept: left(next, parts) });
        expect(textAt(turned.edit, "plan-note-b")).toMatchObject({ x: 0.7, startUs: 2.6e6 });
        expect(turned.byHand).toHaveLength(1);

        const back = made(strip, parts, { kept: left(next, parts), reset: new Set(["plan-note-b"]) });
        expect(back.byHand).toEqual([]);
        expect(back.edit).toEqual(made(strip, parts).edit);
    });

    test("the intro and the end are pieces of the movie, with a transition from the one and to the other", () => {
        LENGTHS["card-intro"] = 3;
        LENGTHS["card-end"] = 4;
        const cards = { intro: { title: "The week", seconds: 3 }, end: { text: "Bye", seconds: 4 } };
        const plan = planWith([entry("a"), entry("b", { transition: { look: "whip" } })], cards);
        const parts = placed(["card-intro", "a", "b", "card-end"]);
        const { edit } = made(plan, parts);
        expect(edit.clips.map(({ id }) => id)).toEqual(["plan-card-intro", "plan-a", "plan-b", "plan-card-end"]);
        expect(transitionJoins(edit).map(({ clip, look }) => [clip, look])).toEqual([
            ...[
                ["plan-a", "crossfade"],
                ["plan-b", "whip"],
                ["plan-card-end", "crossfade"],
            ],
        ]);
        // The end belongs to the chapter before it, and no note stands on a card.
        expect(edit.markers?.map(({ label, atUs }) => [label, atUs / 1e6])).toEqual([
            ...[
                ["Clip card-intro", 0],
                ["Clip a", 3],
                ["Clip b", 43],
            ],
        ]);
        expect(edit.texts?.map(({ id }) => id)).toEqual(["plan-note-a", "plan-note-b"]);

        // The work on a clip stays with it when the intro goes, and a text on the end stays on the end.
        const kept = left(made(plan, parts), parts, adding(free("Look here", 10, 12), free("On the end", 74, 76)));
        const next = made({ ...plan, intro: null }, placed(["a", "b", "card-end"]), { kept });
        expect([next.byHand, next.lost]).toEqual([[], []]);
        expect(next.edit.texts?.slice(-2).map(({ text, startUs }) => [text, startUs / 1e6])).toEqual([
            ...[
                ["Look here", 7],
                ["On the end", 71],
            ],
        ]);

        // A build from before the cards were pieces wrote the ones of the editor. They go, and one of a person stays.
        const card = introCardSchema.parse({ title: "The week", seconds: 3 });
        const old = made(planWith([entry("a")]), placed(["a"]));
        const withCard = { ...left(old, placed(["a"])), edit: { ...old.edit, cards: { intro: card } } };
        const planned = { ...old.planned, "plan-intro": shaOf(card) };
        const again = (more: object) => made(planWith([entry("a")]), placed(["a"]), { kept: { ...withCard, ...more } });
        expect(again({ planned }).edit.cards).toBeUndefined();
        expect(again({}).edit.cards?.intro).toEqual(card);
    });

    test("a note and a transition that a person took out stay out", () => {
        const parts = placed(["a", "b", "c"]);
        const plan = planWith(["a", "b", "c"].map((id) => entry(id)));
        const kept = left(made(plan, parts), parts, (edit) => ({
            ...edit,
            texts: edit.texts?.filter(({ id }) => id !== "plan-note-c"),
            transitions: transitionsSchema.parse({
                ...edit.transitions,
                joins: { "plan-c": edit.transitions?.joins?.["plan-c"] },
            }),
        }));
        const next = made(plan, parts, { kept });
        expect(next.byHand.map(({ item }) => item).sort()).toEqual(["join-plan-b", "plan-note-c"]);
        expect(next.edit.texts).toHaveLength(2);
        expect(transitionJoins(next.edit).map(({ clip }) => clip)).toEqual(["plan-c"]);
        // And it is still his after one more build.
        expect(made(plan, parts, { kept: left(next, parts) }).byHand).toHaveLength(2);
    });

    test("an entry that is taken out takes its own note with it, and the work of a person on it is named", () => {
        const parts = placed(["a", "b", "c"]);
        const first = made(planWith(["a", "b", "c"].map((id) => entry(id))), parts);
        const two = planWith(["a", "c"].map((id) => entry(id)));
        const next = made(two, placed(["a", "c"]), { kept: left(first, parts) });
        expect([next.lost, next.edit.texts?.map(({ id }) => id)]).toEqual([[], ["plan-note-a", "plan-note-c"]]);

        const kept = left(
            first,
            parts,
            adding(free("Look here", 50, 55), free("Over both", 38, 44), free("Later", 72, 75))
        );
        const his = made(two, placed(["a", "c"]), { kept });
        expect(his.lost).toEqual(["the text “Look here”"]);
        expect(textAt(his.edit, "t-Later")).toMatchObject({ startUs: 42e6, endUs: 45e6 });
        expect(textAt(his.edit, "t-Over both")).toMatchObject({ startUs: 38e6, endUs: 40e6 });
    });

    test("a text over two clips ends with its own one when they are not neighbours any more", () => {
        const parts = placed(["a", "b", "c"]);
        const first = made(planWith(["a", "b", "c"].map((id) => entry(id))), parts);
        const kept = left(first, parts, adding(free("Over both", 38, 44)));
        const next = made(planWith(["b", "a", "c"].map((id) => entry(id))), placed(["b", "a", "c"]), { kept });
        expect(textAt(next.edit, "t-Over both")).toMatchObject({ startUs: 68e6, endUs: 70e6 });
        expect(next.touched).toEqual(["the text “Over both”"]);
    });

    test("what stands on a picture stays on it when the clip starts earlier or loses a part", () => {
        const before = placed(["a", "b"], { b: [[5, 30]] });
        const first = made(planWith(["a", "b"].map((id) => entry(id))), before);
        // At second 15 of the clip b, and at second 27 of it.
        const kept = left(first, before, adding(free("Fifteen", 50, 52), free("Late", 62, 64)));
        const earlier = made(planWith(["a", "b"].map((id) => entry(id))), placed(["a", "b"], { b: [[2, 30]] }), {
            kept,
        });
        expect(textAt(earlier.edit, "t-Fifteen")).toMatchObject({ startUs: 53e6, endUs: 55e6 });

        const cut = placed(["a", "b"], {
            b: [
                [5, 10],
                [13, 30],
            ],
        });
        const shorter = made(planWith(["a", "b"].map((id) => entry(id))), cut, { kept });
        expect(textAt(shorter.edit, "t-Fifteen")).toMatchObject({ startUs: 47e6, endUs: 49e6 });
        expect(textAt(shorter.edit, "t-Late")).toMatchObject({ startUs: 59e6, endUs: 61e6 });
        expect(shorter.lost).toEqual([]);

        const gone = made(planWith(["a", "b"].map((id) => entry(id))), placed(["a", "b"], { b: [[20, 30]] }), { kept });
        expect(gone.lost).toEqual(["the text “Fifteen”"]);
    });

    test("a cut in the whole stays, and the note starts with the first picture that plays", () => {
        const parts = placed(["a", "b", "c"]);
        const plan = planWith(["a", "b", "c"].map((id) => entry(id)));
        const kept = left(made(plan, parts), parts, (edit) => applyOp(edit, { op: "cut", from: 40, to: 50 }));
        const next = made(plan, placed(["b", "a", "c"]), { kept });
        expect(next.byHand.map(({ item }) => item)).toEqual(["plan-b"]);
        expect(outputDurationUs(next.edit)).toBe(80e6);
        expect(textAt(next.edit, "plan-note-b")).toMatchObject({ startUs: 10.6e6, endUs: 15.6e6 });
        expect(next.edit.markers?.map(({ atUs }) => atUs / 1e6)).toEqual([10, 30, 70]);
        expect(transitionJoins(next.edit)).toHaveLength(2);
        expect(next.edit.clips.map(({ fromUs, toUs: end }) => [fromUs / 1e6, end / 1e6])).toEqual([
            ...[
                [10, 30],
                [30, 70],
                [70, 90],
            ],
        ]);
    });

    test("another style of the same name in the edit is his, and a style that nobody uses goes", () => {
        const parts = placed(["a", "b"]);
        const plan = planWith(["a", "b"].map((id) => entry(id)));
        const kept = left(made(plan, parts), parts, (edit) => ({
            ...edit,
            looks: { "bar-plate": { ...edit.looks?.["bar-plate"], fill: { color: "#FF0000", angle: 90 } } as TextLook },
        }));
        const next = made(plan, parts, { kept });
        expect(next.byHand).toEqual([
            { item: "plan-look-bar-plate", entry: null, say: 'The style "bar-plate" of the notes' },
        ]);
        expect(next.edit.looks?.["bar-plate"].fill.color).toBe("#FF0000");
        const back = made(plan, parts, { kept: left(next, parts), reset: new Set(["plan-look-bar-plate"]) });
        expect(back.edit.looks?.["bar-plate"].fill.color).not.toBe("#FF0000");
        const none = planWith(
            ["a", "b"].map((id) => entry(id)),
            {
                defaults: { ...plan.defaults, note: { ...plan.defaults.note, style: "none" } },
            }
        );
        expect(made(none, parts, { kept }).edit).toMatchObject({ texts: [] });
        expect(made(none, parts, { kept }).edit.looks).toBeUndefined();
    });

    test("every note stands at the one height where it covers no caption, unless somebody chose its place", () => {
        const low = { fromSec: 0, toSec: 30, left: 0.2, right: 0.8, top: 0.8, bottom: 0.94 };
        const parts = placed(["a", "b", "c"]).map((part, index) => (index === 1 ? { ...part, texts: [low] } : part));
        const own = { ...FIRST_DEFAULTS.note, place: { x: 0.5, y: 0.2, align: "center" as const } };
        const { edit } = made(planWith([entry("a"), entry("b"), entry("c", { note: own })]), parts);
        const heights = edit.texts?.map(({ y }) => y) ?? [];
        expect(heights[0]).toBe(heights[1]);
        expect(heights[0]).toBeLessThan(0.76);
        expect(heights[0]).toBeGreaterThan(0.6);
        expect(textAt(edit, "plan-note-c")).toMatchObject({ x: 0.5, y: 0.2, block: { align: "center" } });
        // A note that somebody moved leaves the others where they are.
        const plan = planWith([entry("a"), entry("b")]);
        const two = parts.slice(0, 2);
        const kept = left(made(plan, two), two, (his) => ({
            ...his,
            texts: his.texts?.map((text) => (text.id === "plan-note-b" ? { ...text, y: 0.3 } : text)),
        }));
        expect(made(plan, two, { kept }).edit.texts?.map((text) => text.y)).toEqual([heights[0], 0.3]);
        // A caption that comes after the note has gone is in nobody's way.
        const later = parts.map((part) => ({ ...part, texts: [{ ...low, fromSec: 9 }] }));
        expect(textAt(made(planWith([entry("b")]), later.slice(1, 2)).edit, "plan-note-b")?.y).toBe(0.82);

        const captions = [4, 5, 6].map((at) =>
            textNoteSchema.parse({ id: `c${at}`, text: "word", startUs: at * 1e6, endUs: (at + 1) * 1e6, y: 0.9 })
        );
        const source = { video: "/c/movie.mp4", durationUs: 30e6, width: 1920, height: 1080 };
        const bands = textBands({ ...wholeProject(source), texts: captions }, formatNamed("16x9"));
        expect(bands).toMatchObject([{ fromSec: 4, toSec: 7 }]);
    });

    test("a plan that is ahead of the movie leaves the clips in it alone", () => {
        const parts = placed(["a", "b"]);
        const first = made(planWith(["a", "b"].map((id) => entry(id))), parts);
        const ahead = planWith([entry("c"), entry("a", { note: { ...FIRST_DEFAULTS.note, style: "strip" } })]);
        const next = made(ahead, parts, { kept: left(first, parts) });
        expect(next.byHand).toEqual([]);
        expect(next.edit.clips).toHaveLength(2);
        expect(textAt(next.edit, "plan-note-a")).toMatchObject({ look: "strip" });
        expect(textAt(next.edit, "plan-note-b")).toMatchObject({ look: "bar-plate" });
        expect(transitionJoins(next.edit)).toHaveLength(1);
    });
});

test("a text stands where its seconds play: a cut moves its end and a double speed halves it", () => {
    const source = { video: "/c/movie.mp4", durationUs: 30e6, width: 1920, height: 1080 };
    const text = textNoteSchema.parse({ id: "c", text: "word", startUs: 4e6, endUs: 10e6, y: 0.9 });
    const clips = [
        { id: "a", fromUs: 0, toUs: 5e6, speed: 1 },
        { id: "b", fromUs: 8e6, toUs: 30e6, speed: 2 },
    ];
    const bands = textBands({ ...wholeProject(source), clips, texts: [text] }, formatNamed("16x9"));
    expect(bands).toMatchObject([{ fromSec: 4, toSec: 6 }]);
});
