import { beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { projectPathFor, readProject, wholeProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import { toolGroup } from "../../mcp/genesis-tools";
import { readClip, saveClip } from "../clip";
import { proposeForMovie } from "../clip-proposals";
import { switchEffect } from "../effect-settings";
import { type Fact, saveFacts } from "../facts";
import { overlap } from "../place-text";
import { readPostChoice } from "../post-choice";
import { closeness, factsWith, HEAD, heads, SOURCE, speech, WEBCAM } from "../test-facts";
import { drawnTexts } from "./checks/evidence";
import { saveCheck } from "./checks/saved";
import { finishClip, putExport } from "./finish";
import { type ClipHandle, clipHandle } from "./handle";
import { shownIn, viewsAt } from "./views";

/** Pictures need the app; these tests only change the clip. */
const eyes = { show: async () => undefined };
const blind = { still: false };

const FACTS: Fact[] = [
    { kind: "webcam-box", fromSec: 0, toSec: 30, box: WEBCAM, score: 1 },
    ...heads(0, 30, () => HEAD, null),
    { kind: "sound", label: "laugh", fromSec: 12, toSec: 13.4, score: 0.9 },
    { kind: "sound", label: "laugh", fromSec: 22, toSec: 23, score: 0.3 },
    ...speech(5, "Tohle nejde. To přece nikdo nečekal, ani já ne."),
];

let movie = "";
let clip: ClipHandle;
const edit = () => readProject(projectPathFor(movie));

beforeEach(async () => {
    movie = join(mkdtempSync(join(tmpdir(), "clips-agent-")), "streamer-a.mp4");
    writeFileSync(movie, "");
    writeProject(projectPathFor(movie), wholeProject({ video: movie, durationUs: 30_000_000, ...SOURCE }));
    saveFacts({ ...factsWith(FACTS), movie });
    const { id } = saveClip({
        version: 1,
        id: "streamer-a-1",
        title: "A long night | !sub !donate",
        streamer: "streamer-a",
        language: "cs",
        movie,
        durationSec: 30,
        source: { site: "file", url: null, fromSec: 0, toSec: 30, chat: null },
        candidateId: null,
        createdAt: "2026-01-02T10:00:00.000Z",
    });
    clip = clipHandle(id, eyes);
    await clip.take("face-over-game-0", blind);
});

describe("an agent changes a clip", () => {
    it("a dry run tells what would be and writes nothing, and the same call without it does it", async () => {
        // The director keeps only one strong effect near the laugh, and the replay is the stronger of the two.
        switchEffect("instant-replay", false);
        switchEffect("reaction-first", false);
        await proposeForMovie(movie);
        const [zoom] = (await clip.effects({ state: "offered" })).filter((row) => row.id.startsWith("punch-in"));
        const tried = await clip.effect("punch-in").set({ strength: 1.4 }, { dry: true, still: false });
        expect(tried).toMatchObject({ dry: true, changed: [expect.stringContaining("new: layer Closer to the face")] });
        expect(closeness(edit())).toEqual([]);
        const done = await clip.effect("punch-in").set({ strength: 1.4 });
        expect(done.changed).toEqual(tried.changed);
        expect(closeness(edit())).toEqual([1.4]);
        expect((await clip.effect(zoom.id).info()).set.strength).toMatchObject({ is: 1.4, takes: "1.05 to 2.2 times" });
        expect((await clip.undo()).changed[0]).toContain("gone: layer Closer to the face");
        expect(closeness(edit())).toEqual([]);
        switchEffect("instant-replay", true);
    });

    it("an MCP host may write the options beside the parameters, and a dry run stays dry", async () => {
        const { clips_change: change } = toolGroup().entries;
        await change.handler({ clip: clip.id, method: "cut", params: { from: 3, to: 4, dry: true, still: false } });
        expect(edit().clips).toHaveLength(1);
        await change.handler({ clip: clip.id, method: "cut", params: { from: 3, to: 4 } });
        expect(edit().clips).toHaveLength(2);
    });

    it("an effect that did not come says why, comes where it is put, and goes again", async () => {
        const all = await clip.why();
        expect(all).toMatchObject({
            came: expect.arrayContaining([expect.objectContaining({ effect: "face-over-game" })]),
            byHand: expect.stringContaining("punch-in"),
        });
        expect(await clip.why("chat-storm")).toMatchObject({ came: false });
        await clip.add("punch-in", { at: 22.4, strength: 1.2 });
        expect(closeness(edit())).toHaveLength(1);
        expect((edit().layers?.media.at(-1)?.startUs ?? 0) / 1e6).toBeWithin(20, 23);
        await expect(clip.add("punch-in", { at: 22.4 })).rejects.toThrow(/stands there already\. It can stand at /);
        await clip.remove("punch-in");
        expect(closeness(edit())).toEqual([]);
        await expect(clip.effect("chat-storm").set({})).rejects.toThrow('why("chat-storm") says why');
        await expect(clip.effect("punch").info()).rejects.toThrow("No effect punch here. In the clip or offered:");
    });

    it("tells and changes when an effect comes, and the big switches", async () => {
        const now = await clip.effect("punch-in").when();
        expect(now.comes).toContain("laugh");
        expect("moments" in now && now.moments.filter((moment) => moment.came)).toHaveLength(1);
        const { layout, chat } = (await clip.look()) as Record<
            string,
            { is: unknown; takes: unknown[]; not?: string[] }
        >;
        expect(layout).toMatchObject({ is: "steady", takes: ["steady", "moving", "face", "whole"] });
        expect(chat.not?.[0]).toContain("No chat");
        const face = await clip.look({ layout: "face", still: false });
        expect(face).toMatchObject({ did: "set layout to face" });
        expect(edit().layers?.media.map((layer) => layer.name)).toEqual(["Face"]);
    });

    it("tells the signals of the clip, and what never happens", async () => {
        const { signals, quiet } = await clip.signals({ least: 0.5 });
        expect(signals.find((row) => row.signal === "laugh")?.moments).toEqual([
            { from: 12, to: 13.4, strong: 0.9, sure: 0.9, what: "somebody laughs for 1.4 s" },
        ]);
        expect(signals.every((row) => row.moments.length > 0)).toBe(true);
        expect(quiet?.split(", ")).toContain("shout");
        expect((await clip.signals({ signal: "shout" })).signals).toMatchObject([{ none: "nobody shouts" }]);
        await expect(clip.signals({ signal: "joy" })).rejects.toThrow("There are: laugh, shout");
    });

    it("a text takes a style of the captions, and a wrong one is answered with the names", async () => {
        await clip.text("Co se to stalo", { from: 1, to: 4, look: "yellow-punch" });
        const [{ note }] = drawnTexts(edit());
        expect(note.look).toBe("yellow-punch");
        await expect(clip.text("Co", { look: "yelow" })).rejects.toThrow("yellow-punch");
        expect((await clip.info()).title).toBe("A long night");
    });

    it("a text goes where no face is, and says so when there is no room", async () => {
        await clip.text("Co se to stalo", { from: 1, to: 4 });
        const [{ box }] = drawnTexts(edit());
        const [face] = shownIn(viewsAt(edit(), 2), HEAD);
        expect(face.view.name).toBe("Face");
        expect(overlap(face.box, box)).toBe(false);
        expect(box.y).toBeWithin(0.1, 0.8);
        const long = "This is a sentence that is much too long for one single text in a small upright picture ".repeat(
            2
        );
        await expect(clip.text(long, { size: 0.12 })).rejects.toThrow("No free place is large enough");
    });

    it("lays the clip out by a webcam window that somebody saw and the scan did not find", async () => {
        const { facts } = factsWith(FACTS.filter((fact) => fact.kind !== "webcam-box"));
        saveFacts({ ...factsWith(facts), movie });
        expect((await clip.layouts()).stretches).toMatchObject([{ from: 0, webcam: null }]);
        const names = () => (edit().layers?.media ?? []).map((layer) => layer.name).sort();
        await clip.layout("whole");
        expect(names()).not.toContain("Face");
        await clip.layout("auto");
        expect(await clip.webcam(WEBCAM)).toMatchObject({ did: expect.stringContaining("webcam that you named") });
        expect(names()).toEqual(["Face", "Game"]);
        const { stretches, can } = await clip.layouts();
        expect(stretches).toMatchObject([{ layout: "split", webcam: { x: WEBCAM.x } }]);
        expect(can.join("\n")).toContain("small-camera: The game fills the picture");
        expect(await clip.layout("game-full")).toMatchObject({ did: "layout game-full for the whole clip" });
        expect(names()).not.toContain("Face");
        expect((await clip.layouts(3)).stretches[0]).toMatchObject({ layout: "game-full", chosen: true });
        await clip.layout("auto");
        expect(names()).toEqual(["Face", "Game"]);
        await expect(clip.layout("two-cameras", { at: 3 })).rejects.toThrow("cannot be here");
    });

    it("takes a text out by its id, and a wrong operation is answered with the right one", async () => {
        await clip.text("wait for it", { from: 1, to: 4 });
        const [{ id }] = (await clip.info()).texts;
        await expect(clip.apply([{ op: "removeText", id }])).rejects.toThrow("untext (takes a text out)");
        await expect(clip.apply([{ op: "cut", from: 2 }])).rejects.toThrow("Example: { op:");
        expect((await clip.remove(id)).changed).toEqual(['gone: text "wait for it", 1 to 4 s']);
        await expect(clip.remove(["nothing-1", "nothing-2"])).rejects.toThrow("In the clip or offered");
    });

    it("a text keeps off what the stream itself writes into the picture", async () => {
        const plain = await clip.text("wait for it", { from: 1, to: 4 });
        const [{ box }] = drawnTexts(edit());
        expect(plain.changed).toHaveLength(1);
        await clip.undo();
        const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        const under = viewsAt(edit(), 2).findLast(
            ({ stands }) => middle.y > stands.y && middle.y < stands.y + stands.height
        );
        const { shows, stands } = under ?? viewsAt(edit(), 2)[0];
        const line = {
            x: shows.x + ((middle.x - stands.x) / stands.width) * shows.width - 0.03,
            y: shows.y + ((middle.y - stands.y) / stands.height) * shows.height - 0.01,
            width: 0.06,
            height: 0.02,
        };
        const written: Fact = {
            kind: "screen-text",
            atSec: 0,
            toSec: 30,
            readings: 9,
            box: line,
            text: "streamer-a.tv",
        };
        saveFacts({ ...factsWith([...FACTS, written]), movie });
        await clip.text("wait for it", { from: 1, to: 4 });
        const [{ box: moved }] = drawnTexts(edit());
        const [there] = shownIn(viewsAt(edit(), 2), line);
        expect(overlap(there.box, moved)).toBe(false);
    });

    it("changes the look of the captions, and names a wrong style", async () => {
        const words =
            '{"segments":[{"start":5,"end":7,"text":"This does not work."},{"start":8,"end":10,"text":"Nobody saw it."}]}';
        writeFileSync(movie.replace(/mp4$/u, "transcript.json"), words);
        const none = await clip.captions();
        expect(none).toMatchObject({ now: null, styles: expect.arrayContaining([expect.stringContaining("karaoke")]) });
        expect(await clip.captions("karaoke")).toMatchObject({ did: "captions in the style karaoke" });
        expect(await clip.captions()).toMatchObject({ now: { style: "karaoke", stands: "still" } });
        expect((edit().texts ?? []).length).toBeGreaterThan(0);
        await expect(clip.captions("karaokee")).rejects.toThrow("karaoke");
    });

    it("trims inside its movie and back out, and names why there is no more", async () => {
        expect((await clip.trim({ from: 2, to: 20 })).seconds).toBe(18);
        expect((await clip.trim({ from: 1 })).seconds).toBe(19);
        expect((await clip.info()).plays).toBe("1 to 20 s");
        await expect(clip.trim({ from: -3 })).rejects.toThrow("This clip came as a file");
    });

    it("does what a finding proposes, and says when there is nothing ready", async () => {
        const base = { sec: 3, plays: 3, sees: "", weight: "fix" as const };
        saveCheck(clip.id, [
            { ...base, id: "too-quiet-0", fix: "makes it louder", ops: [{ op: "volume", volume: 1.5 }] },
            { ...base, id: "restless-3", fix: "one calm layout", look: { layout: "face" } },
            { ...base, id: "dark-3", advice: "Take another moment" },
        ]);
        await expect(clip.fix("dark-3")).rejects.toThrow("Take another moment");
        await expect(clip.fix("gone-1")).rejects.toThrow("It has: too-quiet-0, restless-3, dark-3");
        const done = await clip.fix(["too-quiet-0", "restless-3"]);
        expect(done.did).toContain("in 2 steps");
        expect(edit().audio.volume).toBe(1.5);
        expect(edit().layers?.media.map((layer) => layer.name)).toEqual(["Face"]);
    });

    it("an undo takes back a choice that changed no picture, and not the change before it", async () => {
        await clip.add("punch-in", { at: 22.4, strength: 1.2 });
        const choice = await clip.look({ chat: "none", still: false });
        expect(choice).toMatchObject({ changed: ["nothing in the picture or the sound"] });
        await clip.undo();
        expect(closeness(edit())).toHaveLength(1);
        expect(await clip.look()).toMatchObject({ chat: { is: "few" } });
        await clip.undo();
        expect(closeness(edit())).toEqual([]);
        await clip.redo();
        expect(closeness(edit())).toHaveLength(1);
    });

    it("an undo past a text still knows which effects are in the clip", async () => {
        await clip.layout("whole");
        await clip.layout("split");
        await clip.text("wait for it", { from: 1, to: 4 });
        await clip.layout("whole");
        await clip.layout("split");
        const inside = async () => (await clip.effects({ state: "in" })).map((row) => row.id);
        const all = await inside();
        expect(all).toContain("face-over-game-0");

        for (let step = 0; step < 4; step++) {
            await clip.undo();
        }

        expect(drawnTexts(edit())).toHaveLength(0);
        expect(await inside()).toEqual(all);
    });

    it("moves a part of the picture only in the seconds of the fault", async () => {
        const game = (sec: number) => viewsAt(edit(), sec).find((view) => view.name === "Game")?.shows;
        const before = game(3);
        const [{ shows }] = viewsAt(edit(), 3).filter((view) => view.name === "Game");
        const moved = { ...shows, x: shows.x - 0.04 };
        saveCheck(clip.id, [
            {
                ...{ id: "strip-12", sec: 12, plays: 12, sees: "", weight: "fix" as const },
                fix: "moves the game off the strip",
                parts: { from: 10, to: 16, boxes: { game: moved } },
            },
        ]);
        await clip.fix("strip-12");
        const { stretches } = await clip.layouts();
        expect(stretches.map(({ from, to }) => [from, to])).toEqual([
            [0, 10],
            [10, 16],
            [16, 30],
        ]);
        expect(game(12)?.x).toBeCloseTo(moved.x, 2);
        expect(game(3)).toEqual(before);
        expect(game(20)).toEqual(before);
        await clip.undo();
        expect(game(12)).toEqual(before);
        // What is cut out may have the fault too, so the repair goes on to the border behind it.
        await clip.cut(16.5, 30);
        await clip.fix("strip-12");
        expect((await clip.layouts()).stretches.map(({ from, to }) => [from, to])).toEqual([
            [0, 10],
            [10, 30],
        ]);
    });

    it("a correction builds the captions again with what was set, and one undo takes all of it back", async () => {
        const words = speech(5, "Tohle nejde. To přece nikdo nečekal, ani já ne.");
        const spoken = words.flatMap((fact) => (fact.kind === "word" ? [fact] : []));
        writeFileSync(
            movie.replace(/mp4$/u, "transcript.json"),
            SafeJSON.stringify(
                {
                    segments: [
                        {
                            start: spoken[0].fromSec,
                            end: spoken[spoken.length - 1].toSec,
                            text: spoken.map((fact) => fact.text).join(" "),
                            words: spoken.map((fact) => ({ word: fact.text, start: fact.fromSec, end: fact.toSec })),
                        },
                    ],
                },
                { strict: true }
            )
        );
        await clip.captions("green-light", blind);
        const shown = () => (edit().texts ?? []).map((text) => text.text).join(" ");
        expect(shown()).toContain("nikdo");
        const answer = await clip.words.replace("nikdo", "nihdo", blind);
        expect(answer).toMatchObject({ replaced: 1 });
        expect(shown()).toContain("nihdo");
        expect(shown()).not.toContain("nikdo");
        expect(edit().texts?.[0].look).toBe("green-light");
        await clip.undo();
        expect(shown()).toContain("nikdo");
        expect(edit().transcript).toBeUndefined();
    });

    it("corrects a line of the words, and tells who has none", async () => {
        const told: string[] = [];
        const listening = clipHandle(clip.id, { ...eyes, say: (text) => told.push(text) });
        expect(await listening.words()).toEqual([]);
        expect(told).toEqual([expect.stringContaining("needs the owner's yes")]);
        writeFileSync(
            movie.replace(/mp4$/u, "transcript.json"),
            '{"segments":[{"start":5,"end":7,"text":"Tohle nejde."},{"start":8,"end":10,"text":"Ani ja ne."}]}'
        );
        await clip.words.fix(2, "Ani já ne.");
        expect(await clip.words({ from: 7.5 })).toEqual([{ n: 2, from: 8, to: 10, text: "Ani já ne.", fixed: true }]);
    });
});

describe("an export that cannot write its caption", () => {
    it("leaves no movie that would refuse the next try", () => {
        const folder = mkdtempSync(join(tmpdir(), "clips-pair-"));
        const [made, target] = [join(folder, "made.mp4"), join(folder, "out.mp4")];
        writeFileSync(made, "movie");
        const words = join(folder, "out.txt");
        writeFileSync(words, "a person's own words");
        const put = () => putExport({ made, target, words, caption: "new", replace: false });
        expect(put).toThrow("EEXIST");
        expect(existsSync(target)).toBe(false);
        expect(readFileSync(words, "utf8")).toBe("a person's own words");
    });
});

describe("an export that is refused", () => {
    it("leaves the title of the post as it was", async () => {
        const to = mkdtempSync(join(tmpdir(), "clips-export-"));
        writeFileSync(join(to, "taken.mp4"), "");
        const asked = finishClip(readClip("streamer-a-1"), { to, name: "taken", title: "A new title" });
        await expect(asked).rejects.toThrow("is there already");
        expect(readPostChoice(movie).title).toBeNull();
    });
});
