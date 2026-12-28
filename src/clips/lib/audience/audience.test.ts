import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { type ClipInput, saveClip } from "../clip";
import { proposeForMovie } from "../clip-proposals";
import { openClip, redoStep, stepNames, undoStep } from "../clip-state";
import { madeItems } from "../edit-takes";
import { type Fact, saveFacts } from "../facts";
import { type Proposal, readProposals, saveProposals } from "../proposals";
import { ensureSounds, soundPath } from "../sounds";
import { factsWith, HEAD, heads, SOURCE, speech, WEBCAM } from "../test-facts";
import { change, planAdd, planLook, planTune } from "../tune";
import { FIRST_SEC } from "./app-rules";
import { LETTER_WAYS, letterWay } from "./letter-ways";
import { judgeWord } from "./own-swears";
import { planDue, planGiveBack, planTurn } from "./plan";
import { shownAudience } from "./shown";
import { splitBleeps } from "./split-old";

const FOLDER = mkdtempSync(join(tmpdir(), "clips-audience-"));
const TONE = join(FOLDER, "tone.mp4");
let count = 0;
let movie = "";

/** "hovno" at 2.2 s and "prdel" at 20.6 s are mild, "kurva" at 10.9 s and "kokot" at 20.3 s are strong. */
const WORDS: Fact[] = [
    ...speech(1, "to je fakt ale hovno co", 0.3),
    ...speech(10, "a tohle je kurva vážně moc", 0.3),
    ...speech(19, "nebo ne ty jsi kokot prdel jeden", 0.3),
];
const STREAM: Fact[] = [
    { kind: "webcam-box", fromSec: 0, toSec: 30, box: WEBCAM, score: 1 },
    ...heads(0, 30, () => HEAD),
    ...WORDS,
];

beforeAll(async () => {
    const [picture, sound] = ["color=gray:s=192x108:r=5:d=30", "sine=f=300:d=30:r=16000"];
    await runVideoCommand({
        command: [
            ...["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", picture, "-f", "lavfi", "-i", sound],
            ...["-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", TONE],
        ],
    });
});
afterAll(() => rmSync(FOLDER, { recursive: true, force: true }));

beforeEach(() => {
    process.env.GENESIS_TOOLS_HOME = join(FOLDER, `home-${count++}`);
    const folder = join(process.env.GENESIS_TOOLS_HOME, "clip");
    mkdirSync(folder, { recursive: true });
    movie = join(folder, "movie.mp4");
    copyFileSync(TONE, movie);
    writeProject(projectPathFor(movie), wholeProject({ video: movie, durationUs: 30_000_000, ...SOURCE }));
    const clip: ClipInput = {
        ...{ version: 1, id: "streamer-a-moment-1", title: "Streamer A", streamer: "streamer-a", language: "cs" },
        ...{ movie, durationSec: 30, candidateId: null, createdAt: "2026-01-02T10:00:00.000Z" },
        source: { site: "file", url: null, fromSec: 0, toSec: 30, chat: null },
    };
    saveClip(clip);
    saveFacts({ ...factsWith(STREAM), movie });
});

const edit = () => readProject(projectPathFor(movie));
const muted = () =>
    (edit().audio.lanes ?? []).flatMap((lane) => lane.mutedRanges ?? []).map(({ startUs }) => startUs / 1e6);
const written = () => (edit().texts ?? []).map(({ text }) => text).join(" ");
const audience = async () => shownAudience(await openClip(movie));
/** "k" hidden, "k" with a "+" when he said so himself; a word that is heard has small letters. */
const shown = async () =>
    (await audience()).words
        .map(({ text, hidden, by }) => `${hidden ? text.toUpperCase() : text}${by === "hand" ? "+" : ""}`)
        .join(" ");
const level = (id: "raw" | "grown-ups" | "every-app" | "with-children") =>
    change(movie, (state) => planLook(state, { audience: id }));
const turn = (at: number, hidden: boolean | null) => change(movie, (state) => planTurn(state, [at], hidden));

