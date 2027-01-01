import { beforeEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { applyEdit } from "@app/recorder/lib/movie-client";
import { SafeJSON } from "@genesiscz/utils/json";
import { type EditProject, projectPathFor, readProject } from "@genesiscz/utils/recording-editor/project";
import { CAPTIONS, setCaptions } from "../caption-choice";
import { dropProposals, reopenProposals } from "../clip-proposals";
import { editMark, openClip, stepNames, undoStep } from "../clip-state";
import { factsOf } from "../facts";
import { planHook } from "../hook-plan";
import { transcriptPathFor } from "../paths";
import { readProposals } from "../proposals";
import { correctWords, replaceFix } from "../recorrect";
import { changeScenes } from "../scenes/change";
import { shownScenes } from "../scenes/shown";
import { factsWith } from "../test-facts";
import { change, planTune } from "../tune";
import { writeOps } from "../write-ops";
import { WIDE, wideClip } from "./__fixtures__/wide-clip";
import { captionsBack } from "./face-list";
import { faceNow, faceState } from "./face-now";
import { chooseInFace, inFace, settleFace, stepFace, throughFace } from "./face-steps";

const { facts, path, clip, layers, acceptZoom } = wideClip();

describe("has one Undo in this shape, whoever made the change", () => {
    const upright = () => readProject(projectPathFor(clip().movie));
    const here = () => readProject(path());
    const said = () => (here().texts ?? []).map(({ text }) => text).join(" ");
    const names = () => stepNames(path(), here());
    const back = () => stepFace(clip(), WIDE, -1);
    const forth = () => stepFace(clip(), WIDE, 1);

    beforeEach(async () => {
        rmSync(dirname(path()), { recursive: true, force: true });
        await settleFace(clip(), WIDE);
    });

    test("a layout of the list and a text of the editor go back one after the other, also after the clip was closed", async () => {
        const start = here();
        const [stretch] = shownScenes(await faceState(clip(), WIDE));
        await inFace(clip(), WIDE, (movie) =>
            changeScenes({ movie, streamer: null }, { span: stretch.id, layout: "face-fills" })
        );
        const laid = here();
        expect(layers(laid)).toEqual(["Face"]);
        await applyEdit(path(), [{ op: "text", text: "By hand", from: 1, to: 3, x: 0.5, y: 0.2, size: 0.1 }]);
        await settleFace(clip(), WIDE, "Text");
        expect(names()).toEqual({ undo: "Text", redo: null });
        expect((await faceNow(clip(), WIDE)).kind).toBe("by-hand");

        await back();
        expect(editMark(here())).toBe(editMark(laid));
        expect((await faceNow(clip(), WIDE)).kind).toBe("derived");
        await back();
        expect(layers(here())).toEqual(layers(start));
        await expect(back()).rejects.toThrow("nothing to take back");
        await forth();
        await forth();
        expect(said()).toContain("By hand");
        expect(names().undo).toBe("Text");
    });

    test("what the editor cut here is cut in the clip, and both get it back", async () => {
        const whole = upright();
        await applyEdit(path(), [{ op: "cut", from: 12, to: 20 }]);
        await settleFace(clip(), WIDE, "Cut");
        expect(here().clips).toHaveLength(2);
        expect(upright().clips).toEqual(here().clips);
        expect(stepNames(clip().movie, upright()).undo).toBe("Cut");
        await back();
        expect(upright().clips).toEqual(whole.clips);
        expect(here().clips).toEqual(whole.clips);
        await forth();
        expect(upright().clips).toHaveLength(2);
        expect(here().clips).toHaveLength(2);

        // The clip went on in its own shape, so the cut is an older story there and stays.
        const later = [{ op: "text" as const, text: "Later", from: 1, to: 2 }];
        await writeOps(clip().movie, later, "Text");
        expect(await back()).toEqual([expect.stringContaining("own shape")]);
        expect(here().clips).toEqual(upright().clips);
        expect(upright().clips).toHaveLength(2);
        await undoStep(clip().movie);
        await undoStep(clip().movie);
        await settleFace(clip(), WIDE);
        expect(here().clips).toEqual(whole.clips);
    });

    test("a corrected word holds in the clip and here, as one step", async () => {
        const heard = factsOf(factsWith(facts), "word");
        const segments = [heard.slice(0, 4), heard.slice(4)].map((line) => ({
            text: line.map(({ text }) => text).join(" "),
            start: line[0].fromSec,
            end: line.at(-1)?.toSec,
            words: line.map(({ text, fromSec, toSec }) => ({ text, start: fromSec, end: toSec })),
        }));
        writeFileSync(transcriptPathFor(clip().movie), SafeJSON.stringify({ segments }));
        const before = said();
        const { ops, say } = await replaceFix(clip().movie, "konec", "zebra");
        await throughFace(clip(), WIDE, (movie) => correctWords(movie, ops, { say }));
        expect(said().toLowerCase()).toContain("zebra");
        expect(names().undo).toContain("replaced");
        await back();
        expect(said()).toBe(before);
        expect(upright().texts?.some(({ text }) => text.toLowerCase().includes("zebra"))).toBe(false);

        // The same with captions of this shape on a canvas that somebody changed: they follow, in the same step.
        await inFace(clip(), WIDE, (movie) => setCaptions(movie, { styleId: "comic" }));
        await applyEdit(path(), [{ op: "text", text: "By hand", from: 1, to: 3, x: 0.5, y: 0.2, size: 0.1 }]);
        await settleFace(clip(), WIDE, "Text");
        await throughFace(clip(), WIDE, (movie) => correctWords(movie, ops, { say }));
        expect(said().toLowerCase()).toContain("zebra");
        expect(said()).toContain("By hand");
        await back();
        expect(said().toLowerCase()).not.toContain("zebra");
        expect(names()).toMatchObject({ undo: "Text", redo: expect.stringContaining("replaced") });
    });

    test("captions, their size and an effect less are chosen for this shape alone", async () => {
        const [own] = (await faceState(clip(), WIDE)).file.proposals.filter(({ effect }) => effect === CAPTIONS);
        const looks = (edit: EditProject) => [...new Set(edit.texts?.map(({ look }) => look))];
        const before = { list: readProposals(clip().movie), edit: upright() };
        const low = here().texts?.[0];
        expect(own).toMatchObject({ state: "accepted", values: { place: { x: 0.5, y: low?.y } } });

        await inFace(clip(), WIDE, (movie) => setCaptions(movie, { styleId: "comic" }));
        expect(looks(here())).toEqual(["comic"]);
        // They stay low, where the ones of the clip stood.
        expect(Math.abs((here().texts?.[0].y ?? 0) - (low?.y ?? 1))).toBeLessThan(0.06);
        expect((await faceNow(clip(), WIDE)).captions).toBe("by-hand");
        await inFace(clip(), WIDE, (movie) => change(movie, (state) => planTune(state, own.id, { size: 1.2 })));
        expect(here().texts?.[0].size).toBeGreaterThan(low?.size ?? 1);
        expect({ list: readProposals(clip().movie), edit: upright() }).toEqual(before);

        await chooseInFace(clip(), WIDE, "Captions", (now) => captionsBack(now, true));
        expect(here().texts?.[0]).toMatchObject({ size: low?.size, y: low?.y });
        await back();
        expect(looks(here())).toEqual(["comic"]);
        await back();
        await back();
        expect(here().texts?.[0]).toMatchObject({ size: low?.size, y: low?.y });

        await chooseInFace(clip(), WIDE, "No captions", (now) => captionsBack(now, false));
        expect(here().texts ?? []).toEqual([]);
        await back();
        expect(here().texts?.length).toBeGreaterThan(0);
    });

    test("words that he put over the start stay with every other layout", async () => {
        await inFace(clip(), WIDE, (movie) => change(movie, (state) => planHook(state, "Only in the video")));
        const [stretch] = shownScenes(await faceState(clip(), WIDE));

        for (const layout of ["face-fills", "face-beside", "game-corner"] as const) {
            await inFace(clip(), WIDE, (movie) =>
                changeScenes({ movie, streamer: null }, { span: stretch.id, layout })
            );
            expect([layout, said().includes("Only in the video")]).toEqual([layout, true]);
        }

        expect(upright().texts?.some(({ text }) => text === "Only in the video")).toBe(false);
    });

    test("an effect that comes along follows the clip, until somebody takes it out here", async () => {
        const { movie } = clip();
        const { id: zoom } = await acceptZoom();
        const zoomed = async () =>
            (await faceState(clip(), WIDE)).file.proposals.filter(({ effect }) => effect === "punch-in");
        const list = async () => (await zoomed()).filter(({ state }) => state === "accepted").map(({ id }) => id);
        expect(await list()).toEqual([zoom]);
        await reopenProposals(movie, [zoom]);
        expect(await list()).toEqual([]);
        await undoStep(movie);
        expect(await list()).toEqual([zoom]);

        await inFace(clip(), WIDE, (face) => dropProposals(face, [zoom]));
        expect(await list()).toEqual([]);
        await settleFace(clip(), WIDE);
        expect(await list()).toEqual([]);
        const inClip = (await openClip(movie)).file.proposals.find(({ id }) => id === zoom);
        expect(inClip?.state).toBe("accepted");
        await back();
        expect(await list()).toEqual([zoom]);
    });
});
