import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEdit, redoLastEdit, undoLastEdit } from "@app/recorder/lib/movie-client";
import { projectPathFor, readProject, wholeProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import { z } from "zod";
import { planCaptions, setCaptions } from "./caption-choice";
import { exampleFor, phraseFor, planStylePreview } from "./caption-preview";
import { captionStyles } from "./caption-style";
import { captionsAfterCut } from "./captions-after-cut";
import { type ClipInput, readClip, saveClip } from "./clip";
import { acceptProposals, dropProposals, proposeForMovie } from "./clip-proposals";
import { clipStepNames, nameStep, openClip, redoStep, stepNames, undoStep } from "./clip-state";
import {
    all,
    any,
    type Condition,
    defineFact,
    itHappened,
    itIsHim,
    layout,
    near,
    not,
    reaction,
    type Scene,
    signal,
    word,
} from "./conditions";
import { propose } from "./director";
import { effectFit } from "./effect-fit";
import { changeByFlags, changeEffects, effectRows } from "./effect-rows";
import { setComes, switchEffect } from "./effect-settings";
import { explain } from "./explain";
import { type Fact, factsOf, saveFacts } from "./facts";
import { hookIn } from "./hook";
import { planHook } from "./hook-plan";
import { STRONG } from "./modes";
import { checkValues, defineParams, lineSchema, resolveValues } from "./params";
import { changePieces, cutOps } from "./pieces";
import { overlap, takenBy } from "./place-text";
import { worthTaking } from "./prepare/taste";
import type { Proposal } from "./proposals";
import { changeScenes, followFacts } from "./scenes/change";
import { LAYOUTS } from "./scenes/layouts";
import { shownLayouts, shownScenes } from "./scenes/shown";
import { shownLook } from "./service/tune-handlers";
import { saveChosen } from "./taste";
import { crash } from "./test-cases";
import { closeness, contextWith, factsWith, HEAD, heads, of, SOURCE, speech, WEBCAM } from "./test-facts";
import { ChangedInEditor, change, planAdd, planLook, planScenes, planSeen, planTune, planWhen, tryWhen } from "./tune";
import { answerWebcam } from "./webcam";

const laugh = (fromSec: number, toSec: number, score: number, label: "laugh" | "shout" = "laugh"): Fact => ({
    kind: "sound",
    label,
    fromSec,
    toSec,
    score,
});
const silence: Fact = { kind: "loudness", atSec: 1, z: 0 };
const read =
    (numbers: Record<string, number> = {}) =>
    (id: string) =>
        numbers[id] ?? STRONG.normal;
const sceneWith = (...facts: Fact[]): Scene => ({ facts: factsWith(facts), context: contextWith() });
const whyNot = (condition: Condition, scene: Scene, numbers = {}) => condition.find(scene, read(numbers)).why;

describe("a condition", () => {
    test("names the strongest signal when none is strong enough, and the longest when none lasts", () => {
        const scene = sceneWith(laugh(4, 5, 0.4), laugh(12, 12.6, 0.3));
        expect(whyNot(signal("laugh"), scene)).toBe("the strongest laugh has 40% and it needs 45%");
        expect(whyNot(signal("laugh").over(0.2).lasting(2), scene, { "laugh-over": 0.2, "laugh-lasting": 2 })).toBe(
            "the longest laugh lasts 1 s and it needs 2 s"
        );
        expect(whyNot(signal("shout"), scene)).toBe("nobody shouts");
    });

    test("all, any, not and near agree on where a moment is", () => {
        const scene = sceneWith(laugh(4, 5, 0.9), laugh(20, 21, 0.8), laugh(5.2, 6, 0.7, "shout"));
        const at = (condition: Condition) => condition.find(scene, read()).moments.map((moment) => moment.fromSec);
        expect(at(all(signal("laugh"), signal("shout")))).toEqual([4]);
        expect(at(any(signal("laugh"), signal("shout")))).toEqual([4, 20]);
        expect(at(all(signal("laugh"), not(signal("shout"))))).toEqual([20]);
        expect(at(near(signal("laugh"), signal("shout"), 2))).toEqual([4]);
        expect(at(all(signal("laugh"), layout("stack")))).toEqual([]);
        const [both, alone] = any(signal("laugh"), signal("shout")).find(scene, read()).moments;
        expect(both.score).toBeGreaterThan(alone.score);
        expect(both.say).toBe("somebody laughs for 1.0 s and somebody shouts for 0.8 s");
        // A signal that nothing confirms is worth less than it says.
        expect(alone.score).toBeCloseTo(0.64);
    });

    test("a weak sound is not his when his face shows nothing, a clear one is, and the wild mode does not ask", () => {
        const comes = (
            score: number,
            mouthOpen: number | null,
            mode: "normal" | "wild" = "normal",
            label = "shout" as "shout" | "laugh"
        ) =>
            all(reaction(), itIsHim).find(
                {
                    facts: factsWith([...heads(0, 30, () => HEAD, mouthOpen), laugh(12, 13.4, score, label)]),
                    context: { ...contextWith(), look: { ...contextWith().look, mode } },
                },
                read({ "laugh-over": 0.45 })
            ).moments.length;
        expect([comes(0.6, 0), comes(0.6, null), comes(0.95, 0), comes(0.6, 0, "wild")]).toEqual([0, 1, 1, 1]);
        // A laugh was his in every moment that somebody looked at.
        expect(comes(0.6, 0, "normal", "laugh")).toBe(1);
    });

    test("the careful mode wants two signals at one moment, and only ones that are certain", () => {
        const careful = { ...contextWith(), look: { ...contextWith().look, mode: "careful" as const } };
        const find = (...facts: Fact[]) =>
            reaction().find({ facts: factsWith([silence, ...facts]), context: careful }, read({ "laugh-over": 0.65 }));
        const loud: Fact = { kind: "loudness", atSec: 12.3, z: 5 };
        expect(find(laugh(12, 13.4, 0.9)).why).toBe("only one signal shows it, and the careful mode wants 2");
        expect(find(laugh(12, 13.4, 0.9), loud).moments).toHaveLength(1);
        expect(whyNot(signal("laugh"), { facts: factsWith([laugh(12, 12.4, 0.9)]), context: careful })).toBe(
            "the laugh is not certain enough for the careful mode"
        );
    });

    test("a scream counts like a shout, and a hand on the face only makes a moment stronger", () => {
        const seen = (id: string, fromSec: number): Fact => ({
            kind: "signal",
            id,
            fromSec,
            toSec: fromSec + 1,
            peakSec: fromSec,
            score: 0.8,
            sure: 0.8,
            say: id,
        });
        const find = (...facts: Fact[]) => {
            const measured = { ...factsWith(facts), sensors: [{ id: "signals", version: 1, at: "2026-01-01" }] };
            return reaction().find({ facts: measured as Scene["facts"], context: contextWith() }, read()).moments;
        };
        const [alone] = find(seen("scream", 12));
        const [shown] = find(seen("scream", 12), seen("hand-face", 12.5));
        expect(shown.score).toBeGreaterThan(alone.score);
        expect(shown.say).toContain("hand-face");
        expect(find(seen("hand-face", 12))).toEqual([]);
        expect(
            reaction()
                .numbers()
                .map(({ param }) => param.id)
        ).toEqual(["laugh-over", "shout-over", "loud-over"]);
    });

    test("a hand on the face while the chat writes is a laugh without a sound, and enough for the soft zoom alone", () => {
        const signals: Fact[] = [
            {
                kind: "signal",
                id: "hand-face",
                fromSec: 12,
                toSec: 14,
                peakSec: 13,
                score: 0.8,
                sure: 0.7,
                say: "he has a hand on his face",
            },
            { kind: "chat-spike", fromSec: 10, toSec: 18, people: 20, z: 7, sample: ["to ne"] },
        ];
        const facts: Scene["facts"] = {
            ...factsWith([
                ...heads(0, 30, () => HEAD),
                { kind: "webcam-box", fromSec: 0, toSec: 30, box: WEBCAM, score: 1 },
                ...signals,
            ]),
            sensors: [{ id: "signals", version: 1 }],
        };
        const came = propose({ facts, context: contextWith() }).map((proposal) => proposal.effect);
        expect(came).toContain("punch-in");
        expect(came).not.toContain("instant-replay");
        const quiet = { ...facts, facts: facts.facts.filter((fact) => fact.kind !== "chat-spike") };
        expect(propose({ facts: quiet, context: contextWith() }).map((proposal) => proposal.effect)).not.toContain(
            "punch-in"
        );
    });

    test("a laugh that the classifier breaks into pieces is one laugh", () => {
        const scene = sceneWith(laugh(4, 5, 0.5), laugh(5.3, 6, 0.9), silence);
        expect(signal("laugh").find(scene, read()).moments).toMatchObject([{ fromSec: 4, toSec: 6, score: 0.9 }]);
    });
});

describe("the values of a control", () => {
    const params = defineParams([
        { id: "size", label: "Size", kind: "number", min: 0.5, max: 2, step: 0.1, unit: "times", default: 1 },
        { id: "place", label: "Place", kind: "place", default: null },
        { id: "sound", label: "Sound", kind: "choice", options: [{ id: "duck", title: "Duck" }], default: "duck" },
    ]);

    test("the later choice wins, null gives nothing, and a value that no longer fits is no choice", () => {
        expect(resolveValues(params, { size: 1.5 }, { size: null, sound: "gone" })).toEqual({
            size: 1.5,
            place: null,
            sound: "duck",
        });
    });

    test("a number goes to the nearest that fits, and a wrong kind is refused in words", () => {
        expect(checkValues(params, { size: 7.777 })).toEqual({ size: 2 });
        expect(() => checkValues(params, { sound: "horn" })).toThrow('"Sound" cannot take this value');
        expect(() => checkValues(params, { colour: "red" })).toThrow("no control colour");
    });
});

const STREAM: Fact[] = [
    { kind: "webcam-box", fromSec: 0, toSec: 30, box: WEBCAM, score: 1 },
    ...heads(0, 30, () => HEAD, null),
    laugh(12, 13.4, 0.9),
    laugh(22, 23, 0.5),
    ...speech(5, "Tohle nejde. To přece nikdo nečekal, ani já ne."),
];

describe("a person changes a clip", () => {
    const home = process.env.GENESIS_TOOLS_HOME;
    let folder = "";
    let movie = "";

    beforeEach(() => {
        folder = mkdtempSync(join(tmpdir(), "clips-tune-"));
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

        // These want the same moment as the zoom, and the tests here are about the zoom.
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
    const list = async () => (await proposeForMovie(movie)).proposals;
    const only = async (effect: string): Promise<Proposal> => of(await list(), effect)[0];

    test("a tuned zoom is in the edit as one change, and an undo and a redo carry its values with them", async () => {
        const zoom = await only("punch-in");
        await acceptProposals(movie, [zoom.id]);
        await change(movie, (state) => planTune(state, zoom.id, { strength: 1.6 }));
        expect(closeness(edit())).toEqual([1.6]);
        await change(movie, (state) => planTune(state, zoom.id, { when: { fromSec: 11, toSec: 15 } }));
        expect(await only("punch-in")).toMatchObject({
            id: zoom.id,
            state: "accepted",
            atSec: 11,
            tuned: { strength: 1.6, when: { fromSec: 11, toSec: 15 } },
        });
        await undoLastEdit(movie);
        expect(await only("punch-in")).toMatchObject({ state: "accepted", tuned: { strength: 1.6 } });
        expect((await only("punch-in")).atSec).toBeCloseTo(zoom.atSec, 2);
        await undoLastEdit(movie);
        expect((await only("punch-in")).tuned).toBeUndefined();
        await redoLastEdit(movie);
        expect(await only("punch-in")).toMatchObject({ state: "accepted", tuned: { strength: 1.6 } });
        expect(stepNames(movie, edit())).toEqual({ undo: "Zoom on the reaction", redo: "Zoom on the reaction" });
    });

    test("a change of an agent with the command of the editor has a name in the menu, and one undo takes it back", async () => {
        await acceptProposals(movie, [(await only("face-over-game")).id]);
        const before = edit();
        expect(clipStepNames(movie, before).undo).toBe("Face over game");
        await applyEdit(movie, [{ op: "text", from: 1, to: 3, text: "Hello" }]);
        expect(clipStepNames(movie, edit()).undo).toBe("Text");
        await undoStep(movie);
        expect(edit().texts).toEqual(before.texts);
        expect(clipStepNames(movie, edit()).undo).toBe("Face over game");
    });

    test("a choice that leaves the edit as it was is a step of its own, and an undo never takes the change before it", async () => {
        const zooms = async () => (await openClip(movie)).look.zooms;
        const face = await only("face-over-game");
        await acceptProposals(movie, [face.id]);
        const laidOut = edit().layers;
        await change(movie, (state) => planLook(state, { zooms: "none" }));
        await change(movie, (state) => planLook(state, { zooms: "many", chat: "none" }));
        await change(movie, (state) => planLook(state, { zooms: "none", chat: "none" }));
        expect(edit().zooms).toHaveLength(0);
        await undoStep(movie);
        await undoStep(movie);
        expect(await zooms()).toBe("none");
        await undoStep(movie);
        expect(await zooms()).toBe("few");
        expect(edit().layers).toEqual(laidOut);
        expect((await only("face-over-game")).state).toBe("accepted");
        expect(stepNames(movie, edit())).toEqual({ undo: "Face over game", redo: "Zooms" });
        await redoStep(movie);
        expect(await zooms()).toBe("none");
        expect(edit().layers).toEqual(laidOut);
        await undoStep(movie);
        await undoStep(movie);
        expect(edit().layers?.media ?? []).toHaveLength(0);
    });

    test("a change survives a new scan, also one that does not find the moment any more", async () => {
        const zoom = await only("punch-in");
        await change(movie, (state) => planTune(state, zoom.id, { strength: 1.5 }));
        saveFacts({ ...factsWith(STREAM.filter((fact) => fact.kind !== "sound")), movie });
        expect(await only("punch-in")).toMatchObject({ id: zoom.id, state: "accepted", tuned: { strength: 1.5 } });
        expect(closeness(edit())[0]).toBe(1.5);
        await change(movie, (state) => planTune(state, zoom.id, { strength: 1.3 }));
        expect(closeness(edit())).toEqual([1.3]);
        await change(movie, (state) => planTune(state, zoom.id, {}, { reset: true }));
        expect(closeness(edit())[0]).toBeLessThan(1.2);
    });

    test("what a person changed in the editor stays until he says that the controls count again", async () => {
        const zoom = await only("punch-in");
        await acceptProposals(movie, [zoom.id]);
        const id = edit().layers?.media.find((layer) => layer.name === "Closer to the face")?.id ?? "";
        await applyEdit(movie, [{ op: "layer", id, opacity: 0.5 }]);
        expect(await only("punch-in")).toMatchObject({ state: "accepted", changedInEditor: true });
        await expect(change(movie, (state) => planTune(state, zoom.id, { strength: 1.2 }))).rejects.toThrow(
            ChangedInEditor
        );
        await change(movie, (state) => planLook(state, { zooms: "none" }));
        expect(edit().layers?.media.find((layer) => layer.id === id)?.opacity).toBe(0.5);
        await change(movie, (state) => planTune(state, zoom.id, { strength: 1.2 }, { replace: true }));
        expect(closeness(edit())).toEqual([1.2]);
        expect((await only("punch-in")).changedInEditor).toBeUndefined();
    });

    test("a choice for the clip does what it says, or a sentence says what stays", async () => {
        await acceptProposals(movie, [(await only("face-over-game")).id]);
        const layers = () => edit().layers?.media.map(({ name, x }) => [name, x]);
        const face = edit().layers?.media.find((layer) => layer.name === "Face")?.id ?? "";
        await applyEdit(movie, [{ op: "layer", id: face, x: 0.3 }]);
        const look = (layout: "face" | "whole", replace?: true) =>
            change(movie, (state) => planLook(state, { layout }, { replace }));
        await expect(look("face")).rejects.toThrow(ChangedInEditor);
        await expect(look("whole")).rejects.toThrow(ChangedInEditor);
        expect(layers()).toContainEqual(["Face", 0.3]);
        await look("face", true);
        expect(layers()).toEqual([["Face", 0.5]]);
        expect((await only("face-over-game")).changedInEditor).toBeUndefined();

        await change(movie, (state) => planLook(state, { layout: "steady" }));
        const zoom = await only("punch-in");
        await change(movie, (state) => planTune(state, zoom.id, { strength: 1.3 }));
        const { warnings } = await change(movie, (state) => planLook(state, { zooms: "none" }));
        expect(warnings).toEqual(['"Zoom on the reaction" stays, because you made it your own.']);
        expect((await change(movie, (state) => planLook(state, { zooms: "few" }))).warnings).toEqual([]);
    });

    test("another layout moves the texts that stand on it, and one undo takes both back", async () => {
        const [face, captions] = [await only("face-over-game"), await only("acting-captions")];
        await acceptProposals(movie, [face.id, captions.id]);
        const before = edit();
        await change(movie, (state) => planTune(state, face.id, { "face-height": 0.6 }));
        const after = edit();
        expect(after.layers?.media.find((layer) => layer.name === "Face")?.y).toBeCloseTo(0.3, 2);
        expect(after.layers?.media).toHaveLength(2);
        expect(after.texts?.length).toBe(before.texts?.length ?? 0);
        expect(after.texts?.[0].y).toBeGreaterThan(before.texts?.[0].y ?? 1);
        await undoLastEdit(movie);
        expect(edit().texts).toEqual(before.texts);
        expect((await only("face-over-game")).tuned).toBeUndefined();
    });

    test("a line that a person writes stays as he wrote it, and an empty one goes", async () => {
        const captions = await only("acting-captions");
        const [first, second] = z.array(lineSchema).parse(captions.values?.lines);
        const lines = [
            { ...first, text: "to nejde, kamaráde, vážně ne." },
            { ...second, text: "" },
        ];
        await change(movie, (state) => planTune(state, captions.id, { lines }));
        const texts = (edit().texts ?? []).map((note) => note.text);
        expect(texts).toContain("to nejde, kamaráde, vážně ne.");
        expect(texts).not.toContain(second.text);
        await change(movie, (state) => planTune(state, captions.id, { words: 1 }));
        expect((edit().texts ?? []).map((note) => note.text)).toContain("to nejde, kamaráde, vážně ne.");
    });

    test("captions of every style keep off the texts that stand in the clip, and nobody is refused", async () => {
        const said = speech(0, "tak kluci dneska to bude fakt velký průšvih kamaráde protože", 0.45);
        const more = speech(9, "to není možné já prostě nemůžu tohle nikdo nečekal ani já ne", 0.5);
        const chat: Fact = {
            ...{ kind: "chat-spike", fromSec: 9, toSec: 14, people: 30, z: 8 },
            sample: ["to snad není možné"],
        };
        const facts = [...STREAM.filter((fact) => fact.kind !== "word"), ...said, ...more, chat];
        saveFacts({ ...factsWith(facts), movie });
        await acceptProposals(movie, [(await only("face-over-game")).id]);
        // The hook, a message of the chat and a counter, each with a text where captions like to stand.
        for (const [effect, atSec, text] of [
            ["hook-text", 0, "Tohle nikdo nečekal"],
            ["chat-punchline", 9.5, "to snad není možné"],
            ["silence-meter", 15, "TICHO"],
        ] as const) {
            await change(movie, (state) => planAdd(state, effect, atSec, { text, place: { x: 0.44, y: 0.42 } }));
        }

        const others = (await list()).filter((item) => item.state === "accepted" && item.effect !== "face-over-game");
        const standing = others.flatMap((item) => takenBy(item.ops));
        expect(standing.length).toBeGreaterThanOrEqual(3);

        await setCaptions(movie, { styleId: "clear" });
        const state = await openClip(movie);

        for (const { id } of captionStyles().filter((style) => style.id !== "clear")) {
            const made = of(planCaptions(state, { styleId: id }).add, "acting-captions")[0];
            const captions = takenBy(made.ops);
            const over = captions.filter((card) =>
                standing.some(
                    (text) => text.fromSec < card.toSec && card.fromSec < text.toSec && overlap(text.box, card.box)
                )
            );
            expect({ id, cards: captions.length > 1, over }).toEqual({ id, cards: true, over: [] });
        }

        // Where a person puts them himself they stand, also over another text.
        await setCaptions(movie, { styleId: "karaoke" });
        await setCaptions(movie, { changes: { place: { x: 0.44, y: 0.42 } } });
        expect((await only("acting-captions")).state).toBe("accepted");
    });

    test("captions take the place of the speech bubbles", async () => {
        const facts = [...STREAM, ...speech(14, "dnes to bude fakt velký průšvih kamaráde", 0.4)];
        saveFacts({ ...factsWith(facts), movie });
        await change(movie, (state) => planAdd(state, "speech-bubble", 14));
        const bubbles = edit().texts?.length ?? 0;
        expect(bubbles).toBeGreaterThan(0);
        await setCaptions(movie, { styleId: "clear" });
        const all = (await list()).filter((item) => item.state === "accepted").map((item) => item.effect);
        expect(all).toEqual(["acting-captions"]);
        expect(edit().texts?.every((text) => text.look === "clear")).toBe(true);
    });

    test("the switches change the clip at once and leave alone what a person made his own", async () => {
        await change(movie, (state) => planLook(state, { zooms: "many" }));
        expect(closeness(edit())).toHaveLength(2);
        const [, weaker] = of(await list(), "punch-in");
        await change(movie, (state) => planTune(state, weaker.id, { strength: 2 }));
        await change(movie, (state) => planLook(state, { zooms: "none" }));
        expect(closeness(edit())).toEqual([2]);
        await change(movie, (state) => planLook(state, { layout: "whole", captions: false }));
        expect(edit().layers?.media ?? []).toEqual([]);
        expect((await openClip(movie)).look).toMatchObject({ layout: "whole", zooms: "none", captions: false });
        await undoLastEdit(movie);
        expect((await openClip(movie)).look).toMatchObject({ layout: "steady", captions: true });
    });

    test("a warning stays in the list, acts when a person says so, and stops when he takes it back", async () => {
        saveFacts({ ...factsWith([...STREAM, ...speech(26, "todle neklipujte", 0.5)]), movie });
        const warning = await only("do-not-clip");
        await expect(acceptProposals(movie, [warning.id])).rejects.toThrow("is a warning");
        await change(movie, (state) => planTune(state, warning.id, { action: "cut", room: 0.5 }));
        expect(edit().clips.map((clip) => [clip.fromUs, clip.toUs])).toEqual([
            [0, 26_000_000],
            [27_500_000, 30_000_000],
        ]);
        expect(await only("do-not-clip")).toMatchObject({ state: "accepted", tuned: { action: "cut", room: 0.5 } });
        await change(movie, (state) => planTune(state, warning.id, { action: "tell" }));
        expect(edit().clips.map((clip) => [clip.fromUs, clip.toUs])).toEqual([[0, 30_000_000]]);
        expect(await only("do-not-clip")).toMatchObject({ state: "proposed", ops: [] });
    });

    test("lines in the picture that a person calls no captions let the clip have its own", async () => {
        const words = speech(2, "dneska budeme hrát novou mapu společně s kamarády večer", 0.8);
        const line = (atSec: number, text: string): Fact => ({
            kind: "screen-text",
            atSec,
            text,
            box: { x: 0.1, y: 0.8, width: 0.25, height: 0.02 },
        });
        const lines = [line(2.4, "dneska budeme"), line(4.4, "hrát novou mapu"), line(6.4, "společně s kamarády")];
        saveFacts({ ...factsWith([...STREAM.filter((fact) => fact.kind !== "word"), ...words, ...lines]), movie });
        const note = await only("own-captions");
        expect(of(await list(), "acting-captions")).toEqual([]);
        await change(movie, (state) => planTune(state, note.id, { "are-captions": false }));
        expect(of(await list(), "acting-captions")).toHaveLength(1);
        expect((await only("own-captions")).reason).toContain("no captions");
    });

    test("the face alone fills the picture, and the game above moves the face below", async () => {
        await change(movie, (state) => planLook(state, { layout: "face" }));
        expect(edit().layers?.media.map((layer) => [layer.name, layer.y])).toEqual([["Face", 0.5]]);
        const face = await only("face-over-game");
        await change(movie, (state) => planLook(state, { layout: "steady" }));
        await change(movie, (state) => planTune(state, face.id, { swap: true }));
        const y = (name: string) => edit().layers?.media.find((layer) => layer.name === name)?.y ?? 0;
        expect(y("Face")).toBeGreaterThan(y("Game"));
    });

    test("captions that are off are out of the clip, also with a style of his own, and come back as they were", async () => {
        await setCaptions(movie, { styleId: "karaoke" });
        await setCaptions(movie, { changes: { place: { x: 0.44, y: 0.42 } } });
        const written = () => (edit().texts ?? []).map(({ look, x, y }) => ({ look, x, y }));
        const before = written();
        expect(before.length).toBeGreaterThan(0);

        await setCaptions(movie, { off: true });
        expect(written()).toEqual([]);
        expect((await openClip(movie)).look.captions).toBe(false);
        await setCaptions(movie, {});
        expect(written()).toEqual(before);
        expect((await openClip(movie)).look.captions).toBe(true);

        // The switch of the clip says the same, and one step takes it back.
        await change(movie, (state) => planLook(state, { captions: false }));
        expect(written()).toEqual([]);
        await undoLastEdit(movie);
        expect(written()).toEqual(before);
    });

    test("a word that is cut out goes out of its caption too, and one undo brings both back", async () => {
        await setCaptions(movie, { styleId: "clear" });
        const said = () => (edit().texts ?? []).map(({ text }) => text.toLowerCase());
        const before = said();
        const { facts } = (await openClip(movie)).input;
        const words = factsOf(facts, "word");
        // The first of a card of several words: a cut inside a card always split it, and one at its edge did nothing.
        const word = words.find(({ text }) =>
            before.some((card) => card.split(/\s+/u).length > 2 && card.startsWith(`${text.toLowerCase()} `))
        );
        expect(word).toBeDefined();
        const { fromSec, toSec, text } = word ?? { fromSec: 0, toSec: 0, text: "" };
        const count = (cards: readonly string[]) =>
            cards.flatMap((card) => card.split(/\s+/u)).filter((one) => one === text.toLowerCase()).length;
        await changePieces(movie, () => cutOps(fromSec, toSec), "The word out");
        // It stands in a card of its own in the part that never plays, and beside no word that is heard.
        const heard = (edit().texts ?? []).filter(({ startUs, endUs }) =>
            edit().clips.some((clip) => Math.min(clip.toUs, endUs) - Math.max(clip.fromUs, startUs) > 10_000)
        );
        expect(count(heard.map((card) => card.text.toLowerCase()))).toBe(count(before) - 1);
        await undoStep(movie);
        expect(said()).toEqual(before);
        expect(edit().clips).toHaveLength(1);
    });

    test("after two undos a cut in the editor finds the captions again", async () => {
        await setCaptions(movie, { styleId: "clear" });
        const state = await openClip(movie);
        const card = (state.edit.texts ?? []).find(({ text }) => text.split(/\s+/u).length > 2);
        const [word] = factsOf(state.input.facts, "word").filter(
            ({ fromSec }) => fromSec >= (card?.startUs ?? 0) / 1e6 - 0.05
        );
        const isOn = async () =>
            (await openClip(movie)).file.proposals.find(({ effect }) => effect === "acting-captions")?.state;
        // As the editor does it: the operation first, and the clip hears of it afterwards.
        const cutInEditor = async () => {
            await applyEdit(movie, [{ op: "cut", from: word.fromSec, to: word.toSec }]);
            await nameStep(movie, "Cut Words");
            await captionsAfterCut(movie);
        };
        const heard = () =>
            (edit().texts ?? [])
                .filter(({ startUs, endUs }) =>
                    edit().clips.some((clip) => Math.min(clip.toUs, endUs) - Math.max(clip.fromUs, startUs) > 10_000)
                )
                .map(({ text }) => text);
        await cutInEditor();
        const once = heard();
        expect(once).not.toContain(card?.text ?? "");
        await setCaptions(movie, { styleId: "karaoke" });
        await undoStep(movie);
        await undoStep(movie);
        expect(heard()).toContain(card?.text ?? "");
        await cutInEditor();
        expect(await isOn()).toBe("accepted");
        expect(heard()).toEqual(once);
    });

    test("the captions keep off a hook that a person wrote in the editor", async () => {
        const captions = async () => of(await list(), "acting-captions").flatMap(({ ops }) => takenBy(ops));
        const turn = (on: boolean) => change(movie, (state) => planLook(state, { captions: on }));
        await turn(false);
        await turn(true);
        const [first] = await captions();
        const middle = { x: first.box.x + first.box.width / 2, y: first.box.y + first.box.height / 2 };
        await applyEdit(movie, [
            { op: "text", from: 0, to: 30, text: "Mistr proti aligátorovi", ...middle, size: 0.05 },
        ]);
        const [written] = (await openClip(movie)).input.context.byHand ?? [];
        expect(written).toMatchObject({ fromSec: 0, toSec: 30 });
        expect(overlap(written.box, first.box)).toBe(true);
        await turn(false);
        await turn(true);
        const after = await captions();
        expect(after.length).toBeGreaterThan(0);
        expect(after.filter(({ box }) => overlap(box, written.box))).toEqual([]);
    });

    test("the hook is written, changed and taken out in one field, whoever wrote it", async () => {
        const hook = async () => {
            const { edit, file } = await openClip(movie);
            return hookIn(edit, file.proposals)?.text ?? null;
        };
        const write = (text: string) => change(movie, (state) => planHook(state, text));
        expect(await hook()).toBeNull();
        await expect(write(" ")).rejects.toThrow("No words stand over the start");
        await write("Nikdo to nečekal");
        expect(await hook()).toBe("Nikdo to nečekal");
        await write("Tohle nečekal nikdo");
        expect(await hook()).toBe("Tohle nečekal nikdo");
        await write("");
        expect(await hook()).toBeNull();
        // One from the editor keeps its place.
        await applyEdit(movie, [{ op: "text", from: 0, to: 3, text: "Mistr proti aligátorovi", x: 0.4, y: 0.7 }]);
        expect(await hook()).toBe("Mistr proti aligátorovi");
        await write("Mistr proti krokodýlovi");
        expect(edit().texts?.map(({ text, x, y }) => ({ text, x, y }))).toEqual([
            { text: "Mistr proti krokodýlovi", x: 0.4, y: 0.7 },
        ]);
        await undoStep(movie);
        expect(await hook()).toBe("Mistr proti aligátorovi");
    });

    test("the switch of the captions is off while they wait as an idea, and one press brings them in", async () => {
        const shown = async () => {
            const state = await openClip(movie);
            return [state.look.captions, shownLook(state.look, state).captions.value];
        };
        expect((await only("acting-captions")).state).toBe("proposed");
        expect(edit().texts ?? []).toEqual([]);
        expect(await shown()).toEqual([true, false]);
        await setCaptions(movie, {});
        expect((edit().texts ?? []).length).toBeGreaterThan(0);
        expect(await shown()).toEqual([true, true]);
        await setCaptions(movie, { off: true });
        expect(await shown()).toEqual([false, false]);
    });

    test("a layout that is chosen for the clip wins over one that was chosen for its scenes before", async () => {
        const camera = { x: 0.7, y: 0, width: 0.3, height: 0.3 };
        const choices = [{ fromSec: 0, toSec: 30, layout: "game-full" as const, boxes: { camera } }];
        await change(movie, (state) => planScenes(state, { choices, changes: [] }, { say: "Layout", isChosen: true }));
        const layers = () => edit().layers?.media.map(({ name, y }) => [name, y]);
        const shown = async () => {
            const state = await openClip(movie);
            return shownLook(state.look, state).layout.value;
        };
        const before = layers();
        expect(await shown()).toBeNull();
        await change(movie, (state) => planLook(state, { layout: "face" }));
        expect(layers()).not.toEqual(before);
        expect(layers()).toEqual([["Face", 0.5]]);
        expect(await shown()).toBe("face");
        // The frame that he drew says where the camera is, so it stays.
        expect((await openClip(movie)).file.scenes?.choices[0].boxes?.camera).toEqual(camera);
    });

    test("a face that is pulled over the whole height is the choice that the window shows", async () => {
        const value = async () => {
            const state = await openClip(movie);
            return shownLook(state.look, state).layout.value;
        };
        expect(await value()).toBe("steady");
        await change(movie, (state) =>
            planScenes(
                state,
                { choices: [{ fromSec: 0, toSec: 30, layout: "camera-full" }], changes: [] },
                { say: "Layout", isChosen: true }
            )
        );
        expect(await value()).toBe("face");
    });

    test("a clip without a camera says so at the choices that need one", async () => {
        const small = { x: 0.8, y: 0.05, width: 0.03, height: 0.04 };
        saveFacts({ ...factsWith(heads(0, 30, () => small)), movie });
        const state = await openClip(movie);
        const why = "No camera was found in this clip. Show the app where it is.";
        const { options, value } = shownLook(state.look, state).layout;
        const blocked = Object.fromEntries(options.map((option) => [option.id, option.blocked]));
        expect(blocked).toMatchObject({ face: why, whole: null });
        expect(value).not.toBe("face");
        expect(() => planLook(state, { layout: "face" })).toThrow(why);
        planLook(state, { layout: "whole" });
    });

    test("the face cannot stand above a game when the camera fills the picture, and the window says why", async () => {
        const camera = { x: 0, y: 0, width: 1, height: 1 };
        const head = { x: 0.4, y: 0.3, width: 0.2, height: 0.4 };
        const place = { fromSec: 0, toSec: 30, overlays: [], sure: 0.95 };
        const scene: Fact = { kind: "scene", ...place, camera, ended: "clip-ended" };
        saveFacts({ ...factsWith([scene, ...heads(0, 30, () => head)]), movie });
        const state = await openClip(movie);
        const why = "The camera fills the picture here, so there is no game to show.";
        expect(() => planLook(state, { layout: "steady" })).toThrow(why);
        const blocked = shownLook(state.look, state).layout.options.map((option) => [option.id, option.blocked]);
        expect(Object.fromEntries(blocked)).toMatchObject({ steady: why, face: null, whole: null });
        // His look for every clip stays what it is, and the switches beside the layout work.
        expect(planLook(state, { zooms: "none" }).file.look).toEqual({ zooms: "none" });
        planLook(state, { layout: "face" });
        // With a game in the picture both can be seen.
        saveFacts({ ...factsWith(STREAM), movie });
        const withGame = await openClip(movie);
        expect(shownLook(withGame.look, withGame).layout.options.map((option) => option.blocked)).toEqual([
            ...[null, null, null, null],
        ]);
    });

    test("a drawn video shows its whole picture, where a stream without a face shows only the game", async () => {
        saveFacts({ ...factsWith([]), movie });
        const state = await openClip(movie);
        const clip = readClip("streamer-a-1");
        const layoutOf = (origin: typeof clip.origin) => shownScenes({ ...state, clip: { ...clip, origin } })[0].layout;
        expect(layoutOf({ kind: "moment", momentId: "m1" })).toBe("game-full");
        expect(layoutOf({ kind: "studio", video: "v1" })).toBe("whole");
        expect(layoutOf({ kind: "compilation", compilation: "c1" })).toBe("whole");
    });

    test("a layout for one stretch is one change with one undo, and a layout made in the editor is not lost", async () => {
        await acceptProposals(movie, [(await only("face-over-game")).id]);
        const face = () => edit().layers?.media.find((layer) => layer.name === "Face");
        const shown = async () => shownScenes(await openClip(movie));
        const clip = { movie, streamer: "streamer-a" };
        await changeScenes(clip, { span: "s0", layout: "small-camera" });
        expect(edit().layers?.media.map((layer) => layer.name)).toEqual(["Game", "Face"]);
        expect(face()?.corner).toBeGreaterThan(0);
        await undoLastEdit(movie);
        await proposeForMovie(movie);
        expect(face()?.corner).toBeUndefined();
        expect(await shown()).toMatchObject([{ layout: "split", chosen: false }]);
        await applyEdit(movie, [{ op: "layer", id: face()?.id ?? "", x: 0.3 }]);
        await expect(changeScenes(clip, { span: "s0", layout: "half" })).rejects.toThrow(ChangedInEditor);
        await changeScenes(clip, { span: "s0", layout: "half", replace: true });
        expect(await shown()).toMatchObject([{ layout: "half", chosen: true }]);
    });

    test.each([
        ["another layout", "a cut"],
        ["another layout", "a move"],
        ["no layout", "a cut"],
        ["no layout", "a move"],
    ])(
        "%s, an undo and %s in the editor: the next layout takes the place of the one that stands there",
        async (choice, byHand) => {
            const clip = { movie, streamer: "streamer-a" };
            const layers = () => edit().layers?.media ?? [];
            const face = () => layers().find((layer) => layer.name === "Face");
            const layout = async () =>
                (await openClip(movie)).file.proposals.find(({ effect }) => effect === "face-over-game");
            await acceptProposals(movie, [(await only("face-over-game")).id]);
            const before = face();
            await (choice === "no layout"
                ? dropProposals(movie, [(await layout())?.id ?? ""])
                : changeScenes(clip, { span: "s0", layout: "small-camera" }));
            expect(face()).not.toEqual(before);
            // The editor undoes and changes, and the clip hears of neither.
            await undoLastEdit(movie);
            await applyEdit(movie, [
                byHand === "a cut" ? { op: "cut", from: 1, to: 1.4 } : { op: "layer", id: before?.id ?? "", x: 0.3 },
            ]);
            expect(await layout()).toMatchObject({ state: "accepted" });
            expect((await layout())?.changedInEditor).toBe(byHand === "a move" ? true : undefined);
            await changeScenes(clip, { span: "s0", layout: "half", replace: byHand === "a move" });
            expect(layers().map(({ name }) => name)).toEqual(["Game", "Face"]);
        }
    );

    test("a no to the webcam question takes the face out of the clip, and a corrected window moves it", async () => {
        await acceptProposals(movie, [(await only("face-over-game")).id]);
        const names = () => edit().layers?.media.map((layer) => layer.name) ?? [];
        const crop = () => edit().layers?.media.find((layer) => layer.name === "Face")?.crop;
        const before = crop();
        expect(names()).toContain("Face");

        const box = { ...WEBCAM, y: WEBCAM.y + 0.02 };
        expect(answerWebcam({ streamer: "streamer-a", box, movie }).rescan).toBe(false);
        await followFacts(movie);
        expect(names()).toContain("Face");
        expect(crop()).not.toEqual(before);

        expect(answerWebcam({ streamer: "streamer-a", box: null, movie }).corrected).toBe(true);
        await followFacts(movie);
        expect(names()).not.toContain("Face");
        expect(shownScenes(await openClip(movie))[0].layout).not.toBe("split");
    });

    test("an answer about the webcam puts no layout into a clip that has none", async () => {
        await proposeForMovie(movie);
        answerWebcam({ streamer: "streamer-a", box: null, movie });
        await followFacts(movie);
        expect(edit().layers?.media ?? []).toEqual([]);
        expect((await list()).filter((item) => item.state === "accepted")).toEqual([]);
    });

    /** His camera fills the picture for 12 s and is a small window over the game after that. */
    async function cameraShrinks(): Promise<void> {
        const full = { x: 0, y: 0, width: 1, height: 1 };
        const large = { x: 0.4, y: 0.1, width: 0.2, height: 0.55 };
        const seen = (
            fromSec: number,
            toSec: number,
            camera: typeof full,
            ended: "camera-shrank" | "clip-ended"
        ): Fact => ({
            ...{ kind: "scene", fromSec, toSec, camera, ended, overlays: [], sure: 0.99 },
        });
        saveFacts({
            ...factsWith([
                ...[seen(0, 12, full, "camera-shrank"), seen(12, 30, WEBCAM, "clip-ended")],
                ...heads(0, 12, () => large),
                ...heads(12, 30, () => HEAD),
            ]),
            movie,
        });
        await proposeForMovie(movie);
    }

    test("a layout for one stretch takes the place of the whole picture that he added, and the others stay whole", async () => {
        await cameraShrinks();
        await change(movie, (state) => planAdd(state, "whole-picture", 27));
        const layouts = async () => shownScenes(await openClip(movie)).map((span) => [span.layout, span.chosen]);
        // The page draws the layout that a stretch has, so it is never one that cannot be there.
        expect(await layouts()).toEqual([
            ["whole", false],
            ["whole", false],
        ]);
        const now = shownLayouts(await openClip(movie), "s0").layouts.find(({ id }) => id === "whole");
        expect(now?.parts.length).toBeGreaterThan(0);

        const clip = { movie, streamer: "streamer-a" };
        await changeScenes(clip, { span: "s0", layout: "camera-wide" });
        expect(await layouts()).toEqual([
            ["camera-wide", true],
            ["whole", true],
        ]);
        expect(edit().layers?.media.length).toBeGreaterThan(1);
        await undoLastEdit(movie);
        await proposeForMovie(movie);
        expect(edit().layers?.media ?? []).toEqual([]);

        for (const layout of ["camera-full", "camera-wide", "whole", "camera-wide"] as const) {
            await changeScenes(clip, { span: "all", layout });
            expect((await layouts()).map(([now]) => now)).toEqual([layout, layout]);
            const accepted = (await list()).filter((item) => item.state === "accepted");
            expect(accepted.map((item) => item.effect)).not.toContain("whole-picture");
            expect(edit().layers?.media.length).toBeGreaterThan(0);
        }
    });

    test("a layout for all stretches leaves the chosen one where it cannot be", async () => {
        await cameraShrinks();
        const clip = { movie, streamer: "streamer-a" };
        await changeScenes(clip, { span: "s0", layout: "camera-wide" });
        const blocked = shownLayouts(await openClip(movie), "s0").layouts.find((row) => row.blocked !== null);
        const layout = LAYOUTS.find(({ id }) => id === blocked?.id)?.id;
        expect(layout).toBeDefined();
        await changeScenes(clip, { span: "all", layout });
        expect(shownScenes(await openClip(movie))[0]).toMatchObject({ layout: "camera-wide", chosen: true });
    });

    test("a layout chosen for a stretch is there too when he added another one by hand", async () => {
        await cameraShrinks();
        await change(movie, (state) => planAdd(state, "head-center", 5));
        await changeScenes({ movie, streamer: "streamer-a" }, { span: "s0", layout: "camera-wide" });
        expect(shownScenes(await openClip(movie))[0]).toMatchObject({ layout: "camera-wide", chosen: true });
    });

    test("what stands on the picture brings the layout that it was placed for, as one step", async () => {
        await proposeForMovie(movie);
        await change(movie, (state) => planLook(state, { zooms: "many" }));
        await undoLastEdit(movie);
        const [zoom] = of(await list(), "punch-in");
        await acceptProposals(movie, [zoom.id]);
        const stands = (await list()).filter((item) => item.state === "accepted").map((item) => item.effect);
        expect(stands).toContain("face-over-game");
        expect(stands).toContain("punch-in");
        expect(edit().layers?.media.map((layer) => layer.name)).toContain("Face");
        await undoLastEdit(movie);
        expect(edit().layers?.media ?? []).toEqual([]);
    });

    test("in a clip without words an example speaks in the style, and the clip stays as it is", async () => {
        const clip = readClip("streamer-a-1");
        expect(exampleFor(await openClip(movie))).toBeNull();
        expect(phraseFor(await openClip(movie))).toBe("nikdo nečekal");
        saveFacts({ ...factsWith(STREAM.filter(({ kind }) => kind !== "word")), movie });
        const example = exampleFor(await openClip(movie)) ?? "";
        expect(example).toContain("Počkej");
        expect(phraseFor(await openClip(movie))).toBe("Počkej, cože");
        const before = edit();
        const { project } = await planStylePreview(clip, { styleId: "candy" });
        const said = (project.texts ?? []).map(({ text }) => text).join(" ");
        expect(said.toLowerCase()).toContain("počkej");
        expect(edit()).toEqual(before);
        expect(of(await list(), "acting-captions")).toEqual([]);
    });

    test("other numbers move where an effect comes, and a try changes nothing", async () => {
        await change(movie, (state) => planLook(state, { zooms: "many" }));
        const tried = tryWhen(await openClip(movie), "punch-in", { "laugh-over": 0.8 });
        expect(tried.moments.filter((moment) => moment.came)).toHaveLength(1);
        expect(tried.when.values["laugh-over"]).toBe(0.8);
        expect(closeness(edit())).toHaveLength(2);
        await change(movie, (state) => planWhen(state, "punch-in", { "laugh-over": 0.8 }));
        expect(closeness(edit())).toHaveLength(1);
    });

    test("an effect that he wants in every clip comes once, at its best place, and his drop here counts", async () => {
        const meters = async () => (await list()).filter((item) => item.effect === "silence-meter");
        expect(await meters()).toEqual([]);
        const fit = await effectFit("silence-meter");
        setComes("silence-meter", "always");
        const [meter, ...more] = await meters();
        expect(more).toEqual([]);
        expect(meter).toMatchObject({ always: true, state: "proposed" });
        expect(meter.reason).toContain("because");
        // A run takes it without a question, however weak its moment is.
        expect(worthTaking(await list()).map((item) => item.id)).toContain(meter.id);
        // Where it would come by itself is another question, and the answer stays the same.
        expect(await effectFit("silence-meter")).toEqual(fit);

        await dropProposals(movie, [meter.id]);
        expect((await meters()).map((item) => item.state)).toEqual(["dropped"]);
        setComes("silence-meter", "never");
        expect(effectRows(undefined).find((row) => row.id === "silence-meter")).toMatchObject({
            on: false,
            comes: "never",
        });
        const comes = () => effectRows(undefined).find(({ id }) => id === "silence-meter")?.comes;
        changeByFlags("silence-meter", { always: true });
        expect(comes()).toBe("always");
        changeByFlags("silence-meter", { on: true });
        expect(comes()).toBe("when-it-fits");
        changeByFlags("silence-meter", { off: true });
        expect(comes()).toBe("never");
        expect(() => changeByFlags("silence-meter", { on: true, off: true })).toThrow("not both");
        expect(() => changeByFlags("silence-meter", { always: true, on: true, off: true })).toThrow("not both");
        expect(() => changeByFlags("silence-meter", { always: true, off: true })).toThrow("--always or --off");
        expect(comes()).toBe("never");
        expect(() => changeEffects("music-warning", { comes: "always" })).toThrow("cannot be in every clip");
        expect(() => changeEffects("bleep", { comes: "always" })).toThrow("cannot be in every clip");
        // A command that is refused changes nothing, also the part of it that stands before the wrong flag.
        expect(() => changeEffects("silence-meter", { comes: "always", reset: true })).toThrow("add --streamer");
        expect(comes()).toBe("never");
    });

    test("the old switch leaves an effect in every clip that he wants there, and only off takes it out", () => {
        const comes = () => effectRows(undefined).find((row) => row.id === "said-before")?.comes;
        expect(comes()).toBe("never");
        setComes("said-before", "always");
        switchEffect("said-before", true);
        expect(comes()).toBe("always");
        switchEffect("said-before", false);
        expect(comes()).toBe("never");
        switchEffect("said-before", true);
        expect(comes()).toBe("when-it-fits");
    });

    test("a picture can show an effect that the clip does not have, and the clip stays as it is", async () => {
        const state = await openClip(movie);
        const { plan, proposal } = planSeen(state, { effect: "punch-in", atSec: 17 });
        expect(plan?.add.map((item) => item.effect)).toContain("punch-in");
        expect(proposal).toMatchObject({ momentSec: 17, byHand: true });
        expect(closeness(edit())).toEqual([]);
        await change(movie, () => planAdd(state, "punch-in", 17));
        // It stands there already, so the picture shows the clip as it is.
        expect(planSeen(await openClip(movie), { effect: "punch-in", atSec: 17.2 }).plan).toBeNull();
        expect(() => planSeen(state, { effect: "beat-cut", atSec: 17 })).toThrow("cannot stand there: ");
    });

    test("an effect can be put where nothing happens, and is gone when it is taken out", async () => {
        const { file } = await change(movie, (state) => planAdd(state, "punch-in", 17));
        const added = file.proposals.find((item) => item.byHand);
        expect(added).toMatchObject({ effect: "punch-in", state: "accepted", momentSec: 17 });
        expect(await list()).toContainEqual(expect.objectContaining({ id: added?.id, state: "accepted" }));
        await dropProposals(movie, [added?.id ?? ""]);
        expect(closeness(edit())).toEqual([]);
        expect((await list()).some((item) => item.byHand)).toBe(false);
    });

    test("what is chosen for a streamer holds for the next proposal, and the proposal's own value wins", async () => {
        saveChosen("punch-in", { scope: "all" }, { strength: 1.9, speed: 1 });
        saveChosen("punch-in", { scope: "streamer", streamer: "streamer-a" }, { strength: 1.4 });
        const zoom = await only("punch-in");
        expect(zoom.values).toMatchObject({ strength: 1.4, speed: 1 });
        await change(movie, (state) => planTune(state, zoom.id, { strength: 1.1 }));
        expect((await only("punch-in")).values).toMatchObject({ strength: 1.1, speed: 1 });
    });

    test("a warning cuts only where a person said so on this clip, whatever was saved for all of them", async () => {
        const banner: Fact = {
            kind: "banner",
            fromSec: 24,
            toSec: 28,
            box: { x: 0.3, y: 0.3, width: 0.2, height: 0.3 },
        };
        saveFacts({ ...factsWith([...STREAM, banner]), movie });
        saveChosen("sponsor-warning", { scope: "all" }, { action: "cut" });
        const warning = await only("sponsor-warning");
        expect(warning).toMatchObject({ ops: [], state: "proposed" });
        await change(movie, (state) => planTune(state, warning.id, { action: "cut" }));
        expect((await only("sponsor-warning")).ops).toMatchObject([{ op: "cut" }]);
    });
});

test("each effect says in one sentence why it came or not", () => {
    const quiet = explain({
        facts: factsWith([...heads(0, 30, () => HEAD), laugh(9, 10, 0.4)]),
        context: contextWith(),
    });
    const of = (id: string) => quiet.find((report) => report.effect === id);
    expect(of("punch-in")).toMatchObject({
        came: false,
        why: expect.stringContaining("The strongest laugh has 40% and it needs 45%"),
        when: { values: { "laugh-over": STRONG.normal } },
    });
    expect(of("acting-captions")).toMatchObject({ came: false, why: "This clip has no words." });
    expect(of("face-over-game")?.notByHand).toBe("no webcam window was found in this clip");
});

describe("a condition inside another one", () => {
    test("agreement is asked for also when it is only checked at a moment", () => {
        const two = any(signal("laugh"), signal("shout")).agreeing(2);
        const at = (...facts: Fact[]) =>
            all(word("go"), two).find(
                sceneWith({ kind: "word", fromSec: 4, toSec: 4.4, text: "go", estimated: false }, ...facts),
                read()
            ).moments.length;
        expect(at(laugh(4, 5, 0.9))).toBe(0);
        expect(at(laugh(4, 5, 0.9), laugh(4, 5, 0.9, "shout"))).toBe(1);
    });

    test("a fact that is checked beside its lead keeps what it found", () => {
        const counted = defineFact<number>({
            id: "counted",
            phrase: "it counts",
            none: "nothing",
            find: () => [{ fromSec: 4, toSec: 5, peakSec: 4, score: 1, sure: 1, say: "counted", data: 7 }],
        });
        const scene = sceneWith(
            { kind: "word", fromSec: 4, toSec: 4.4, text: "go", estimated: false },
            { kind: "word", fromSec: 5, toSec: 5.4, text: "yes", estimated: false }
        );
        const [moment] = all(word("go"), near(counted, word("yes"), 2)).find(scene, read()).moments;
        expect(counted.of(moment)).toBe(7);
    });

    test("a word with punctuation is found", () => {
        const scene = sceneWith({ kind: "word", fromSec: 4, toSec: 4.4, text: "Can't!", estimated: false });
        expect(word("can't").find(scene).moments).toHaveLength(1);
        expect(word("...").find(scene).moments).toEqual([]);
    });

    test("one shout is not both the sound of what happened and how he shows it", () => {
        const still = crash.filter((fact) => fact.kind !== "loudness" && fact.kind !== "sound");
        const shout = laugh(14.5, 15.8, 0.9, "shout");
        const moments = (...facts: Fact[]) => itHappened.find(sceneWith(...still, ...facts), read()).moments.length;
        expect(moments(shout)).toBe(0);
        expect(moments(shout, laugh(16, 18, 0.9))).toBe(1);
    });
});

describe("a phrase that is said", () => {
    test("is its words one after the other, never two words with a silence between them", () => {
        const at = (second: number) =>
            word("game over").find(
                sceneWith(
                    { kind: "word", fromSec: 4, toSec: 4.4, text: "game", estimated: false },
                    { kind: "word", fromSec: second, toSec: second + 0.4, text: "over", estimated: false }
                )
            ).moments.length;
        expect([at(4.6), at(20)]).toEqual([1, 0]);
    });
});