describe("who may watch it", () => {
    test("each level hides its words, says so before, and is one step of the undo", async () => {
        const { levels, open } = await audience();
        expect(levels.map(({ say }) => say)).toEqual([
            "Changes nothing in this clip.",
            "Hides 2 words.",
            "Hides 3 words.",
            "Hides 4 words.",
        ]);
        // Nobody has used the level on this clip yet, and a look at it changes nothing.
        expect(open).toHaveLength(2);
        expect(muted()).toEqual([]);

        for (const [id, words] of [
            ["raw", "hovno kurva kokot prdel"],
            ["grown-ups", "hovno KURVA KOKOT prdel"],
            ["every-app", "HOVNO KURVA KOKOT prdel"],
            ["with-children", "HOVNO KURVA KOKOT PRDEL"],
        ] as const) {
            const before = await shown();
            await level(id);
            expect(await shown()).toBe(words);
            expect(muted()).toHaveLength(words.match(/\p{Lu}{3,}/gu)?.length ?? 0);
            await undoStep(movie);
            expect(await shown()).toBe(before);
            await redoStep(movie);
            expect(await shown()).toBe(words);
        }
    });

    test("a word is hidden from its own start, and two words side by side are two sounds that do not meet", async () => {
        await level("with-children");
        const ranges = (edit().audio.lanes ?? []).flatMap((lane) => lane.mutedRanges ?? []);
        const [, , first, second] = ranges.sort((a, b) => a.startUs - b.startUs);
        expect(first.startUs / 1e6).toBeCloseTo(20.13);
        expect(first.endUs).toBeLessThanOrEqual(second.startUs);
        expect(edit().audio.voiceovers).toHaveLength(4);
    });

    test("the start counts in what plays, so a cut before a word brings it into the first seconds", async () => {
        await level("every-app");
        await turn(2.3, null);
        await applyEdit(movie, [{ op: "cut", from: 1, to: 17 }]);
        expect(20.5 - 16).toBeLessThan(FIRST_SEC);
        const { words } = await audience();
        expect(words.map(({ text, wanted }) => [text, wanted])).toEqual([
            ["kokot", true],
            ["prdel", true],
        ]);
    });

    test("his hand is stronger than the level, and one key gives everything back", async () => {
        await level("grown-ups");
        await turn(11, false);
        expect(await shown()).toBe("hovno kurva+ KOKOT prdel");
        await turn(2.3, true);
        await level("with-children");
        expect(await shown()).toBe("HOVNO kurva+ KOKOT PRDEL");
        expect((await audience()).levels[0].say).toContain("because you said so");
        await level("raw");
        expect(await shown()).toBe("HOVNO+ kurva kokot prdel");
        await level("grown-ups");
        expect((await audience()).byHand).toBe(2);
        await change(movie, planGiveBack);
        expect(await shown()).toBe("hovno KURVA KOKOT prdel");
    });

    test("a click back to what the level says follows the level again", async () => {
        await level("grown-ups");
        await turn(11, false);
        await turn(11, true);
        expect((await audience()).byHand).toBe(0);
        await level("raw");
        expect(await shown()).toBe("hovno kurva kokot prdel");
    });

    test("a harmless word can be hidden for a joke, and its bar stays when it is heard again", async () => {
        await turn(10.4, true);
        expect(await shown()).toBe("hovno TOHLE+ kurva kokot prdel");
        expect(stepNames(movie, edit()).undo).toBe("Hide “tohle”");
        await turn(10.4, false);
        expect(await shown()).toBe("hovno tohle kurva kokot prdel");
        await turn(10.4, null);
        expect(await shown()).toBe("hovno kurva kokot prdel");
        await expect(
            turn(10.4, true).then(() => applyEdit(movie, [{ op: "cut", from: 9, to: 12 }]))
        ).resolves.toBeDefined();
        await expect(turn(10.4, true)).rejects.toThrow("cut out of the clip");
    });

    test("the captions write what is heard, and dots where it is hidden", async () => {
        await change(movie, (state) => planAdd(state, "acting-captions", 1));
        expect(written()).toContain("kurva");
        await level("grown-ups");
        expect(written()).toContain("k••••");
        expect(written()).not.toContain("kurva");
        expect(written()).toContain("prdel");
        const { proposal } = (await audience()).words[1];
        await change(movie, (state) => planTune(state, proposal ?? "", { letters: "word" }));
        expect(written()).toContain("píp");
        await turn(11, false);
        expect(written()).toContain("kurva");
        // A new way to hide a word is kept for the next time.
        await turn(11, true);
        expect(written()).toContain("píp");
    });

    test("a line that he typed loses the hidden word and nothing else", async () => {
        await change(movie, (state) => planAdd(state, "acting-captions", 1));
        const captions = (await openClip(movie)).file.proposals.find((item) => item.effect === "acting-captions");
        const lines = [{ fromSec: 10, toSec: 11.8, text: "Tohle je KURVA hustý" }];
        await change(movie, (state) => planTune(state, captions?.id ?? "", { lines }));
        await level("grown-ups");
        expect(written()).toContain("Tohle je k•••• hustý");
    });

    test("how freely the director works does not decide about words", async () => {
        await level("grown-ups");
        await change(movie, (state) => planLook(state, { mode: "wild" }));
        expect(await shown()).toBe("hovno KURVA KOKOT prdel");
        expect(
            (await proposeForMovie(movie)).proposals.filter(
                (item) => item.state === "proposed" && item.effect === "bleep"
            )
        ).toEqual([]);
    });

    test("a part that he muted in the editor is hidden by his hand, and a click gives it back", async () => {
        await level("raw");
        await applyEdit(movie, [{ op: "audioMute", id: "movie-0", from: 10.85, to: 11.25 }]);
        expect(await shown()).toBe("hovno KURVA+ kokot prdel");
        await turn(11, false);
        expect(muted()).toEqual([]);
    });

    test("what he says about a word holds for this streamer or for all, and can be taken back", async () => {
        const words = async () => (await audience()).words.map(({ text }) => text);
        judgeWord("Kurva!", false, { scope: "streamer", streamer: "streamer-a" });
        judgeWord("moc", true, { scope: "all" });
        expect(await words()).toEqual(["hovno", "moc", "kokot", "prdel"]);
        judgeWord("moc", false, { scope: "streamer", streamer: "streamer-a" });
        judgeWord("kurva", null, { scope: "streamer", streamer: "streamer-a" });
        expect(await words()).toEqual(["hovno", "kurva", "kokot", "prdel"]);
    });
});

