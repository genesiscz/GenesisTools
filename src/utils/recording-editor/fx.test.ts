import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { describeFx, transitionJoins } from "./fx";
import {
    applyOp,
    boundaryWindows,
    cutRange,
    describeProject,
    type EditProject,
    editOpSchema,
    editProjectSchema,
    savedProjectSchema,
    wholeProject,
} from "./project";
import { transcriptSegmentSchema } from "./transcript-cuts";
import { keptLooks, lookOf } from "./transition-data";
import { sidesAt, transitionCases } from "./transition-sides";
import { TRANSITIONS, type TransitionLook, transitionRow } from "./transitions";
import { transitionLookSchema } from "./transitions/types";

const source = { video: "/movies/demo.mp4", durationUs: 20_000_000, width: 1920, height: 1080 };

/** Three clips: a cut at 5 s (source jumps 5 to 8) and a split at 12 s (no join). */
function cutProject(): EditProject {
    return editProjectSchema.parse({
        ...wholeProject(source),
        clips: [
            { id: "c1", fromUs: 0, toUs: 5_000_000 },
            { id: "c2", fromUs: 8_000_000, toUs: 12_000_000 },
            { id: "c3", fromUs: 12_000_000, toUs: 20_000_000, speed: 2 },
        ],
    });
}

function libraryLook(id: string): TransitionLook {
    const row = transitionRow(id);

    if (!row) {
        throw new Error(`no transition ${id}`);
    }

    return row.look;
}

