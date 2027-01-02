import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { aiDataDir } from "@genesiscz/utils/ai/config/paths";
import { setLimit } from "@genesiscz/utils/ai/media/person";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { saveClip } from "./clip";
import { diskUse } from "./disk-use";
import { clipDir, clipsDir } from "./paths";
import { noteRecording } from "./recording";
import type { WhoJob } from "./service/areas/settings/protocol";
import { newVideo } from "./studio/store";
import { savedTitleAccount } from "./titles-door";
import { chooseWho, spendNow, whoRows } from "./who";

const home = process.env.GENESIS_TOOLS_HOME ?? "";
const folder = mkdtempSync(join(tmpdir(), "clips-who-"));

beforeEach(() => {
    env.testing.set("GENESIS_TOOLS_HOME", mkdtempSync(join(folder, "home-")));
});

afterAll(() => {
    env.testing.set("GENESIS_TOOLS_HOME", home);
    rmSync(folder, { recursive: true, force: true });
});

function accounts(...rows: Array<[name: string, provider: string, mode: string]>): void {
    mkdirSync(aiDataDir(), { recursive: true });
    const saved = rows.map(([name, provider, mode]) => {
        return { id: `acc_${name}`, name, provider, billing: { mode }, enabled: true, credentials: {} };
    });
    const defaults = { account: {}, task: {}, app: {} };
    writeFileSync(join(aiDataDir(), "config.json"), SafeJSON.stringify({ version: 4, accounts: saved, defaults }));
}

const rowOf = async (job: WhoJob) => {
    const row = (await whoRows()).find((item) => item.job === job);

    if (!row) {
        throw new Error(job);
    }

    return row;
};
const yes = { confirmed: true };

describe("who does what", () => {
    test("without an account this Mac does what it can, and each other row says why nobody does it", async () => {
        accounts();
        const rows = new Map((await whoRows()).map((row) => [row.job, row]));
        expect([...rows.keys()]).toEqual(["words", "look", "titles", "script", "voice", "pictures", "motion"]);
        expect(rows.get("words")).toMatchObject({ now: { title: "This Mac", costs: "free" }, why: null });
        expect(rows.get("titles")).toMatchObject({
            now: null,
            why: "You have no Claude subscription in GenesisTools.",
        });
        expect(rows.get("voice")?.now).toMatchObject({
            price: "free",
            note: "Apple does not let you publish this voice.",
        });
        expect(rows.get("script")).toMatchObject({ now: null, why: "It needs the account of the titles." });
        expect(rows.get("pictures")).toMatchObject({ now: null, why: "None of your AI accounts makes pictures." });
    });

    test("titles go to a Claude subscription and to nobody else", async () => {
        accounts(["work", "anthropic-sub", "subscription"], ["paid", "anthropic", "metered"]);
        const { now, why, choices } = await rowOf("titles");
        expect([now, why]).toEqual([null, "No Claude account is chosen yet."]);
        expect(choices).toMatchObject([{ title: "Claude Sonnet 5.6", account: "work", price: "in your plan" }]);
        await expect(chooseWho("titles", choices[0].id, { confirmed: false })).rejects.toThrow("Say yes to it first");
        await expect(chooseWho("titles", null, yes)).rejects.toThrow("Somebody has to do this");
        await chooseWho("titles", choices[0].id, yes);
        expect(await savedTitleAccount()).toBe("acc_work");
        expect((await rowOf("titles")).now?.account).toBe("work");
        expect(await rowOf("script")).toMatchObject({ now: { account: "work" }, why: null, choices: [] });
    });

    test("a picture costs money: the price is seen first, the limit still holds, and a new video knows the maker", async () => {
        accounts(["art", "xai", "metered"]);
        const off = await rowOf("pictures");
        expect([off.now, off.why]).toEqual([null, "Off, because your limit is $0."]);
        expect(off.choices).toMatchObject([{ account: "art", costs: "money", price: "$0.02 for a picture" }]);
        const { id } = off.choices[0];
        await expect(chooseWho("pictures", id, { confirmed: false })).rejects.toThrow("$0.02 for a picture");
        expect((await rowOf("pictures")).now).toBeNull();

        await chooseWho("pictures", id, yes);
        expect(await rowOf("pictures")).toMatchObject({ now: { id }, why: "Off, because your limit is $0." });
        await setLimit(5);
        expect(spendNow()).toMatchObject({ limitUsd: 5, usedUsd: 0, since: expect.any(String) });
        expect((await rowOf("pictures")).why).toBeNull();

        const motion = await rowOf("motion");
        const best = motion.choices.find(({ title }) => title === "Grok Imagine");
        await chooseWho("motion", best?.id ?? "", yes);
        const { makers } = (await newVideo({ series: "science", question: "Why?" })).series;
        expect(makers.picture).toMatchObject({ accountId: "acc_art", provider: "xai" });
        // A try of a movement is small, because it costs money too.
        expect([makers.motionDraft?.size, makers.motion?.size]).toEqual(["480p", "1080p"]);

        accounts();
        expect(await rowOf("pictures")).toMatchObject({ now: null, choices: [] });
        await chooseWho("pictures", null, { confirmed: false });
        accounts(["art", "xai", "metered"]);
        expect((await rowOf("pictures")).why).toBe("Nobody is chosen.");
    });
});

