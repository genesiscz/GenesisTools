import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { openProject } from "@app/recorder/lib/edit";
import { applyEdit } from "@app/recorder/lib/movie-client";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    type EditOp,
    type EditProject,
    projectPathFor,
    readProject,
    textNoteSchema,
    wholeProject,
    writeProject,
} from "@genesiscz/utils/recording-editor/project";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { Command } from "commander";
import { registerAudienceCommands } from "../../commands/audience";
import { registerPointCommand } from "../../commands/point";
import { finishClip } from "../agent/finish";
import { freePlace } from "../agent/place";
import { saveChannels } from "../channels";
import { type ClipInput, readClip, saveClip } from "../clip";
import { exportsOf } from "../clip-exports";
import { proposeForMovie } from "../clip-proposals";
import { openClip, redoStep, stepNames, undoStep } from "../clip-state";
import { changeCompilation, undoCompilation } from "../compilation/edit-plan";
import { planParts } from "../compilation/parts";
import { newCompilation, readCompilation } from "../compilation/store";
import { madeItems } from "../edit-takes";
import { exportClip } from "../export-clip";
import { type Fact, factsOf, saveFacts } from "../facts";
import { planHook } from "../hook-plan";
import { OWNERS_LOOK } from "../look";
import type { ParamValues } from "../params";
import { clipDir, transcriptPathFor } from "../paths";
import { type Proposal, readProposals, saveProposals } from "../proposals";
import { previewPost } from "../publishers/post-preview";
import { fakePosting } from "../publishers/test-posting";
import { editChannel, setAccountAudience } from "../publishing";
import { correctWords, replaceFix } from "../recorrect";
import { ensureSounds, soundPath } from "../sounds";
import { noteStageMovie, stageMovie } from "../stage-movie";
import type { StreamerMemory } from "../streamer-memory";
import { readStreamerMemory } from "../streamer-memory";
import { factsWith, HEAD, heads, SOURCE, speech, WEBCAM } from "../test-facts";
import { change, planAdd, planLook, planTune } from "../tune";
import { FIRST_SEC } from "./app-rules";
import { cleanText } from "./clean-texts";
import { noteAsked, noteTurned } from "./learned-words";
import { LETTER_WAYS, letterWay } from "./letter-ways";
import type { Audience } from "./levels";
import { planMixPreview } from "./mix-preview";
import { videoAudience } from "./of-video";
import { judgeWord } from "./own-swears";
import { planDue, planGiveBack, planHow, planTurn, type Which } from "./plan";
import { rudeness, saidRudely } from "./said-rudely";
import { forgetSet, listSets, MIX_SETS, saveSet, setNamed, valuesOfSet } from "./sets";
import { shownAudience } from "./shown";
import { splitBleeps } from "./split-old";
import { stillHeard } from "./still-heard";
import { audienceOf, cleanTitle, sayOfApp } from "./title";
import { planVersion } from "./versions";
import { ensureTakes, takePath } from "./voice-takes";
import { type AudienceWish, planWish } from "./wish";
import { keepYourSound, yourSoundPath } from "./your-sounds";

const FOLDER = mkdtempSync(join(tmpdir(), "clips-audience-"));
const TONE = join(FOLDER, "tone.mp4");
const before = env.tools.getHome();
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

/** They hide words in a real sound. */
const withMovie = test.skipIf(!Bun.which("ffmpeg"));

beforeAll(async () => {
    if (!Bun.which("ffmpeg")) {
        return;
    }

    const [picture, sound] = ["color=gray:s=192x108:r=5:d=30", "sine=f=300:d=30:r=16000"];
    await runVideoCommand({
        command: [
            ...["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", picture, "-f", "lavfi", "-i", sound],
            ...["-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", TONE],
        ],
    });
});
afterAll(() => {
    env.testing.set("GENESIS_TOOLS_HOME", before);
    rmSync(FOLDER, { recursive: true, force: true });
});