describe("transitions", () => {
    test("an edit without them has a hard cut at every join, and a split joins nothing", () => {
        expect(transitionJoins(cutProject())).toEqual([
            { clip: "c2", atUs: 5_000_000, kind: "none", look: "cut", ms: 300, halfUs: 0, own: false },
        ]);
        expect(editProjectSchema.parse(wholeProject(source)).transitions).toBeUndefined();
    });

    test("the default applies to every join; one join keeps its own until it is given the default back", () => {
        let project = applyOp(cutProject(), { op: "transition", kind: "crossfade" });
        expect(project.transitions?.default).toEqual({ look: "crossfade", kind: "crossfade", ms: 300 });
        project = applyOp(project, { op: "transition", clip: "c2", kind: "blur", ms: 600 });
        expect(describeProject(project, "/p/edit.json").transitions.joins).toEqual([
            { clip: "c2", at: 5, kind: "blur", look: "blur", ms: 600, playsMs: 600, own: true },
        ]);
        project = applyOp(project, { op: "transition", clip: "c2", kind: "default" });
        expect(project.transitions).toEqual({
            default: { look: "crossfade", kind: "crossfade", ms: 300 },
            looks: { crossfade: libraryLook("crossfade") },
        });
    });

    test("sound cut is kept through later changes, and fade takes it out of the edit again", () => {
        let project = applyOp(cutProject(), { op: "transition", kind: "crossfade", sound: "cut" });
        project = applyOp(project, { op: "transition", ms: 500 });
        expect(project.transitions?.default).toEqual({ look: "crossfade", kind: "crossfade", ms: 500, sound: "cut" });
        expect(describeProject(project, "/p/edit.json").transitions.joins[0].sound).toBe("cut");
        project = applyOp(project, { op: "transition", sound: "fade" });
        expect(project.transitions?.default).toEqual({ look: "crossfade", kind: "crossfade", ms: 500 });
        expect(() => editOpSchema.parse({ op: "transition", sound: "dip" })).toThrow();
    });

    test("the piece after cut words starts at once, and only an explicit fade on that join crosses it", () => {
        const transcript = transcriptSegmentSchema.array().parse([{ start: 3, end: 4, text: "damn", words: [] }]);
        const joinSounds = (edit: EditProject) => transitionJoins(edit).map((join) => join.sound);
        let project = applyOp(wholeProject(source), { op: "cutWords", at: 3.5, words: "damn" }, { transcript });
        project = applyOp(project, { op: "cut", from: 14, to: 15 });
        expect(project.clips.map((clip) => clip.joinSound)).toEqual([undefined, "cut", undefined]);
        const marked = project.clips[1].id;

        project = applyOp(project, { op: "transition", kind: "crossfade" });
        expect(joinSounds(project)).toEqual(["cut", undefined]);

        project = applyOp(project, { op: "transition", clip: marked, sound: "fade" });
        expect(project.transitions?.joins?.[marked]?.sound).toBe("fade");
        expect(joinSounds(project)).toEqual([undefined, undefined]);
        project = applyOp(project, { op: "transition", clip: marked, ms: 300 });
        expect(project.transitions?.joins?.[marked]?.sound).toBe("fade");
        project = applyOp(project, { op: "transition", sound: "fade" });
        expect(project.transitions?.default.sound).toBeUndefined();

        project = applyOp(project, { op: "transition", clip: marked, kind: "default" });
        project = applyOp(project, { op: "split", at: 6 });
        expect(project.clips.map((clip) => clip.joinSound)).toEqual([undefined, "cut", undefined, undefined]);
        project = applyOp(project, { op: "trim", clip: marked, from: 4.5 });
        expect(project.clips[1].joinSound).toBe("cut");
        const again = applyOp(project, { op: "reset", clips: project.clips.map(({ id: _id, ...clip }) => clip) });
        expect(again.clips.map((clip) => clip.joinSound)).toEqual([undefined, "cut", undefined, undefined]);
        // The gap closed again: the piece before goes straight on, so that is no join.
        project = applyOp(project, { op: "trim", clip: project.clips[0].id, to: 4.5 });
        expect(joinSounds(project)).toEqual([undefined]);
    });

    test("a word cut that takes the end of a piece marks the next one, a time cut marks none", () => {
        const marks = (edit: EditProject) => edit.clips.map((clip) => clip.joinSound);
        expect(marks(cutRange(cutProject(), 4_000_000, 5_000_000, { words: true }))).toEqual([
            undefined,
            "cut",
            undefined,
        ]);
        expect(marks(cutRange(cutProject(), 8_000_000, 12_000_000, { words: true }))).toEqual([undefined, "cut"]);
        expect(marks(cutRange(cutProject(), 4_000_000, 5_000_000))).toEqual([undefined, undefined, undefined]);
        expect(cutProject().clips.some((clip) => "joinSound" in clip)).toBe(false);
    });

    test("the first piece and a default without a kind are refused with what to give", () => {
        expect(() => applyOp(cutProject(), { op: "transition", clip: "c1", kind: "zoom" })).toThrow(
            /pieces after the first: c2, c3/
        );
        expect(() => applyOp(cutProject(), { op: "transition", kind: "default" })).toThrow(/give clip/);
        expect(() => editOpSchema.parse({ op: "transition", kind: "wipe" })).toThrow();
    });

    // Regression test: unified review 2026-11-08 ED-join-override-lost.
    test("a cut at the head of a join's clip keeps the join's own transition, and a stale key can be dropped", () => {
        let project = applyOp(cutProject(), { op: "transition", clip: "c2", kind: "crossfade", ms: 800 });
        project = applyOp(project, { op: "cut", from: 8, to: 8.5 });
        expect(transitionJoins(project)).toEqual([
            { clip: "c2", atUs: 5_000_000, kind: "crossfade", look: "crossfade", ms: 800, halfUs: 400_000, own: true },
        ]);
        const stale = editProjectSchema.parse({
            ...cutProject(),
            transitions: { default: { kind: "none", ms: 300 }, joins: { c9: { kind: "blur", ms: 600 } } },
        });
        expect(applyOp(stale, { op: "transition", clip: "c9", kind: "default" }).transitions).toEqual({
            default: { kind: "none", ms: 300 },
        });
    });

    test("a piece that goes on from the one before plays a transition only with its own", () => {
        const two = editProjectSchema.parse({
            ...wholeProject(source),
            clips: [
                { id: "c1", fromUs: 0, toUs: 5_000_000 },
                { id: "c2", fromUs: 5_000_000, toUs: 9_000_000 },
            ],
        });
        const withDefault = applyOp(two, { op: "transition", look: "crossfade" });
        expect(transitionJoins(withDefault)).toEqual([]);
        const own = applyOp(two, { op: "transition", clip: "c2", look: "whip" });
        expect(transitionJoins(own)).toEqual([
            { clip: "c2", atUs: 5_000_000, kind: "crossfade", look: "whip", ms: 420, halfUs: 210_000, own: true },
        ]);
        expect(applyOp(own, { op: "transition", clip: "c2", kind: "default" }).transitions?.joins).toBeUndefined();
    });

    test("an edit saved with a kind plays the look of that name, and a second load changes nothing", () => {
        const old = {
            ...cutProject(),
            transitions: { default: { kind: "crossfade", ms: 600 }, joins: { c9: { kind: "none", ms: 300 } } },
        };
        const loaded = savedProjectSchema.parse(old);
        expect(loaded.transitions).toEqual({
            default: { kind: "crossfade", look: "crossfade", ms: 600 },
            joins: { c9: { kind: "none", look: "cut", ms: 300 } },
            looks: { crossfade: libraryLook("crossfade") },
        });
        expect(savedProjectSchema.parse(SafeJSON.parse(SafeJSON.stringify(loaded), { strict: true }))).toEqual(loaded);
        expect(transitionJoins(loaded).map((join) => [join.look, join.halfUs])).toEqual([["crossfade", 300_000]]);
    });

    test("a look by name brings its own length, a given length wins, and an edit keeps only the looks it plays", () => {
        let project = applyOp(cutProject(), { op: "transition", look: "whip" });
        expect(project.transitions?.default).toEqual({ look: "whip", kind: "crossfade", ms: 420 });
        expect(Object.keys(project.transitions?.looks ?? {})).toEqual(["whip"]);
        project = applyOp(project, { op: "transition", look: "dip-black", ms: 900 });
        expect(project.transitions?.default.ms).toBe(900);
        expect(Object.keys(project.transitions?.looks ?? {})).toEqual(["dip-black"]);
        project = applyOp(project, { op: "transition", look: "cut" });
        expect(project.transitions?.looks).toBeUndefined();
        expect(transitionJoins(project).map((join) => join.halfUs)).toEqual([0]);
        expect(() => applyOp(cutProject(), { op: "transition", look: "swirl" })).toThrow(/looks: cut, crossfade/);
    });

    test("a copy that switches a library look off stays", () => {
        const from = { style: "crossfade", revision: 1 };
        const off = { ...transitionRow("crossfade")?.look, ms: 0, from } as TransitionLook;
        const edit = applyOp(cutProject(), { op: "transition", look: off });
        expect(Object.values(edit.transitions?.looks ?? {}).map((look) => look.ms)).toEqual([0]);
        const kept = keptLooks({ default: { look: "crossfade", ms: 300 }, looks: { crossfade: off } });
        expect(kept.looks?.crossfade?.ms).toBe(0);
    });

    test("a look named like a member of every object is no look", () => {
        const transitions = { default: { look: "constructor", ms: 300 }, looks: {} };
        expect(lookOf(transitions, "constructor")).toBeUndefined();
        expect(keptLooks(transitions).looks).toBeUndefined();
        const withLooks = applyOp(cutProject(), { op: "transition", look: "whip" });
        expect(() => applyOp(withLooks, { op: "transition", look: "constructor" })).toThrow(/no transition look/);
    });

    test("a whole look of its own is kept beside a library look of the same name", () => {
        const slide = libraryLook("slide");
        const own = { ...slide, ms: 800, from: { style: "slide", revision: 3 } };
        let project = applyOp(cutProject(), { op: "transition", look: "slide" });
        project = applyOp(project, { op: "transition", clip: "c2", look: own });
        expect(project.transitions?.joins?.c2).toEqual({ look: "slide-2", kind: "crossfade", ms: 800 });
        expect(project.transitions?.looks?.["slide-2"]).toEqual(own);
        expect(project.transitions?.looks?.slide).toEqual(slide);
    });
});