test("a voice that has to be loaded says so with its size, and choosing it saves nothing", async () => {
    accounts();
    const { choices } = await rowOf("voice");
    const supertonic = choices.find(({ title }) => title === "Supertonic 3");
    expect(supertonic).toMatchObject({ price: expect.stringMatching(/^free, 380.* to load$/) });
    expect(supertonic?.note).toContain("Supertonic 3 is not on this Mac yet");
    await expect(chooseWho("voice", supertonic?.id ?? "", yes)).rejects.toThrow("from its series");
});

test("the disk is counted for each streamer: his clips, his recordings and the pictures that prove a change", async () => {
    const put = (path: string, kilobytes: number) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, Buffer.alloc(kilobytes * 1024, 1));
    };

    for (const [id, streamer] of [
        ["a-1", "alice"],
        ["b-1", null],
    ] as const) {
        put(join(clipDir(id), "movie.mp4"), 400);
        saveClip({
            ...{ version: 1, id, title: id, streamer, language: null, movie: join(clipDir(id), "movie.mp4") },
            ...{ durationSec: 3, candidateId: null, createdAt: new Date().toISOString() },
            source: { site: "file", url: null, fromSec: 0, toSec: 3, chat: null },
        });
    }

    put(join(clipDir("a-1"), "agent", "proof-1.mp4"), 200);
    put(clipsDir("vods", "twitch-1", "chat.jsonl"), 800);
    const url = "https://www.twitch.tv/videos/1";
    noteRecording({ id: "twitch-1", site: "twitch", url, title: "Night", streamer: "alice" });
    // The clock saw this one, and nothing of it is here.
    noteRecording({ id: "twitch-2", site: "twitch", url, title: "Day", streamer: "alice" });
    put(clipsDir("sounds", "boom.wav"), 40);

    const { streamers, other, bytes, freeBytes, folder: root } = await diskUse();
    const [alice, nobody, ...more] = streamers;
    expect(more).toEqual([]);
    expect(alice).toMatchObject({ streamer: "alice", name: "alice" });
    expect(alice.clips).toMatchObject({ count: 1, folders: [clipDir("a-1")] });
    expect(alice.recordings).toMatchObject({ count: 1, folders: [clipsDir("vods", "twitch-1")] });
    expect(alice.proofs).toMatchObject({ count: 1, folders: [join(clipDir("a-1"), "agent")] });
    expect(alice.recordings.bytes).toBeGreaterThan(alice.clips.bytes);
    expect(nobody).toMatchObject({ streamer: null, name: null, recordings: { count: 0, bytes: 0 } });
    expect(other.folders).toContain(join(root, "sounds"));
    expect(bytes).toBe(alice.bytes + nobody.bytes + other.bytes);
    expect(freeBytes).toBeGreaterThan(0);
});
