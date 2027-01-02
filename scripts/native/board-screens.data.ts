/**
 * The invented data of the board's pictures: answers for the pages of the Clips window, variants of its fixtures, the
 * states of the Voices window and an invented home for the settings pages. No name of a real person belongs here.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { type Art, artIn, drawn, methodsOf, writePages } from "./clips-screens.pages";
import { spokenLines } from "./screens-movie";

const SRC = resolve(import.meta.dir, "..", "..", "src");
const WINDOW = join(SRC, "clips/lib/service/__fixtures__/window.json");
const STUDIO = join(SRC, "clips/lib/service/__fixtures__/studio.json");
const VOICES = join(SRC, "utils/ai/voices/__fixtures__/window.json");
const RECORDING = "twitch-9000000001";

type Bag = Record<string, unknown>;

function read(file: string): Bag {
    const data: Bag = SafeJSON.parse(readFileSync(file, "utf8"), { strict: true });
    return data;
}

function bag(value: unknown): Bag {
    return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};
}

function rows(value: unknown): Bag[] {
    return Array.isArray(value) ? value.map(bag) : [];
}

function put(file: string, data: unknown): void {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, SafeJSON.stringify(data));
}

function answers(...areas: string[]): Bag {
    return Object.assign({}, ...areas.map(methodsOf));
}

/** The first day of the invented plan. */
const PLAN_DAY = Date.parse("2026-01-02T12:00:00Z");

/** The dates of the invented plan, moved so that its first day is today and the calendar shows them. */
function thisWeek(data: Bag, now = new Date()): Bag {
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), 12);
    const text = SafeJSON.stringify(data).replace(/2026-01-\d\d/g, (day) =>
        new Date(today + Date.parse(`${day}T12:00:00Z`) - PLAN_DAY).toISOString().slice(0, 10)
    );
    return bag(SafeJSON.parse(text, { strict: true }));
}

function dangerous(atSec: number, masked: string, where: "speech" | "song" | "screen") {
    const say = `A word that can get the channel punished: ${masked}.`;
    return { level: "red", say, marks: [{ atSec, masked, where }] };
}

/** The stills of the Studio are files in the home of the user. The invented home gets drawings in their places. */
function drawnStudio(studio: Bag, art: (index: number) => string): Bag {
    const names: string[] = [];
    const text = SafeJSON.stringify(studio).replace(/~\/studio\/([a-z]+)\.webp/g, (_, name: string) => {
        if (!names.includes(name)) {
            names.push(name);
        }

        return art(names.indexOf(name) + 1);
    });

    return bag(SafeJSON.parse(text, { strict: true }));
}

/** Two takes of the picture of the third sentence, so that the sheet of takes has something to choose. */
function withTakes(got: Bag, art: (index: number) => string): Bag {
    const needs = rows(got.needs);
    const first = needs.findIndex((need) => need.scene === "s3");
    const takes = [1, 2].map((take) => ({ orderId: `take-${take}`, take, path: art(take + 8) }));

    return { ...got, needs: needs.map((need, index) => (index === first ? { ...need, takes } : need)) };
}

/** The finished video with its movie: the card of its clip says where that is. */
function finishedVideo(pages: string, card: Bag, movie: string): Bag {
    const { methods } = read(join(pages, "videos-finished.json"));
    const own = Object.fromEntries(
        Object.entries(bag(methods)).map(([method, answer]) => [method, bag(answer).result])
    );
    const clip = {
        ...card,
        clipId: bag(own["compilation.get"]).clipId,
        cover: null,
        preview: movie,
        previewIsNow: true,
    };
    return { ...own, "clip.list": { clips: [clip] } };
}

/** The clip of the second post, which waits for its time. */
const WAITING_CLIP = "streamer-a-moment-2";