/** a [0, 5 s], b [8, 8.3 s] and c [10, 20 s]: two joins, both next to the 0.3 s clip b. */
function shortMiddle(withB = true): EditProject {
    return editProjectSchema.parse({
        ...wholeProject(source),
        clips: [
            { id: "a", fromUs: 0, toUs: 5_000_000 },
            ...(withB ? [{ id: "b", fromUs: 8_000_000, toUs: 8_300_000 }] : []),
            { id: "c", fromUs: 10_000_000, toUs: 20_000_000 },
        ],
        transitions: { default: { kind: "crossfade", ms: 1000 } },
    });
}

describe("a transition next to a short clip", () => {
    test("a join's transition plays at most half of each neighbouring clip, as the renderer draws it", () => {
        const project = shortMiddle();
        expect(transitionJoins(project).map((join) => [join.clip, join.atUs, join.halfUs])).toEqual([
            ["b", 5_000_000, 150_000],
            ["c", 5_300_000, 150_000],
        ]);
        expect(describeFx(project).transitions.joins).toEqual([
            { clip: "b", at: 5, kind: "crossfade", look: "crossfade", ms: 1000, playsMs: 300, shortened: true },
            { clip: "c", at: 5.3, kind: "crossfade", look: "crossfade", ms: 1000, playsMs: 300, shortened: true },
        ]);
        // Two long neighbours play the whole length.
        const long = shortMiddle(false);
        expect(transitionJoins(long).map((join) => join.halfUs)).toEqual([500_000]);
        expect(describeFx(long).transitions.joins).toEqual([
            { clip: "c", at: 5, kind: "crossfade", look: "crossfade", ms: 1000, playsMs: 1000 },
        ]);
    });

    test("a hard cut plays no transition, and a sped-up clip's half is half of its output length", () => {
        const cut = editProjectSchema.parse({ ...shortMiddle(), transitions: { default: { kind: "none", ms: 300 } } });
        expect(transitionJoins(cut).map((join) => join.halfUs)).toEqual([0, 0]);
        expect(describeFx(cut).transitions.joins.map((join) => [join.ms, join.playsMs, "shortened" in join])).toEqual([
            [300, 0, false],
            [300, 0, false],
        ]);
        // b at 2x plays 0.15 s, so each join holds 75 ms on b's side.
        const fast = editProjectSchema.parse({
            ...shortMiddle(),
            clips: shortMiddle().clips.map((clip) => (clip.id === "b" ? { ...clip, speed: 2 } : clip)),
        });
        expect(transitionJoins(fast).map((join) => [join.atUs, join.halfUs])).toEqual([
            [5_000_000, 75_000],
            [5_150_000, 75_000],
        ]);
    });

    test("verifyHidden reads the frames of the transition that plays, not of the length asked", () => {
        expect(boundaryWindows(shortMiddle(), { aroundUs: 0 })).toEqual([[4_850_000, 5_450_000]]);
        expect(boundaryWindows(shortMiddle(false), { aroundUs: 0 })).toEqual([[4_500_000, 5_500_000]]);
        const cut = editProjectSchema.parse({ ...shortMiddle(), transitions: { default: { kind: "none", ms: 300 } } });
        expect(boundaryWindows(cut)).toEqual([[4_800_000, 5_500_000]]);
    });
});