describe("a list from before each word was its own", () => {
    const [name, fromSec, toSec] = ["duck", 20.13, 20.97] as const;
    const part = (from: number, to: number): EditOp[] => [
        { op: "audioMute", id: "movie-0", from, to },
        { op: "voiceover", at: from, file: soundPath(name, to - from), volume: 0.4, label: `Bleep: ${name}` },
    ];
    /** Made in each test, because the path of a sound is below the home of the test. */
    const oldOne = (): Proposal => {
        const ops = [...part(10.83, 11.27), ...part(fromSec, toSec)];
        return {
            ...{ id: "bleep-109", effect: "bleep", atSec: 10.83, toSec, momentSec: 10.9, size: "small", score: 0.7 },
            ...{ reason: "Cover 2 strong swear words", ops, variant: name, state: "accepted" },
            variants: [{ id: name, title: "Duck", reason: "A duck says it for him.", ops }],
            values: { loud: 0.4, wider: 0.07, bar: 1, words: null },
        };
    };

    /** The clip as an app of before 2026-12-28 left it: its sounds stand in the edit. */
    async function asBefore() {
        const old = oldOne();
        const before = edit();
        ensureSounds(old.ops);
        await applyEdit(movie, old.ops);
        const made = Object.fromEntries(madeItems([old], before, edit()));
        saveProposals({ version: 1, movie, proposals: [old], made });
    }

    test("is split when it is read, nothing changes in what plays, and a second read finds nothing to do", async () => {
        await asBefore();
        const played = edit();
        const file = readProposals(movie);
        expect(file?.proposals.map(({ id, tuned }) => [id, tuned?.sound])).toEqual([
            ["bleep-109", "duck"],
            ["bleep-202", "duck"],
        ]);
        expect(Object.values(file?.made ?? {}).map((items) => items.length)).toEqual([2, 2]);
        expect(file && splitBleeps(file)).toEqual(file);
        expect(await shown()).toBe("hovno KURVA KOKOT PRDEL");
        const { proposals } = await proposeForMovie(movie);
        expect(proposals.filter((item) => item.effect === "bleep")).toHaveLength(2);
        expect(edit()).toEqual(played);
    });

    test("two words under one sound come apart when he turns one of them over", async () => {
        await asBefore();
        await turn(20.7, false);
        expect(await shown()).toBe("hovno KURVA KOKOT prdel");
        expect(edit().audio.voiceovers).toHaveLength(2);
        await undoStep(movie);
        expect(await shown()).toBe("hovno KURVA KOKOT PRDEL");
    });

    test("an old sound that lies beside its word goes when the word is hidden as it should be", async () => {
        const beside = part(10.6, 10.95);
        await applyEdit(movie, [{ op: "audioMute", id: "movie-0", from: 10.6, to: 10.95 }]);
        const [item] = (edit().audio.lanes ?? []).flatMap((lane) => lane.mutedRanges ?? []);
        const made = { "bleep-107": [{ kind: "mute" as const, id: `movie-0/${item.id}`, item: { ...item } }] };
        const alone = { ...oldOne(), id: "bleep-107", atSec: 10.6, toSec: 10.95, momentSec: 10.67, ops: [beside[0]] };
        saveProposals({ version: 1, movie, proposals: [{ ...alone, variants: [] }], made });
        expect(await shown()).toBe("hovno kurva kokot prdel");
        await change(movie, planDue);
        expect(await shown()).toBe("hovno KURVA KOKOT prdel");
        expect(muted()).toHaveLength(2);
    });
});

test("each way to write a hidden word keeps what stands around it", () => {
    const wish = { instead: null, language: "en" };
    expect(LETTER_WAYS.map((way) => way.write("Damned,", wish))).toEqual([
        "D••••,",
        "D****,",
        "#@!%,",
        "██████,",
        "🤬,",
        "beep,",
    ]);
    expect(letterWay("emoji").write("(oh)", { ...wish, instead: "🦆" })).toBe("(🦆)");
});
