import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEdit } from "@app/recorder/lib/movie-client";
import { projectPathFor, readProject, wholeProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import { drawnTexts } from "./agent/checks/evidence";
import { setCaptions } from "./caption-choice";
import { type ClipInput, saveClip } from "./clip";
import { acceptProposals, dropProposals, proposeForMovie } from "./clip-proposals";
import { openClip, stepNames, undoStep } from "./clip-state";
import { switchEffect } from "./effect-settings";
import { type Fact, saveFacts } from "./facts";
import { hookIn } from "./hook";
import { addOps } from "./item-make";
import { itemsOf, removeItemOps, setOps, type Values } from "./items";
import { looseWords } from "./loose-words";
import { overlap, textBox } from "./place-text";
import type { Proposal } from "./proposals";
import { factsWith, HEAD, heads, of, SOURCE, speech, WEBCAM } from "./test-facts";
import { ChangedInEditor, change, planApart, planLook, planTune, TakenApart } from "./tune";

const laugh = (fromSec: number, toSec: number, score: number): Fact => ({
    kind: "sound",
    label: "laugh",
    fromSec,
    toSec,
    score,
});
const STREAM: Fact[] = [
    { kind: "webcam-box", fromSec: 0, toSec: 30, box: WEBCAM, score: 1 },
    ...heads(0, 30, () => HEAD, null),
    laugh(12, 13.4, 0.9),
    ...speech(5, "Tohle nejde. To přece nikdo nečekal, ani já ne."),
];

test("strong swear words are listed, also one that a site wrote with stars", () => {
    const words = ["tak", "kur*va", "vole", "kurva"].map((text, index) => ({
        fromSec: index,
        toSec: index + 0.5,
        text,
    }));
    const plays = [{ fromSec: 0, toSec: 9 }];
    expect(looseWords(words, { plays, language: "cs" }).swears.map(({ text }) => text)).toEqual(["kur*va", "kurva"]);
    expect(looseWords(words, { plays: [{ fromSec: 0, toSec: 1 }], language: "cs" }).swears).toEqual([]);
});

describe("the elements of a clip", () => {
    const home = process.env.GENESIS_TOOLS_HOME;
    let folder = "";
    let movie = "";

    beforeEach(() => {
        folder = mkdtempSync(join(tmpdir(), "clips-items-"));
        process.env.GENESIS_TOOLS_HOME = join(folder, "home");
        mkdirSync(process.env.GENESIS_TOOLS_HOME);
        movie = join(folder, "streamer-a.mp4");
        writeFileSync(movie, "");
        writeProject(projectPathFor(movie), wholeProject({ video: movie, durationUs: 30_000_000, ...SOURCE }));
        saveFacts({ ...factsWith(STREAM), movie });
        const clip: ClipInput = {
            version: 1,
            id: "streamer-a-1",
            title: "A long night",
            streamer: "streamer-a",
            language: "cs",
            movie,
            durationSec: 30,
            source: { site: "file", url: null, fromSec: 0, toSec: 30, startedAt: null, chat: null },
            candidateId: null,
            createdAt: "2026-01-02T10:00:00.000Z",
        };
        saveClip(clip);

        // These want the same moment as the zoom.
        for (const effect of ["instant-replay", "reaction-first", "three-hooks", "rewind"]) {
            switchEffect(effect, false);
        }
    });

    afterEach(() => {
        if (home === undefined) {
            delete process.env.GENESIS_TOOLS_HOME;
        } else {
            process.env.GENESIS_TOOLS_HOME = home;
        }

        rmSync(folder, { recursive: true, force: true });
    });

    const edit = () => readProject(projectPathFor(movie));
    const only = async (effect: string): Promise<Proposal> => of((await proposeForMovie(movie)).proposals, effect)[0];
    const items = async () => {
        const state = await openClip(movie);
        return itemsOf(state.edit, { file: state.file, canvas: state.input.context.canvas });
    };
    const accept = async (effect: string) => {
        const proposal = await only(effect);
        await acceptProposals(movie, [proposal.id]);
        return proposal;
    };

    test("the captions, the hook and the zoom are listed with their makers", async () => {
        const captions = await accept("acting-captions");
        const zoom = await accept("punch-in");
        await applyEdit(movie, [{ op: "text", from: 0, to: 3, text: "Mistr", x: 0.5, y: 0.2 }]);
        const list = await items();

        expect(list.find((item) => item.kind === "caption")?.by).toEqual({ who: "effect", proposal: captions.id });
        expect(list.find((item) => item.title === "Closer to the face")?.by).toEqual({
            who: "effect",
            proposal: zoom.id,
        });
        expect(list.find((item) => item.title === "Mistr")).toMatchObject({ kind: "text", by: { who: "you" } });
        expect(list.find((item) => item.title === "Mistr")?.box?.width).toBeGreaterThan(0);
        expect(itemsOf(edit(), { planned: { [list[0].id]: "hash" } })[0].by).toEqual({ who: "plan" });
    });

    test("an effect that was taken apart keeps its elements through a new scan and every switch", async () => {
        const layout = await accept("face-over-game");
        const layers = edit().layers;
        expect(layers?.media).toHaveLength(2);

        await change(movie, (state) => planApart(state, layout.id));
        const apart = await only("face-over-game");
        expect(apart).toMatchObject({ id: layout.id, state: "accepted", apart: true });
        const own = (await items()).filter((item) => item.kind === "layer");
        expect(own.map((item) => item.by)).toEqual([
            { who: "you", from: layout.id },
            { who: "you", from: layout.id },
        ]);

        await expect(change(movie, (state) => planTune(state, layout.id, {}, { replace: true }))).rejects.toThrow(
            TakenApart
        );
        await expect(change(movie, (state) => planLook(state, { layout: "whole" }))).rejects.toThrow(TakenApart);
        await expect(dropProposals(movie, [layout.id])).rejects.toThrow(TakenApart);
        await change(movie, (state) => planLook(state, { zooms: "none", mode: "wild" }));
        saveFacts({ ...factsWith(STREAM.filter((fact) => fact.kind !== "sound")), movie });
        await proposeForMovie(movie);
        expect(edit().layers).toEqual(layers);
        expect(await only("face-over-game")).toMatchObject({ apart: true, state: "accepted" });
    });

    test("one undo puts a taken-apart effect back together", async () => {
        const layout = await accept("face-over-game");
        await change(movie, (state) => planApart(state, layout.id));
        expect(stepNames(movie, edit()).undo).toContain("taken apart");
        await undoStep(movie);
        expect((await only("face-over-game")).apart).toBeUndefined();
    });

    test("a tune after a change by hand is refused, also of a value that the effect never wrote", async () => {
        const captions = await accept("acting-captions");
        const id = (await items()).find((item) => item.kind === "caption")?.id ?? "";
        await applyEdit(movie, [{ op: "setText", id, behind: "person" }]);
        const before = edit().texts;

        expect(await only("acting-captions")).toMatchObject({ changedInEditor: true });
        await expect(
            change(movie, (state) => planTune(state, captions.id, { place: { x: 0.4, y: 0.4 } }))
        ).rejects.toThrow(ChangedInEditor);
        await expect(setCaptions(movie, { styleId: "karaoke" })).rejects.toThrow(ChangedInEditor);
        expect(edit().texts).toEqual(before);
        await setCaptions(movie, { styleId: "karaoke" }, "clip", true);
        expect((await only("acting-captions")).changedInEditor).toBeUndefined();
    });

    test("an element takes only the values that the editor has for its kind", async () => {
        await accept("punch-in");
        const layer = (await items()).find((item) => item.kind === "layer");

        if (!layer) {
            throw new Error("the zoom put no layer into the clip");
        }

        expect(setOps(layer, { opacity: 0.5, from: 11 }, edit())).toMatchObject([
            { op: "retime", id: layer.id, from: 11 },
            { op: "layer", id: layer.id, opacity: 0.5 },
        ]);
        expect(() => setOps(layer, { colour: "red" }, edit())).toThrow("The editor cannot take this");
    });

    test("a plate with a name over the first seconds is no hook", async () => {
        await applyEdit(movie, [
            { op: "text", from: 0, to: 4, text: "Alice Novak\nstreamer-a", x: 0.4, y: 0.8, look: "bar-plate" },
        ]);
        expect(hookIn(readProject(projectPathFor(movie)), [])).toBeNull();
        await applyEdit(movie, [{ op: "text", from: 0, to: 3, text: "Nobody saw it", x: 0.5, y: 0.5 }]);
        expect(hookIn(readProject(projectPathFor(movie)), [])?.text).toBe("Nobody saw it");
    });

    test("a text that nobody gave a height stands over the captions and not on them", async () => {
        const plain = readProject(projectPathFor(movie));
        const heightIn = (edit: typeof plain, values: Values = {}) =>
            addOps(edit, { kind: "text", atSec: 2, values: { text: "Your text", ...values } }).ops.at(-1);
        expect(heightIn(plain)).toMatchObject({ op: "text", y: 0.7 });
        await applyEdit(movie, [{ op: "text", from: 3, to: 6, text: "What he says here", x: 0.5, y: 0.72 }]);
        const spoken = readProject(projectPathFor(movie));
        const [words] = drawnTexts(spoken).slice(-1);
        const made = heightIn(spoken);

        if (made?.op !== "text" || !words) {
            throw new Error("no text was made");
        }

        const box = textBox(made, { x: made.x ?? 0.5, y: made.y ?? 0.5 });
        expect(overlap(box, words.box)).toBe(false);
        expect(box.y).toBeLessThan(words.box.y);
        expect(box.y).toBeGreaterThan(0.5);
        // A height that somebody named is kept, and a text that nobody sees at that time takes no room.
        expect(heightIn(spoken, { y: 0.72 })).toMatchObject({ y: 0.72 });
        expect(addOps(spoken, { kind: "text", atSec: 10, values: { text: "Later" } }).ops[0]).toMatchObject({ y: 0.7 });
        // Times in the values count, not the second that the text was asked at.
        const moved = addOps(spoken, { kind: "text", atSec: 10, values: { text: "Your text", from: 3, to: 6 } });
        expect(moved.ops[0]).not.toMatchObject({ y: 0.7 });
    });

    test("a text with a look takes the room that its look draws", async () => {
        await applyEdit(movie, [{ op: "text", from: 0, to: 4, text: "Alice Novak", x: 0.5, y: 0.5 }]);
        const [bare] = drawnTexts(readProject(projectPathFor(movie))).slice(-1);
        await applyEdit(movie, [
            { op: "text", from: 5, to: 9, text: "Alice Novak", x: 0.5, y: 0.5, look: "bar-plate" },
        ]);
        const [looked] = drawnTexts(readProject(projectPathFor(movie))).slice(-1);

        expect(looked?.box).not.toEqual(bare?.box);
    });

    test("a zoom by hand goes into the finished picture when layers lie over the stream", () => {
        const plain = readProject(projectPathFor(movie));
        const zoomIn = (edit: typeof plain) => addOps(edit, { kind: "zoom", atSec: 2, values: {} }).ops[0];
        expect(zoomIn(plain)).not.toHaveProperty("target");
        const layer = {
            id: "l1",
            kind: "video" as const,
            file: movie,
            source: "movie" as const,
            startUs: 0,
            endUs: 30_000_000,
            x: 0.5,
            y: 0.5,
            width: 1,
            opacity: 1,
            hidden: false,
            name: "Game",
            videoStartMs: 0,
            videoSound: false,
            loop: false,
        };
        expect(zoomIn({ ...plain, layers: { media: [layer], order: ["l1"] } })).toMatchObject({ target: "canvas" });
    });

    test("a voice is as long as it plays, over a cut too, and music lies under the whole clip", () => {
        const base = wholeProject({ video: movie, durationUs: 30_000_000, ...SOURCE });
        const [clip] = base.clips;
        const part = (id: string, fromSec: number, toSec: number, speed = 1) => ({
            ...{ ...clip, id, fromUs: fromSec * 1_000_000, toUs: toSec * 1_000_000, speed },
        });
        const audio = {
            ...base.audio,
            voiceovers: [{ id: "v1", file: "/said.mp3", atUs: 8_000_000, durationUs: 5_000_000, volume: 1 }],
            music: { file: "/night chase.mp3", volume: 0.25, duck: 0.6, fadeMs: 1500 },
        };
        const spans = (edit: typeof base) =>
            itemsOf(edit)
                .filter(({ kind }) => kind === "voiceover" || kind === "music")
                .map(({ title, fromSec, toSec }) => [title, fromSec, toSec]);
        const whole = { ...base, audio };
        expect(spans(whole)).toEqual([
            ["night chase", 0, 30],
            ["said.mp3", 8, 13],
        ]);
        // Music that plays once ends with its file. The list gets that length, because the edit does not have it.
        const once = { ...whole, audio: { ...audio, music: { ...audio.music, loop: false } } };
        const [bar] = itemsOf(once, { musicUs: 2_000_000 }).filter(({ kind }) => kind === "music");
        expect([bar.fromSec, bar.toSec]).toEqual([0, 2]);
        const [long] = itemsOf(once, { musicUs: 90_000_000 }).filter(({ kind }) => kind === "music");
        expect([long.fromSec, long.toSec]).toEqual([0, 30]);

        // Two seconds play before the cut, one second of it at double speed after it, and the rest until the end.
        const cut = { ...whole, clips: [part("a", 2, 10), part("b", 20, 22, 2), part("c", 25, 26)] };
        expect(spans(cut)).toEqual([
            ["night chase", 2, 26],
            ["said.mp3", 8, 26],
        ]);
        const [music] = itemsOf(whole).filter(({ kind }) => kind === "music");
        expect(removeItemOps(music)).toEqual([{ op: "music", enabled: false }]);
    });

    test("a text takes a whole look for itself, and the style that it came from makes it a note", async () => {
        await applyEdit(movie, [
            { op: "text", from: 1, to: 3, text: "Alice", look: "bar-plate" },
            { op: "text", from: 4, to: 6, text: "Bob", look: "bar-plate" },
        ]);
        const [alice] = (await items()).filter((item) => item.kind === "text");
        const look = {
            ...edit().looks?.["bar-plate"],
            fill: { color: "#FF0000" },
            from: { style: "bar-plate", revision: 1 },
        };
        await applyEdit(movie, setOps(alice, { look }, edit()));
        await applyEdit(movie, setOps(alice, { look: { ...look, fill: { color: "#00FF00" } } }, edit()));

        expect(Object.keys(edit().looks ?? {}).sort()).toEqual(["bar-plate", "own-1"]);
        expect(edit().looks?.["own-1"]?.fill.color).toBe("#00FF00");
        expect((await items()).filter((item) => item.kind === "text").map((item) => item.look)).toEqual([
            "bar-plate",
            "bar-plate",
        ]);
    });
});