/** The first post went out in the morning, with its link and the views that were counted. A copy of it waits for a later day. */
function outAndWaiting(days: Bag[]): Bag[] {
    const [card] = rows(days[0]?.cards);
    const later = new Date(Date.parse(`${days[0]?.day}T12:00:00Z`) + 3 * 86_400_000).toISOString().slice(0, 10);
    const at = `${days[0]?.day}T08:00:00.000Z`;
    const out = rows(card?.rows).map((row) => ({
        ...row,
        at,
        state: "published",
        group: "out",
        keeper: null,
        title: "It is out.",
        url: "https://example.com/post/1",
        views: 1240,
        acts: [],
    }));
    const waitsAt = String(card?.at).replace(/^[\d-]{10}/, later);
    const waiting = {
        ...card,
        clipId: WAITING_CLIP,
        at: waitsAt,
        rows: rows(card?.rows).map((row) => ({ ...row, clipId: WAITING_CLIP, at: waitsAt })),
    };
    const first = { ...days[0], cards: [{ ...card, at, group: "out", rows: out }, ...rows(days[0]?.cards).slice(1)] };
    const rest = days
        .slice(1)
        .map((day) => (day.day === later ? { ...day, cards: [waiting, ...rows(day.cards)] } : day));
    return [first, ...rest, ...(rest.some((day) => day.day === later) ? [] : [{ day: later, cards: [waiting] }])];
}

function pageSets(art: Art, upright: string): Record<string, Bag> {
    const recording = answers("recording", "moments", "watch", "job");
    const compilation = answers("compilation", "video-post", "audience");
    const video = bag(compilation["compilation.get"]);
    const plan = bag(video.compilation);
    const music = ["plays", "plays", "stays", "none", "plays", "unknown"];
    const withMusic = {
        ...video,
        compilation: { ...plan, clipMusic: "keep" },
        entries: rows(video.entries).map((entry, index) => ({
            ...entry,
            shows: { ...bag(entry.shows), music: music[index % music.length] },
        })),
    };
    const words = { from: null, say: "This stream has no captions.", workSec: 1729, share: 0 };
    const studio = read(STUDIO);

    const cards = answers("clips");
    const listed = bag(cards["clip.list"]);
    const search = bag(studio["studio.search"]);
    const posting = thisWeek(answers("post-plan", "job", "watch"));
    const plan7 = bag(posting["post.plan"]);
    const streamers = rows(bag(posting["streamers.list"]).streamers);
    const days = outAndWaiting(rows(plan7.days));

    const sets: Record<string, Bag> = {
        recording,
        "cards-danger": {
            ...cards,
            "clip.list": {
                ...listed,
                clips: rows(listed.clips).map((clip, index) =>
                    index === 0 ? { ...clip, danger: dangerous(15.2, "d•••", "speech") } : clip
                ),
            },
        },
        "read-offer": { ...recording, "recording.read": { words, plan: null, job: null } },
        streamer: answers("watch", "moments", "job"),
        // The planned card draws the cover of its clip, so the clip of that card is in the list.
        posting: {
            ...posting,
            "post.plan": { ...plan7, days },
            // The number beside Posting is what the page shows: one waits, and the other is out.
            "streamers.list": {
                streamers: streamers.map((row, index) => ({
                    ...row,
                    counts: { ...bag(row.counts), posts: index === 0 ? 1 : 0 },
                })),
            },
            "clip.list": {
                ...listed,
                clips: ["streamer-a-moment-1", WAITING_CLIP].map((clipId, index) => ({
                    ...rows(listed.clips)[index],
                    clipId,
                })),
            },
        },
        studio: {
            ...drawnStudio(studio, art),
            "who.get": answers("settings")["who.get"],
            "studio.get": withTakes(bag(bag(drawnStudio(studio, art))["studio.get"]), art),
            "studio.search": {
                ...search,
                pictures: rows(search.pictures).map((picture, index) => ({ ...picture, thumbnail: art(index + 1) })),
            },
        },
        music: { ...compilation, "compilation.get": withMusic },
        words: {
            ...answers("words", "audience"),
            "clip.words": { lines: spokenLines() },
            // The pictures of the ways to hide a word are drawn already, with the face in the middle of each.
            "audience.preview": { movie: null, poster: upright, durationSec: 2, middle: 0.25, job: null },
        },
        settings: answers("settings", "job", "watch"),
        "disk-on": {
            ...answers("settings", "job", "watch"),
            "disk.get": {
                ...bag(methodsOf("settings")["disk.get"]),
                oldMovies: { on: true, count: 12, bytes: 1_840_000_000, dropDays: 7, outDays: 14 },
            },
        },
    };

    return Object.fromEntries(Object.entries(sets).map(([name, set]) => [name, drawn(set, art)]));
}