beforeEach(() => {
    const home = join(FOLDER, `home-${count++}`);
    env.testing.set("GENESIS_TOOLS_HOME", home);
    const folder = join(home, "clip");
    mkdirSync(folder, { recursive: true });
    movie = join(folder, "movie.mp4");
    // Without ffmpeg there is no sound, and the tests that need none run all the same.
    if (existsSync(TONE)) {
        copyFileSync(TONE, movie);
    }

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
const turn = (at: number, hidden: boolean | null) => change(movie, (state) => planTurn(state, { at: [at] }, hidden));

describe("who may watch it", () => {
    withMovie("each level hides its words, says so before, and is one step of the undo", async () => {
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

    withMovie(
        "a word is hidden from its own start, and two words side by side are two sounds that do not meet",
        async () => {
            await level("with-children");
            const ranges = (edit().audio.lanes ?? []).flatMap((lane) => lane.mutedRanges ?? []);
            const [, , first, second] = ranges.sort((a, b) => a.startUs - b.startUs);
            expect(first.startUs / 1e6).toBeCloseTo(20.13);
            expect(first.endUs).toBeLessThanOrEqual(second.startUs);
            expect(edit().audio.voiceovers).toHaveLength(4);
        }
    );

    withMovie("the start counts in what plays, so a cut before a word brings it into the first seconds", async () => {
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

    withMovie("his hand is stronger than the level, and one key gives everything back", async () => {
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

    withMovie("a click back to what the level says follows the level again", async () => {
        await level("grown-ups");
        await turn(11, false);
        await turn(11, true);
        expect((await audience()).byHand).toBe(0);
        await level("raw");
        expect(await shown()).toBe("hovno kurva kokot prdel");
    });

    withMovie("a harmless word can be hidden for a joke, and its bar stays when it is heard again", async () => {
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

    withMovie("the captions write what is heard, and dots where it is hidden", async () => {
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

    withMovie("a line that he typed loses the hidden word and nothing else", async () => {
        await change(movie, (state) => planAdd(state, "acting-captions", 1));
        const captions = (await openClip(movie)).file.proposals.find((item) => item.effect === "acting-captions");
        const lines = [{ fromSec: 10, toSec: 11.8, text: "Tohle je KURVA hustý" }];
        await change(movie, (state) => planTune(state, captions?.id ?? "", { lines }));
        await level("grown-ups");
        expect(written()).toContain("Tohle je k•••• hustý");
    });

    withMovie("how freely the director works does not decide about words", async () => {
        await level("grown-ups");
        await change(movie, (state) => planLook(state, { mode: "wild" }));
        expect(await shown()).toBe("hovno KURVA KOKOT prdel");
        expect(
            (await proposeForMovie(movie)).proposals.filter(
                (item) => item.state === "proposed" && item.effect === "bleep"
            )
        ).toEqual([]);
    });

    withMovie("a part that he muted in the editor is hidden by his hand, and a click gives it back", async () => {
        await level("raw");
        await applyEdit(movie, [{ op: "audioMute", id: "movie-0", from: 10.85, to: 11.25 }]);
        expect(await shown()).toBe("hovno KURVA+ kokot prdel");
        await turn(11, false);
        expect(muted()).toEqual([]);
    });

    withMovie("what he says about a word holds for this streamer or for all, and can be taken back", async () => {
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

    withMovie(
        "is split when it is read, nothing changes in what plays, and a second read finds nothing to do",
        async () => {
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
        }
    );

    withMovie("two words under one sound come apart when he turns one of them over", async () => {
        await asBefore();
        await turn(20.7, false);
        expect(await shown()).toBe("hovno KURVA KOKOT prdel");
        expect(edit().audio.voiceovers).toHaveLength(2);
        await undoStep(movie);
        expect(await shown()).toBe("hovno KURVA KOKOT PRDEL");
    });

    withMovie("an old sound that lies beside its word goes when the word is hidden as it should be", async () => {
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

describe("how a word is hidden", () => {
    const opsOf = () => {
        const { audio, redactions = [], texts = [] } = edit();
        return {
            sounds: (audio.voiceovers ?? []).map(({ file }) => basename(file).replace(/-\d+(-\d+)?\.wav$/u, "")),
            bars: redactions.map(({ style }) => style),
            stickers: texts.filter(({ text }) => /\p{Extended_Pictographic}/u.test(text)).map(({ text }) => text),
        };
    };
    const how = (which: Which | null, values: ParamValues) => change(movie, (state) => planHow(state, which, values));

    withMovie(
        "one mix for all words, also for the ones that are hidden later, and one word can have its own",
        async () => {
            await level("grown-ups");
            await how(null, valuesOfSet(setNamed("duck")));
            expect(opsOf().sounds).toEqual(["duck", "duck"]);
            expect((await audience()).set).toBe("duck");
            await how({ at: [11] }, { sound: "silence", picture: "bar" });
            expect(opsOf()).toMatchObject({ sounds: ["duck"], bars: ["black"] });
            await level("with-children");
            expect(opsOf().sounds).toEqual(["duck", "duck", "duck"]);
            expect((await audience()).words.map(({ ownMix }) => ownMix)).toEqual([false, true, false, false]);
            // One mix for all of them again: what the one word had goes.
            await how(null, valuesOfSet(setNamed("television")));
            expect(opsOf()).toMatchObject({ sounds: ["bleep", "bleep", "bleep", "bleep"], bars: [] });
            await undoStep(movie);
            expect(opsOf().bars).toEqual(["black"]);
        }
    );

    withMovie("who chooses a sound for a word that is heard hides it", async () => {
        await how({ at: [2.3] }, { sound: "horn" });
        expect(await shown()).toBe("HOVNO+ kurva kokot prdel");
        expect(opsOf().sounds).toEqual(["horn"]);
    });

    withMovie("a sticker lies on the mouth as long as the word is hidden, and goes with it", async () => {
        await level("grown-ups");
        await how(null, valuesOfSet(setNamed("cartoon")));
        expect(opsOf().stickers).toEqual(["🤐", "🤐"]);
        await turn(11, false);
        expect(opsOf().stickers).toEqual(["🤐"]);
        await how(null, { sticker: "🦆" });
        expect(opsOf().stickers).toEqual(["🦆"]);
        await level("raw");
        expect(opsOf().stickers).toEqual([]);
    });

    withMovie("his own word backwards is made of the clip's sound, and only once", async () => {
        await how({ at: [11] }, { sound: "backwards" });
        const [{ file, durationUs }] = edit().audio.voiceovers ?? [];
        expect(existsSync(file)).toBe(true);
        const [part] = (edit().audio.lanes ?? []).flatMap((lane) => lane.mutedRanges ?? []);
        expect(Math.abs(durationUs - (part.endUs - part.startUs))).toBeLessThan(2000);
        expect(dirname(dirname(file))).toBe(dirname(movie));
    });

    withMovie("a mix of his stands in the library after the ready ones, and only his own can go", async () => {
        const { id } = saveSet("Goose", { sound: "horn", letters: "word", instead: "honk", wider: 0.3 });
        expect(listSets().map((item) => item.id)).toEqual([...MIX_SETS.map((item) => item.id), id]);
        expect(setNamed(id).values).toEqual({ sound: "horn", letters: "word", instead: "honk" });
        await level("grown-ups");
        await how(null, valuesOfSet(setNamed(id)));
        expect((await audience()).set).toBe(id);
        expect(forgetSet(id)).toBe(true);
        expect(() => forgetSet("duck")).toThrow("belongs to the app");
    });
});

withMovie("the small picture of a mix has the word under its sound, and the clip stays as it is", async () => {
    const before = readProposals(movie);
    const plan = await planMixPreview(readClip("streamer-a-moment-1"), { set: "duck" });
    const lanes = plan.project.audio.lanes ?? [];
    expect(lanes.flatMap((lane) => lane.mutedRanges ?? [])).toHaveLength(1);
    expect(plan.project.audio.voiceovers?.map(({ file }) => basename(file))).toEqual([expect.stringMatching(/^duck-/)]);
    expect(plan.movie).toEndWith("previews/mixes/duck.mp4");
    // The word is hidden in the second that stands for it, and the tile has its letters and the mouth.
    expect(plan.wordSec).toBeGreaterThan(0.7);
    expect(plan.wordSec).toBeLessThan(1.2);
    expect(plan.middle).toBeGreaterThan(0.1);
    expect(plan.middle).toBeLessThan(0.9);
    expect(readProposals(movie)).toEqual(before);
});

describe("in words, for the command line and an agent", () => {
    const wish = (asked: AudienceWish) => change(movie, (state) => planWish(state, asked));

    withMovie("a level, a hand and a mix are one step of the undo", async () => {
        await wish({ level: "with-children", hear: ["kurva"], hide: [1.2], mix: "quiet" });
        expect(await shown()).toBe("TO+ HOVNO kurva+ KOKOT PRDEL");
        expect((await audience()).set).toBe("quiet");
        await undoStep(movie);
        expect(await shown()).toBe("hovno kurva kokot prdel");
    });

    withMovie("a word that is said twice is hidden twice, and one that nobody says is refused", async () => {
        saveFacts({ ...factsWith([...STREAM, ...speech(25, "a zase hele fakt", 0.3)]), movie });
        await wish({ hide: ["Fakt!"] });
        expect((await audience()).words.filter(({ hidden }) => hidden).map(({ text }) => text)).toEqual([
            "fakt",
            "fakt",
        ]);
        await expect(wish({ hide: ["banán"] })).rejects.toThrow("Nobody says “banán”");
        await expect(wish({})).rejects.toThrow("Nothing to change");
    });

    withMovie("one word can have its own mix", async () => {
        await wish({ level: "grown-ups", mix: "secret", only: ["kokot"] });
        expect((await audience()).words.map(({ text, mix }) => [text, mix?.sound ?? null])).toEqual([
            ["hovno", null],
            ["kurva", "bleep"],
            ["kokot", "silence"],
            ["prdel", null],
        ]);
    });
});

withMovie("a corrected word is hidden or heard again in the same step", async () => {
    const correct = async (find: string, replace: string) => {
        const { ops, say } = await replaceFix(movie, find, replace);
        await correctWords(movie, ops, { say });
    };
    const words = factsOf(factsWith(WORDS), "word");
    const segments = [1, 10, 19].map((start) => {
        const own = words.filter(({ fromSec }) => fromSec >= start && fromSec < start + 8);
        const spans = own.map(({ text, fromSec, toSec }) => ({ word: text, start: fromSec, end: toSec }));
        return { start, end: start + 3, text: own.map(({ text }) => text).join(" "), words: spans };
    });
    writeFileSync(transcriptPathFor(movie), SafeJSON.stringify({ segments }));
    await level("grown-ups");
    await correct("vážně", "zmrde");
    expect(await shown()).toBe("hovno KURVA ZMRDE KOKOT prdel");
    await correct("kurva", "kulka");
    expect(await shown()).toBe("hovno ZMRDE KOKOT prdel");
    expect(muted()).toHaveLength(2);
    await undoStep(movie);
    expect(await shown()).toBe("hovno KURVA ZMRDE KOKOT prdel");
});

describe("the words beside the clip", () => {
    const clip = () => readClip("streamer-a-moment-1");

    withMovie(
        "a title that the tool made follows the level, and what the app says about his own words is told",
        async () => {
            await level("grown-ups");
            expect(cleanTitle(clip(), "To je hovno, kurva", audienceOf(clip()))).toBe("To je hovno, kurva");
            await level("every-app");
            expect(cleanTitle(clip(), "To je hovno, kurva", audienceOf(clip()))).toBe("To je h••••, k••••");
            const say = sayOfApp("To je hovno, vole", { app: "youtube", streamer: null });
            expect(say).toStartWith("The text has “hovno,”");
            expect(say).toContain("YouTube pays nothing for a strong word in the title");
            expect(sayOfApp("To je fajn", { app: "youtube", streamer: null })).toBeNull();
        }
    );

    withMovie(
        "a word that is heard against the level is told before a post, and one that he wants to be heard is not",
        async () => {
            expect(await stillHeard(clip())).toEqual(["2 rude words are heard, and “Grown-ups” hides them."]);
            await level("grown-ups");
            await turn(11, false);
            expect(await stillHeard(clip())).toEqual([]);
        }
    );
});

describe("where it goes", () => {
    const clip = () => readClip("streamer-a-moment-1");
    const signal = new AbortController().signal;
    const mutedIn = ({ audio }: EditProject) => (audio.lanes ?? []).flatMap((lane) => lane.mutedRanges ?? []).length;
    /** Copies a movie, and remembers which edit it was asked for. */
    const drawn: EditProject[] = [];
    const renderExport = async (argv: string[]) => {
        drawn.push(readProject(argv[argv.indexOf("--export") + 1]));
        copyFileSync(TONE, argv[argv.indexOf("--out") + 1]);
        return { code: 0, stdout: '{"ok":true}', stderr: "" };
    };
    const draw = (atLeast?: Audience) =>
        exportClip({ ...{ clip: clip(), atLeast, loudness: "as-is", signal }, deps: { renderExport } });

    withMovie("a stricter account gets a version of its own, and the clip stays as it is", async () => {
        await level("grown-ups");
        await turn(11, false);
        const before = [edit(), readProposals(movie)];
        const plan = await planVersion(clip(), "every-app");
        expect(plan).toMatchObject({ title: "Every app", isMade: false });
        expect(plan?.say).toBe("Hides 1 word. 1 stays, because you said so.");

        const { path } = await draw("every-app");
        expect(path).toBe(plan?.path ?? "");
        // The mild word of the first seconds is hidden too, and the one that he lets be heard stays heard.
        expect(mutedIn(drawn.at(-1) ?? edit())).toBe(2);
        expect([edit(), readProposals(movie)]).toEqual(before);
        expect(exportsOf(clip().id)).toEqual([]);
        expect(await planVersion(clip(), "every-app")).toMatchObject({ key: plan?.key, isMade: true });

        const own = await draw();
        expect(mutedIn(drawn.at(-1) ?? edit())).toBe(1);
        expect(exportsOf(clip().id)).toEqual([own.path]);
        // The clip changes, so its version has to be made again.
        await turn(20.7, true);
        expect((await planVersion(clip(), "every-app"))?.isMade).toBe(false);
    });

    withMovie("the preview of a post says which version goes out, and that it has to be made first", async () => {
        const url = "https://www.youtube.com/@mixed.clips";
        const accounts = [{ platform: "youtube" as const, url, audience: "every-app" as const }];
        saveChannels({
            ...{ version: 1, publications: [] },
            channels: [{ id: "mixed", name: "Mixed", scope: { kind: "mixed" }, accounts }],
        });
        const { deps, sites } = fakePosting();
        const asked = { clipId: clip().id, channelId: "mixed", platform: "youtube", publisher: "manual" } as const;
        const look = async () => (await previewPost(deps, { ...asked, caption: "So close" }, signal)).preview;

        try {
            await level("grown-ups");
            const own = await draw();
            const before = await look();
            expect(before.version).toMatchObject({ level: "every-app", say: "Hides 1 word.", isMade: false });
            expect(before.findings.filter(({ rule }) => rule === "audience")).toHaveLength(1);
            expect(before.ready).toBe(false);
            const { path } = await draw("every-app");
            const after = await look();
            expect(after).toMatchObject({ movie: path, version: { isMade: true }, ready: true });
            await level("every-app");
            // Now the clip itself is strict enough, and only its own movie is old.
            expect(await look()).toMatchObject({ movie: own.path, version: null });
        } finally {
            await sites.stop();
        }
    });

    withMovie("a clip that is strict enough goes out as it is", async () => {
        await level("with-children");
        expect(await planVersion(clip(), "every-app")).toBeNull();
        const { path } = await draw("every-app");
        expect(exportsOf(clip().id)).toEqual([path]);
    });

    test("an account keeps who watches it when its address changes", () => {
        const account = { platform: "youtube" as const, url: "https://www.youtube.com/@mixed.clips" };
        const channel = { id: "mixed", name: "Mixed", scope: { kind: "mixed" as const }, accounts: [account] };
        const asked = { channelId: "mixed", platform: "youtube", level: "every-app" as const };
        const file = setAccountAudience({ version: 1, channels: [channel], publications: [] }, asked);
        const moved = { ...account, url: "https://www.youtube.com/@mixed.two" };
        const [{ accounts }] = editChannel(file, "mixed", { accounts: [moved] }).channels;
        expect(accounts).toEqual([{ ...moved, audience: "every-app" }]);
        expect(() => setAccountAudience(file, { ...asked, platform: "tiktok" })).toThrow("no account on tiktok");
    });

    withMovie("the place of a text is looked for at the x that was named", async () => {
        const shape = { text: "hi", size: 0.065, block: { width: 0.3 }, style: "plate" as const };
        expect(await freePlace(movie, shape, { fromSec: 0, toSec: 2 }, 0.3)).toMatchObject({ x: 0.3 });
    });

    withMovie("a clip that nobody scanned gets a text below the one that is there", async () => {
        const bare = join(FOLDER, `bare-${count}.mp4`);
        copyFileSync(movie, bare);
        const shape = { text: "hi", size: 0.065, block: { width: 0.3 }, style: "plate" as const };
        const during = { fromSec: 0, toSec: 2 };
        const first = await freePlace(bare, shape, during);
        const { project, path } = await openProject(bare);
        const note = textNoteSchema.parse({ id: "t1", text: "hi", startUs: 0, endUs: 2e6, ...first });
        writeProject(path, { ...project, texts: [note] }, "editor");
        const second = await freePlace(bare, shape, during);
        expect(second?.y).toBeGreaterThan(first?.y ?? 1);
    });

    test("an export does not write over a caption of the same name", async () => {
        const to = join(FOLDER, `export-${count}`);
        mkdirSync(to, { recursive: true });
        writeFileSync(join(to, "mine.txt"), "my own words");
        await expect(finishClip(clip(), { to, name: "mine" })).rejects.toThrow("there already");
        expect(readFileSync(join(to, "mine.txt"), "utf8")).toBe("my own words");
    });

    withMovie("a clip that nobody looked at is named beside the counts, not counted as clean", async () => {
        const blind = { ...readClip("streamer-a-moment-1"), id: "streamer-a-moment-2" };
        const other = join(dirname(movie), "blind.mp4");
        copyFileSync(movie, other);
        saveClip({ ...blind, movie: other });
        const { id } = newCompilation({ title: "Week", format: "16x9", clipIds: [clip().id, blind.id] });
        expect((await videoAudience(id)).say).toContain("1 clip could not be counted.");
    });

    withMovie("a clip with no streamer is refused before anything changes", async () => {
        saveClip({ ...readClip("streamer-a-moment-1"), streamer: null });
        const before = edit();
        const program = new Command();
        registerAudienceCommands(program);
        const run = program.parseAsync(
            ["audience", "streamer-a-moment-1", "--level", "with-children", "--remember", "creator"],
            { from: "user" }
        );
        await expect(run).rejects.toThrow("no streamer");
        expect(edit()).toEqual(before);
    });

    withMovie("forgetting the pointed things takes no new point with it", async () => {
        const program = new Command();
        registerPointCommand(program);
        const run = program.parseAsync(["point", "streamer-a-moment-1", "--forget", "--at", "0.5,0.5,1"], {
            from: "user",
        });
        await expect(run).rejects.toThrow("takes no --at");
    });

    test("an older export says nothing about cuts that nobody saved, a preview says the saved ones", async () => {
        const exports = join(clipDir("streamer-a-moment-1"), "exports");
        mkdirSync(exports, { recursive: true });
        const old = join(exports, "old.mp4");
        writeFileSync(old, "");
        utimesSync(old, new Date(1000), new Date(1000));
        expect(stageMovie(clip())).toMatchObject({ path: old, isNow: false, spans: null });

        const spans = [{ atSec: 0, fromSec: 2, toSec: 9, speed: 1 }];
        writeFileSync(join(exports, "old.json"), SafeJSON.stringify({ version: 1, key: "k", spans }));
        expect(stageMovie(clip())?.spans).toEqual(spans);

        // The whole clip was drawn after that export, and then somebody changed the clip.
        const whole = join(clipDir("streamer-a-moment-1"), "previews", "whole.mp4");
        const shorter = [{ atSec: 0, fromSec: 3, toSec: 5, speed: 1 }];
        mkdirSync(dirname(whole), { recursive: true });
        writeFileSync(whole, "");
        writeFileSync(whole.replace(".mp4", ".json"), SafeJSON.stringify({ version: 1, key: "w", spans: shorter }));
        noteStageMovie(clip(), { movie: whole }, 1);
        expect(stageMovie(clip())).toMatchObject({ path: whole, isNow: false, spans: shorter });
    });

    withMovie(
        "a full video has one level for all of its clips, as one step, and the clips stay as they are",
        async () => {
            await level("grown-ups");
            await turn(11, false);
            const before = [edit(), readProposals(movie)];
            const { id } = newCompilation({ title: "Week", format: "16x9", clipIds: [clip().id] });
            const parts = async () => {
                const [{ key, edit: drawnEdit }] = await planParts(readCompilation(id));
                return { key, muted: drawnEdit ? mutedIn(drawnEdit) : null };
            };
            const usual = await parts();
            expect(usual.muted).toBe(1);
            expect((await videoAudience(id)).levels.map(({ say }) => say)).toEqual([
                "0 words hidden, 4 heard.",
                "1 word hidden, 3 heard. 1 as you said in the clip.",
                "2 words hidden, 2 heard. 1 as you said in the clip.",
                "3 words hidden, 1 heard. 1 as you said in the clip.",
            ]);

            await changeCompilation(id, { op: "audience", audience: "with-children" });
            const strict = await parts();
            expect(strict.muted).toBe(3);
            // The same clip worked out twice is the same part, so nothing is rendered again.
            expect(await parts()).toEqual(strict);
            expect(await videoAudience(id)).toMatchObject({ level: "with-children", clips: [{ hidden: 3, heard: 1 }] });
            expect([edit(), readProposals(movie)]).toEqual(before);
            await undoCompilation(id);
            expect(await parts()).toEqual(usual);
        }
    );
});

describe("with children, and with every app", () => {
    const scream: Fact = {
        ...{ kind: "signal", id: "scream", fromSec: 10.5, toSec: 12, peakSec: 11 },
        ...{ score: 0.9, sure: 0.9, say: "somebody screams" },
    };
    const quietParts = () =>
        (edit().audio.voiceovers ?? [])
            .filter(({ label }) => label === "Softer scream")
            .map(({ atUs, durationUs }) => [atUs / 1e6, Math.round((atUs + durationUs) / 1e4) / 100]);

    withMovie("a scream is softer, the hidden word in it stays hidden, and each is turned over by itself", async () => {
        saveFacts({ ...factsWith([...STREAM, scream]), movie });
        expect((await audience()).levels.at(-1)?.say).toBe("Hides 4 words and softens 1 scream.");
        await level("with-children");
        expect(quietParts()).toEqual([
            [10.42, 10.83],
            [11.27, 12.08],
        ]);
        await turn(11, false);
        expect(quietParts()).toEqual([[10.42, 12.08]]);
        const { id } = (await audience()).words.find(({ kind }) => kind === "scream") ?? { id: "" };
        await change(movie, (state) => planTurn(state, { ids: [id] }, false));
        expect(quietParts()).toEqual([]);
        expect((await audience()).byHand).toBe(2);
        await level("grown-ups");
        await level("with-children");
        expect(quietParts()).toEqual([]);
    });

    withMovie("the hook loses its rude word with the level and has it back without", async () => {
        await change(movie, (state) => planHook(state, "Ty hovno, to nevyšlo"));
        await level("every-app");
        expect(written()).toContain("Ty h••••, to nevyšlo");
        await level("grown-ups");
        expect(written()).toContain("Ty hovno, to nevyšlo");
    });
});

describe("what he turns over again and again", () => {
    withMovie("is offered once after three clips, and a no is an answer too", async () => {
        const state = await openClip(movie);
        const words = shownAudience(state).words;
        const clips = ["a", "b", "streamer-a-moment-1"];

        for (const id of clips) {
            const clip = state.clip && { ...state.clip, id };
            noteTurned({ ...state, clip }, [words[1]], false);
            // Twice in one clip is still one clip.
            noteTurned({ ...state, clip }, [words[1]], false);
        }

        expect((await audience()).offer).toMatchObject({ text: "kurva", rude: false });
        noteAsked("streamer-a", "kurva");
        expect((await audience()).offer).toBeNull();
    });

    withMovie("a click back to the level teaches nothing", async () => {
        const state = await openClip(movie);
        const [word] = shownAudience(state).words;
        noteTurned(state, [word], true);
        noteTurned(state, [word], false);
        expect(readStreamerMemory("streamer-a").turned).toEqual({});
    });
});

test("each way to write a hidden word keeps what stands around it", () => {
    const wish = { instead: null, language: "en" };
    expect(LETTER_WAYS.map((way) => way.write("Damned,", wish))).toEqual([
        "D••••,",
        "D****,",
        "#@!%,",
        "████,",
        "🤬,",
        "beep,",
    ]);
    expect(letterWay("emoji").write("(oh)", { ...wish, instead: "🦆" })).toBe("(🦆)");
});

describe("texts and words as a person chose them", () => {
    const rude = { words: { "no-swear": ["kurva"] } };

    test("a word that nobody hid is not written the way of an unrelated hidden one", () => {
        const hidden = [
            { fromSec: 1, toSec: 2, wordSec: 1, text: "slovo", isWhole: false, letters: "word", instead: "banana" },
        ];
        const text = cleanText("kurva", {
            hidden,
            language: "cs",
            streamer: null,
            look: { ...OWNERS_LOOK, audience: "with-children" },
        });

        expect(text).toBe(letterWay("dots").write("kurva", { instead: null, language: "cs" }));
    });

    test("the streamer's own list of words that are not rude counts without a list from the context", () => {
        expect(rudeness("kurva", { streamer: rude as unknown as StreamerMemory })).toBeUndefined();
    });

    test("two readings of one word keep the worse of both", () => {
        const facts = factsWith([
            ...speech(1, "hovno", 0.3),
            { kind: "censored", fromSec: 1.05, toSec: 1.4, estimated: false },
        ]);

        expect(saidRudely(facts, { streamer: null })).toMatchObject([{ level: "strong", censored: true }]);
    });

    test("a sound brought again under its name is newer than what was cut before", () => {
        const source = join(FOLDER, "horn.wav");
        writeFileSync(source, "old");
        utimesSync(source, new Date(0), new Date(0));
        const name = keepYourSound(source);

        expect(statSync(yourSoundPath(name)).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
    });

    withMovie("a take of a sound that changed is cut again", async () => {
        const source = join(FOLDER, "beep.wav");
        const make = (hz: number) =>
            runVideoCommand({
                command: ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", `sine=f=${hz}:d=1`, source],
            });
        await make(400);
        const name = keepYourSound(source);
        const file = takePath({ kind: "own", movie, span: { fromSec: 1, toSec: 1.5 }, file: name });
        const op = { op: "voiceover" as const, file } as Parameters<typeof ensureTakes>[0][number];
        await ensureTakes([op], movie);
        const first = readFileSync(file);
        utimesSync(file, new Date(0), new Date(0));
        await make(900);
        keepYourSound(source);
        await ensureTakes([op], movie);

        expect(readFileSync(file).equals(first)).toBe(false);
    });
});