describe("what the two sides of a transition draw", () => {
    test("the shared cases are the values the rows give now", () => {
        const stored = SafeJSON.parse(readFileSync(join(import.meta.dir, "transitions.cases.json"), "utf8"), {
            strict: true,
        });
        expect(stored).toEqual(SafeJSON.parse(SafeJSON.stringify(transitionCases()), { strict: true }));
    });

    test("a bell never swings past what its number can be", () => {
        const look = transitionLookSchema.parse({
            ms: 600,
            out: { blur: [0, 0, 0.3], opacity: [1, 1, 0], scale: [0.05, 0.05, 4] },
        });
        const { out } = sidesAt(look, 0.25);

        expect(out.blur).toBe(0);
        expect(out.opacity).toBe(1);
        expect(out.scale).toBe(0.05);
    });

    test("a colour stays at most four fifths of the look's length", () => {
        const look = transitionLookSchema.parse({
            ms: 1000,
            ease: "linear",
            out: { opacity: [1, 0] },
            through: { color: "#000000", holdMs: 900 },
        });

        expect(sidesAt(look, 0.05).out.opacity).toBeCloseTo(0.5, 6);
    });

    test("no row leaves a part of the frame empty, unless it goes through a colour", () => {
        for (const row of TRANSITIONS.filter((row) => !row.look.through)) {
            for (let step = 0; step <= 100; step++) {
                const sides = sidesAt(row.look, step / 100);
                // Each side covers [shift, shift + 1] of the width, and its scale widens that about its middle.
                const spans = [sides.out, sides.in]
                    .filter((side) => side.opacity > 0)
                    .map((side) => [
                        side.shiftX + 0.5 - Math.max(1, side.scale) / 2,
                        side.shiftX + 0.5 + Math.max(1, side.scale) / 2,
                    ])
                    .sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
                let covered = 0;

                for (const [from = 0, to = 0] of spans) {
                    if (from <= covered + 1e-9) {
                        covered = Math.max(covered, to);
                    }
                }

                expect([row.id, step, covered >= 1 - 1e-9]).toEqual([row.id, step, true]);
            }
        }
    });

    test("a three value range peaks at the join, and through keeps the sides apart", () => {
        const blur = libraryLook("blur");
        const dip = libraryLook("dip-black");

        expect(sidesAt(blur, 0.5).out.blur).toBeCloseTo(0.018, 9);
        expect(sidesAt(blur, 0).out.blur).toBeCloseTo(0, 9);
        expect([sidesAt(dip, 0.5).out.opacity, sidesAt(dip, 0.5).in.opacity]).toEqual([0, 0]);
    });
});