/** The window's fixture with a dangerous word on a clip and on a moment, and captions that lost letters. */
function windowVariants(): Record<string, Bag> {
    const data = read(WINDOW);
    const clips = bag(data.clips);
    const bridge = bag(clips["the-bridge"]);
    const candidates = bag(data.candidates);
    const found = bag(candidates[RECORDING]);
    const moments = rows(found.candidates);
    const overview = bag(data.overview);
    const drafts = rows(overview.drafts).map((draft) =>
        draft.clipId === "the-bridge" ? { ...draft, danger: dangerous(15.2, "d•••", "speech") } : draft
    );

    return {
        window: data,
        danger: {
            ...data,
            overview: { ...overview, drafts },
            clips: { ...clips, "the-bridge": { ...bridge, danger: dangerous(15.2, "d•••", "speech") } },
            candidates: {
                ...candidates,
                [RECORDING]: {
                    ...found,
                    candidates: moments.map((moment, index) =>
                        index < 3
                            ? { ...moment, danger: dangerous(15, "d•••", index === 1 ? "screen" : "speech") }
                            : moment
                    ),
                },
            },
        },
        broken: {
            ...data,
            clips: {
                ...clips,
                "the-bridge": {
                    ...bridge,
                    words: {
                        broken: 7,
                        of: 63,
                        say: "7 of 63 caption words lost letters on the site. They are held back.",
                        hearAgain: { sec: 40 },
                    },
                },
            },
        },
    };
}

function voiceStates(): Record<string, Bag> {
    const data = read(VOICES);
    const voices = rows(data.voices);
    const rented = (state: string, words: string) => ({
        ...data,
        voices: [
            {
                ...voices[0],
                id: "alice-gpu-77aa88bb",
                name: "Alice (rented GPU)",
                way: "rented GPU",
                learner: "ZONOS3-Small",
                model: "zonos3-small",
                canCopy: false,
                rented: {
                    company: "Modal",
                    state,
                    words,
                    wake: { sec: 65, usd: 0.26 },
                    awakeUntil: null,
                    standIn: "Alice (exact)",
                },
            },
            ...voices.map((voice, index) => (index === 0 ? { ...voice, canCopy: true } : voice)),
        ],
    });

    return {
        voices: data,
        "voices-empty": { ...data, voices: [], recordings: [] },
        "gpu-asleep": rented("asleep", "Asleep. Wakes in about 65 s. $4.10 of $30.00 used this month."),
        "gpu-awake": rented("awake", "Awake until 18:20. $4.28 of $30.00 used this month."),
        "gpu-limit": rented("limit", "At its limit. $29.90 of $30.00 used this month."),
    };
}

