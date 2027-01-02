import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEdit } from "@app/recorder/lib/movie-client";
import {
    type EditOp,
    projectPathFor,
    readProject,
    wholeProject,
    writeProject,
} from "@genesiscz/utils/recording-editor/project";
import { textLookSchema } from "@genesiscz/utils/recording-editor/text-look";
import { type Clip, saveClip } from "./clip";
import { stepNames, undoStep } from "./clip-state";
import { saveFacts } from "./facts";
import { itemHandlers } from "./service/item-handlers";
import type { ClipDetail } from "./service/protocol";
import { factsWith, SOURCE } from "./test-facts";

describe("the look of one element for others", () => {
    const home = process.env.GENESIS_TOOLS_HOME;
    const clips = new Map<string, Clip>();
    let folder = "";

    const clipOf = (id: string): Clip => {
        const clip = clips.get(id);

        if (!clip) {
            throw new Error(`no clip ${id}`);
        }

        return clip;
    };
    const detail = async (id: string) => ({ clip: clipOf(id) }) as unknown as ClipDetail;
    const items = itemHandlers({ clipOf, detail, changed: () => undefined });
    const edit = (id: string) => readProject(projectPathFor(clipOf(id).movie));
    const texts = (id: string) => edit(id).texts ?? [];
    const lookOf = (id: string, text: string) => {
        const note = texts(id).find((item) => item.text === text);
        return { ...note, drawn: edit(id).looks?.[note?.look ?? ""] };
    };

    async function made(id: string, ops: EditOp[]): Promise<void> {
        const movie = join(folder, `${id}.mp4`);
        writeFileSync(movie, "");
        writeProject(projectPathFor(movie), wholeProject({ video: movie, durationUs: 30_000_000, ...SOURCE }));
        saveFacts({ ...factsWith([]), movie });
        const clip = saveClip({
            version: 1,
            id,
            title: id,
            streamer: "streamer-a",
            language: "cs",
            movie,
            durationSec: 30,
            source: { site: "file", url: null, fromSec: 0, toSec: 30, startedAt: null, chat: null },
            candidateId: null,
            createdAt: "2026-01-02T10:00:00.000Z",
        });
        clips.set(id, clip);
        await applyEdit(movie, ops);
    }

    const hook = (text: string, more: Partial<Extract<EditOp, { op: "text" }>> = {}): EditOp => ({
        op: "text",
        from: 0,
        to: 3,
        text,
        x: 0.4,
        y: 0.3,
        ...more,
    });

    beforeEach(async () => {
        folder = mkdtempSync(join(tmpdir(), "clips-look-"));
        process.env.GENESIS_TOOLS_HOME = join(folder, "home");
        mkdirSync(process.env.GENESIS_TOOLS_HOME);
        await made("one", [
            { op: "look", id: "mine", look: textLookSchema.parse({ fill: { color: "#FF0000" } }) },
            hook("Nobody saw it", { look: "mine", size: 0.09, turn: 6 }),
            { op: "text", from: 8, to: 11, text: "Later", look: "outline" },
        ]);
        await made("two", [hook("What a day", { size: 0.05 }), { op: "text", from: 9, to: 12, text: "A joke" }]);
        await made("three", [hook("He did it", { look: "karaoke", color: "#00FF00" })]);
        await made("four", [{ op: "text", from: 9, to: 12, text: "No hook here" }]);
    });

    afterEach(() => {
        clips.clear();

        if (home === undefined) {
            delete process.env.GENESIS_TOOLS_HOME;
        } else {
            process.env.GENESIS_TOOLS_HOME = home;
        }

        rmSync(folder, { recursive: true, force: true });
    });

    const idOf = (id: string, text: string) => texts(id).find((item) => item.text === text)?.id ?? "";

    test("the look of a hook goes to the hooks of the chosen clips, one undo in each", async () => {
        const from = idOf("one", "Nobody saw it");
        const answer = await items["item.copyLook"]({
            clipId: "one",
            from,
            to: { clips: ["two", "three", "four"] },
        });
        expect("copied" in answer && answer.copied).toEqual([
            { clipId: "two", count: 1, why: null },
            { clipId: "three", count: 1, why: null },
            { clipId: "four", count: 0, why: "This clip has no hook" },
        ]);

        const second = lookOf("two", "What a day");
        expect(second).toMatchObject({ size: 0.09, turn: 6, x: 0.4, y: 0.3, drawn: { fill: { color: "#FF0000" } } });
        expect(lookOf("three", "He did it").color).toBeUndefined();
        expect(lookOf("two", "A joke").look).toBeUndefined();

        expect(stepNames(clipOf("two").movie, edit("two")).undo).toBe("Look of Nobody saw it for one more");
        await undoStep(clipOf("two").movie);
        expect(lookOf("two", "What a day")).toMatchObject({ size: 0.05 });
        expect(lookOf("three", "He did it")).toMatchObject({ size: 0.09 });
    });

    test("each clip says how many of the kind it has before anything is copied", async () => {
        const from = idOf("one", "Nobody saw it");
        const answer = await items["item.takers"]({ clipId: "one", from });
        expect("word" in answer && answer.word).toBe("hook");
        const counts = "clips" in answer ? answer.clips : [];
        expect(Object.fromEntries(counts.map(({ clipId, count }) => [clipId, count]))).toEqual({
            two: 1,
            three: 1,
            four: 0,
        });
    });

    test("in one clip it goes to chosen elements, or to all of its kind", async () => {
        const [from, later] = [idOf("one", "Nobody saw it"), idOf("one", "Later")];
        await items["item.copyLook"]({ clipId: "one", from, to: [later] });
        expect(lookOf("one", "Later")).toMatchObject({ size: 0.09, startUs: 8_000_000 });
        await items["item.copyLook"]({ clipId: "two", from: idOf("two", "What a day"), to: "same-kind" });
        expect(lookOf("two", "A joke").size).toBe(0.05);
        await expect(
            items["item.copyLook"]({ clipId: "four", from: idOf("four", "No hook here"), to: "same-kind" })
        ).rejects.toThrow("no other element of this kind");
    });

    test("a movement comes along at the place and in the time of the other one", async () => {
        const id = idOf("one", "Nobody saw it");
        const key = (at: number, more: object) =>
            items["item.set"]({ clipId: "one", id, values: { key: { at, ...more } } });
        await key(0, { opacity: 0 });
        await key(1, { opacity: 1, x: 0.6 });
        const listed = await items["item.list"]({ clipId: "one" });
        expect(listed.items.find((item) => item.id === id)?.keys).toMatchObject([
            { at: 0, x: 0.4, size: 0.09, opacity: 0, turn: 6, ease: "smooth" },
            { at: 1, x: 0.6, opacity: 1 },
        ]);

        await items["item.copyLook"]({ clipId: "one", from: id, to: [idOf("one", "Later")] });
        expect(lookOf("one", "Later").track).toMatchObject([
            { atUs: 8_000_000, x: 0.5, y: 0.12, opacity: 0 },
            { atUs: 9_000_000, x: 0.7, y: 0.12, opacity: 1 },
        ]);
        // A shorter one gets all of it, only faster: else it would never be seen.
        await items["item.set"]({ clipId: "one", id: idOf("one", "Later"), values: { to: 8.5 } });
        await items["item.copyLook"]({ clipId: "one", from: id, to: [idOf("one", "Later")] });
        expect(lookOf("one", "Later").track?.map(({ atUs }) => atUs)).toEqual([8_000_000, 8_500_000]);
        await items["item.set"]({ clipId: "one", id, values: { moveKey: { at: 1, to: 2 } } });
        await items["item.set"]({ clipId: "one", id, values: { unkey: { at: 0 } } });
        expect(lookOf("one", "Nobody saw it").track?.map(({ atUs }) => atUs)).toEqual([2_000_000]);
    });

    test("the look of a text that stands still stops another one", async () => {
        const [from, later] = [idOf("one", "Nobody saw it"), idOf("one", "Later")];
        const key = (at: number, x: number) =>
            items["item.set"]({ clipId: "one", id: later, values: { key: { at, x } } });
        await key(8, 0.3);
        await key(9, 0.7);
        expect(lookOf("one", "Later").track).toHaveLength(2);
        await items["item.copyLook"]({ clipId: "one", from, to: [later] });
        expect(lookOf("one", "Later").track).toBeUndefined();
    });
});