describe("lens", () => {
    test("a lens follows the cursor unless placed, and setLens and unlens find it by id", () => {
        const facts = { generatedIds: [] as string[] };
        let project = applyOp(cutProject(), { op: "lens", from: 1, to: 3, magnification: 3 }, facts);
        const id = facts.generatedIds[0];
        expect(project.lens?.items).toEqual([
            {
                id,
                startUs: 1_000_000,
                endUs: 3_000_000,
                radius: 0.12,
                magnification: 3,
                follow: true,
                x: 0.5,
                y: 0.5,
                ring: "#FFFFFF",
            },
        ]);
        project = applyOp(project, { op: "setLens", id, at: { x: 0.2, y: 0.8 }, radius: 0.2, ring: "#ff0000" });
        expect(project.lens?.items[0]).toMatchObject({ follow: false, x: 0.2, y: 0.8, radius: 0.2, ring: "#FF0000" });
        expect(describeProject(project, "/p/edit.json").lenses[0]).toMatchObject({ id, from: 1, to: 3, follow: false });
        expect(applyOp(project, { op: "unlens", id }).lens).toBeUndefined();
        expect(() => applyOp(project, { op: "unlens", id: "l404" })).toThrow(`no lens l404; lenses: ${id}`);
    });

    test("a lens op may name its id, so the window's id is the service's; a taken or malformed id is refused", () => {
        const project = applyOp(cutProject(), { op: "lens", id: "lwindow1", from: 1, to: 3 });
        expect(project.lens?.items.map((lens) => lens.id)).toEqual(["lwindow1"]);
        expect(applyOp(project, { op: "setLens", id: "lwindow1", radius: 0.2 }).lens?.items[0].radius).toBe(0.2);
        expect(() => applyOp(project, { op: "lens", id: "lwindow1", from: 4, to: 5 })).toThrow(
            "a lens lwindow1 exists already; lenses: lwindow1"
        );
        expect(() => editOpSchema.parse({ op: "lens", id: "", from: 1, to: 2 })).toThrow();
        expect(() => editOpSchema.parse({ op: "lens", id: "l 1", from: 1, to: 2 })).toThrow();
        expect(() => editOpSchema.parse({ op: "lens", id: "l".repeat(41), from: 1, to: 2 })).toThrow();
        // An op that skipped the schema (a Movie of movies.demo()) is refused the same way.
        expect(() => applyOp(cutProject(), { op: "lens", id: "", from: 1, to: 2 })).toThrow(/a lens id is 1 to 40/);
        expect(() => applyOp(cutProject(), { op: "lens", id: "l 1", from: 1, to: 2 })).toThrow(/a lens id is 1 to 40/);
        const facts = { generatedIds: [] as string[] };
        const made = applyOp(project, { op: "lens", from: 4, to: 5 }, facts);
        expect(made.lens?.items).toHaveLength(2);
        expect(made.lens?.items[1].id).not.toBe("lwindow1");
    });

    test("a lens past the end or shorter than 0.1 s is refused", () => {
        expect(() => applyOp(cutProject(), { op: "lens", from: 25, to: 26 })).toThrow(/past the end/);
        expect(() => applyOp(cutProject(), { op: "lens", from: 2, to: 2.05 })).toThrow(/at least 0.1 s/);
        expect(() => editOpSchema.parse({ op: "lens", from: 1, to: 2, magnification: 6 })).toThrow();
    });
});

describe("tilt", () => {
    test("tilt takes the defaults, merges a change, and enabled: false takes it away", () => {
        let project = applyOp(cutProject(), { op: "tilt" });
        expect(project.tilt).toEqual({
            strength: 0.5,
            drift: true,
            tiltIn: true,
            tiltOut: true,
            inMs: 1200,
            outMs: 1200,
        });
        project = applyOp(project, { op: "tilt", strength: 0.8, tiltOut: false });
        expect(project.tilt).toMatchObject({ strength: 0.8, tiltOut: false, tiltIn: true });
        expect(describeProject(project, "/p/edit.json").tilt).toMatchObject({ strength: 0.8 });
        expect(applyOp(project, { op: "tilt", enabled: false }).tilt).toBeUndefined();
    });
});