/** Writes the answers and the fixtures into `folder` and returns the file of each by its name. `upright` is a 9:16 still. */
export function writeBoardData(folder: string, movie: string, upright: string): Map<string, string> {
    const pages = join(folder, "pages");
    writePages(pages);
    const art = artIn(pages);
    const files = new Map<string, string>(
        ["videos", "videos-square", "videos-finished", "browse-start", "browse-found", "browse-channel"]
            .concat(["browse-take", "browse-paste", "accounts", "words"])
            .map((name) => [name, join(pages, `${name}.json`)])
    );

    const sets = pageSets(art, upright);
    const [card = {}] = rows(bag(sets["cards-danger"]["clip.list"]).clips);

    for (const [name, set] of Object.entries({ ...sets, "videos-finished": finishedVideo(pages, card, movie) })) {
        const file = join(pages, `board-${name}.json`);
        put(file, { methods: Object.fromEntries(Object.entries(set).map(([method, result]) => [method, { result }])) });
        files.set(name, file);
    }

    // The window reads the pauses and moods of a voice, and the words of its questions, from files beside its fixture.
    for (const beside of ["cues.json", "asks.json"].map((name) => join(dirname(VOICES), name)).filter(existsSync)) {
        put(join(folder, "fixtures", basename(beside)), read(beside));
    }

    for (const [name, data] of Object.entries({ ...windowVariants(), ...voiceStates() })) {
        const file = join(folder, "fixtures", `${name}.json`);
        put(file, data);
        files.set(name, file);
    }

    return files;
}

const account = (id: string, name: string, provider: string, mode: "subscription" | "metered") => ({
    id,
    name,
    provider,
    enabled: true,
    billing: { mode },
    credentials: {},
});

const yes = (id: string, howLong: string, until: string | null, span?: string) => ({
    id: `yes-${id}`,
    accounts: ["acc_work"],
    howLong,
    ...(span ? { span } : {}),
    givenAt: "2027-01-01T18:00:00.000Z",
    until,
    capUsd: null,
    via: "dialog",
    takenBy: null,
});

const use = (title: string, answer: Bag) => ({ title, yes: null, no: null, open: null, ...answer });

/** A home with invented AI accounts and answers, and a rented GPU in the asked state. */
export function writeHome(home: string, gpu: "none" | "asleep" | "limit"): string {
    const ai = join(home, ".genesis-tools", "ai");
    const accounts = [
        account("acc_work", "work", "anthropic-sub", "subscription"),
        account("acc_personal", "personal", "anthropic-sub", "subscription"),
        ...(gpu === "none" ? [] : [account("acc_gpu", "modal-alice", "modal", "metered")]),
    ];
    put(join(ai, "config.json"), { version: 4, _schemaVersion: 3, accounts, defaults: {} });
    put(join(ai, "consent.json"), {
        version: 1,
        notice: { after: "background" },
        tools: {
            clips: {
                title: "Clips",
                providers: ["anthropic-sub", "anthropic"],
                pool: ["acc_work", "acc_personal"],
                uses: {
                    script: use("Write and check a script", { yes: yes("a", "always", null) }),
                    titles: use("Titles and hooks", { yes: yes("b", "today", "2027-01-08T18:00:00.000Z", "7d") }),
                    stories: use("Find the stories of a stream", {
                        open: { request: "req-1", at: "2027-01-02T03:10:00.000Z" },
                    }),
                    look: use("Look at the camera", { no: { at: "2027-01-01T10:00:00.000Z", until: null } }),
                },
            },
            brain: {
                title: "Brain",
                providers: ["anthropic-sub"],
                pool: ["acc_personal"],
                uses: {
                    ask: use("Answers to your questions", {
                        yes: { ...yes("c", "today", "2027-01-30T18:00:00.000Z", "30d"), accounts: ["acc_personal"] },
                    }),
                },
            },
        },
    });

    if (gpu !== "none") {
        const now = new Date();
        put(join(ai, "gpu", "zonos3-small.json"), {
            version: 1,
            model: "zonos3-small",
            accountId: "acc_gpu",
            url: "https://example.com/invented",
            idleSec: 120,
            monthLimitUsd: 30,
            startsSec: [65, 61, 70],
            awake: null,
            month: { id: now.toISOString().slice(0, 7), usd: gpu === "limit" ? 29.9 : 4.1 },
        });
    }

    return home;
}
