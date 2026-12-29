import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { isOutdated, ratedWith } from "./chat-load";
import type { Moment } from "./find-score";
import { asChosen, chooseReason, chooseWord, clipPhrasesFor, matcherFor, ownWords, reasonRows } from "./moment-taste";
import { momentRange } from "./prepare/range";
import type { Reason } from "./reasons";

const before = env.tools.getHome();
let folder = "";

beforeEach(() => {
    if (folder) {
        rmSync(folder, { recursive: true, force: true });
    }

    folder = mkdtempSync(join(tmpdir(), "clips-taste-"));
    env.testing.set("GENESIS_TOOLS_HOME", folder);
});

afterAll(() => {
    env.testing.set("GENESIS_TOOLS_HOME", before);
    rmSync(folder, { recursive: true, force: true });
});

const part = (reason: Reason, score: number, weight: number) => ({
    ...{ signal: reason, reason, score, weight, count: null, fromSec: 0, toSec: 1, say: `${reason} here` },
});
const moment = (peakSec: number, score: number, why: Moment["why"], more: Partial<Moment> = {}): Moment => ({
    ...{ peakSec, fromSec: peakSec - 20, toSec: peakSec + 25, kind: "x", score, why },
    reasons: [...why.map(({ say }) => say), "a note"],
    ...more,
});

test("without a choice nothing changes, and moments of an older kind stay as they are", () => {
    const moments = [moment(500, 9, [part("chat", 0.5, 12), part("laugh", 1, 3)]), moment(100, 4, [])];
    expect(asChosen(moments, "alice")).toEqual(moments);
});

test("dots weigh a reason, none takes it out, and the choice for one streamer wins over the one for all", () => {
    const loud = moment(100, 6, [part("sound", 1, 6)]);
    const both = moment(500, 8, [part("chat", 0.5, 12), part("sound", 0.5, 4)]);
    chooseReason(null, "sound", { dots: 0 });
    // 6 of 8 came from the chat; what is left says only that.
    expect(asChosen([loud, both], "alice")).toMatchObject([{ score: 6, reasons: ["chat here", "a note"] }]);
    chooseReason("alice", "sound", { dots: 3 });
    expect(asChosen([loud, both], "alice").map(({ score }) => score)).toEqual([19.2, 12.4]);
    expect(asChosen([loud, both], "bob")).toHaveLength(1);
    const layers = reasonRows("alice").map(({ reason, layer, dots }) => `${reason} ${layer} ${dots}`);
    expect(layers).toContain("sound streamer 3");
    expect(layers).toContain("chat app 3");
    expect(reasonRows("bob").find(({ reason }) => reason === "sound")).toMatchObject({ layer: "all", dots: 0 });
});

test("his seconds stand around the peak, but not around what viewers cut out", () => {
    chooseReason("alice", "laugh", { beforeSec: 12, afterSec: 30 });
    const clipped = { fromSec: 90, toSec: 110 };
    const [free, cut] = asChosen(
        [moment(500, 9, [part("laugh", 1, 9)]), moment(100, 5, [part("laugh", 1, 5)], { clipped })],
        "alice"
    );
    expect(free).toMatchObject({ fromSec: 488, toSec: 530, around: { beforeSec: 12, afterSec: 30 } });
    expect(cut).toMatchObject({ fromSec: 80, toSec: 125 });
    expect(cut.around).toBeUndefined();

    const within = { fromSec: 0, toSec: 1000 };
    const range = (wish?: { beforeSec: number; afterSec: number }) =>
        momentRange({ peakSec: 500, levels: null, words: null, within, wish });
    expect(range({ beforeSec: 40, afterSec: 30 })).toMatchObject({ fromSec: 460, toSec: 530 });
    expect(range()).toMatchObject({ fromSec: 482, toSec: 504 });
});

test("a word goes on and off, a new one counts, and only an own one goes away", () => {
    expect(matcherFor("alice").kindsOf("KEKW", [])).toEqual(["laugh"]);
    chooseWord("alice", "kekw", "chat", false);
    expect(matcherFor("alice").kindsOf("KEKW", [])).toEqual([]);
    expect(matcherFor("bob").kindsOf("KEKW", [])).toEqual(["laugh"]);
    chooseWord("alice", "KEKW", "chat", true);
    expect(matcherFor("alice").kindsOf("KEKW", [])).toEqual(["laugh"]);

    chooseWord(null, "Zoinks", "chat", true);
    expect(matcherFor("bob").kindsOf("zoinks", [])).toEqual(["hype"]);
    chooseWord("alice", "zoinks", "chat", false);
    expect(ownWords("alice")).toEqual([{ word: "Zoinks", who: "chat", on: false }]);
    expect(matcherFor("alice").kindsOf("zoinks", [])).toEqual([]);
    chooseWord(null, "zoinks", "chat", null);
    expect(ownWords("bob")).toEqual([]);

    chooseWord("alice", "that one goes in", "he", true);
    expect(clipPhrasesFor("alice")).toEqual(["that one goes in"]);
    chooseWord("alice", "That one goes in", "he", false);
    expect(clipPhrasesFor("alice")).toEqual([]);
});

test("a list of moments is made again after he chose something else, and an older one is left alone", () => {
    const vod = { id: "kick-1", site: "kick", chat: null, streamer: "alice" };
    const made = ratedWith(vod);
    expect(isOutdated(vod, made)).toBe(false);
    chooseReason("bob", "laugh", { dots: 3 });
    expect(isOutdated(vod, made)).toBe(false);
    chooseReason("alice", "laugh", { dots: 3 });
    expect(isOutdated(vod, made)).toBe(true);
    expect(isOutdated(vod, { chatStamp: null })).toBe(false);
});

test("a word of the chat and the same word of his go away each on its own", () => {
    chooseWord(null, "zoinks", "chat", true);
    chooseWord(null, "zoinks", "he", true);
    chooseWord(null, "zoinks", "chat", null);
    expect(ownWords(null)).toEqual([{ word: "zoinks", who: "he", on: true }]);
});

test("a word that is off for all can be on for one streamer", () => {
    chooseWord(null, "kekw", "chat", false);
    chooseWord("alice", "kekw", "chat", true);
    expect(matcherFor("alice").kindsOf("KEKW", [])).toEqual(["laugh"]);
    expect(matcherFor("bob").kindsOf("KEKW", [])).toEqual([]);
    chooseWord("alice", "kekw", "chat", false);
    expect(matcherFor("alice").kindsOf("KEKW", [])).toEqual([]);
});
