/**
 * Invented page answers and drawings for the steps that no real data can show: Browse, the videos, the rude words and
 * who watches an account. The answers of the service's own fixtures are used where they exist, with drawn pictures in
 * place of their paths. No name of a real streamer or viewer belongs here.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";

const SERVICE = resolve(import.meta.dir, "..", "..", "src/clips/lib/service");

type Answers = Record<string, unknown>;

/** The answers of a fixture of the service, by method. */
export function methodsOf(area: string): Answers {
    const file = join(SERVICE, "areas", area, "fixture.json");
    const data: { methods: Record<string, { result: unknown }> } = SafeJSON.parse(readFileSync(file, "utf8"), {
        strict: true,
    });
    return Object.fromEntries(Object.entries(data.methods).map(([name, one]) => [name, one.result]));
}

/** A drawn scene with a drawn head: the picture of a clip that nobody has to hide. */
export function drawing(index: number, width = 640, height = 360): string {
    const grounds = ["#2b2340", "#17414a", "#4a2338", "#2f3b1c", "#1f2a52", "#4a3420", "#203a2c", "#3a1f4a"];
    const hats = ["#e2554f", "#f2b632", "#3fa7d6", "#59cd90", "#9b5de5", "#f15bb5"];
    const x = width * (0.28 + 0.09 * (index % 5));
    const y = height * 0.5;
    const r = Math.min(width, height) * 0.2;
    return [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`,
        `<rect width="${width}" height="${height}" fill="${grounds[index % grounds.length]}"/>`,
        `<rect y="${height * 0.68}" width="${width}" height="${height * 0.32}" fill="#63a84e"/>`,
        `<circle cx="${width * 0.82}" cy="${height * 0.2}" r="${r * 0.5}" fill="#ffe27a"/>`,
        `<path d="M${x - r * 1.7} ${y + r * 2.6}q${r * 0.2} ${-r * 1.5} ${r * 1.7} ${-r * 1.5}t${r * 1.7} ${r * 1.5}z" fill="#c2417a"/>`,
        `<circle cx="${x}" cy="${y}" r="${r}" fill="#f2c29b"/>`,
        `<path d="M${x - r} ${y - r * 0.25}a${r} ${r} 0 0 1 ${r * 2} 0z" fill="${hats[index % hats.length]}"/>`,
        `<circle cx="${x - r * 0.35}" cy="${y + r * 0.08}" r="${r * 0.11}"/><circle cx="${x + r * 0.35}" cy="${y + r * 0.08}" r="${r * 0.11}"/>`,
        `<ellipse cx="${x}" cy="${y + r * 0.5}" rx="${r * 0.28}" ry="${r * 0.13}" fill="#7a2733"/>`,
        "</svg>",
    ].join("");
}

/** The drawn head with nothing around it: what a card of a clip shows of the person in it. */
export function cutOut(index: number): string {
    const hats = ["#e2554f", "#f2b632", "#3fa7d6", "#59cd90", "#9b5de5", "#f15bb5"];
    return [
        '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="480">',
        '<path d="M40 480q16-220 160-220t160 220z" fill="#c2417a"/>',
        '<circle cx="200" cy="170" r="100" fill="#f2c29b"/>',
        `<path d="M100 145a100 100 0 0 1 200 0z" fill="${hats[index % hats.length]}"/>`,
        '<circle cx="165" cy="178" r="11"/><circle cx="235" cy="178" r="11"/>',
        '<ellipse cx="200" cy="220" rx="28" ry="13" fill="#7a2733"/>',
        "</svg>",
    ].join("");
}

/** Writes the drawing of this number once and answers its file. */
export type Art = (index: number, isPerson?: boolean) => string;

export const artIn =
    (folder: string): Art =>
    (index, isPerson = false) => {
        const file = join(folder, "art", `${isPerson ? "person-" : ""}${index % 24}.svg`);
        writeFileSync(file, isPerson ? cutOut(index % 24) : drawing(index % 24));
        return file;
    };

const CHANNELS = [
    { site: "twitch", channel: "nightowl", followers: 48200, live: true },
    { site: "kick", channel: "nightowl", followers: 12900, live: false },
] as const;

const TITLES = [
    "The bridge goes first",
    "A crocodile said hello",
    "Toast for two",
    "The jump did not work out",
    "Who drove into my cart?",
    "That is a whale",
    "A polite robbery",
    "The long way home",
];

function head(at: (typeof CHANNELS)[number], picture: string) {
    const url = at.site === "twitch" ? `https://www.twitch.tv/${at.channel}` : `https://kick.com/${at.channel}`;
    return { ...at, name: "Night Owl", picture, url };
}

function browsePages(art: (index: number) => string): Record<string, Answers> {
    const clips = TITLES.map((title, index) => ({
        site: "twitch",
        id: `clip-${index + 1}`,
        url: `https://www.twitch.tv/nightowl/clip/invented-${index + 1}`,
        title,
        thumbnail: art(index),
        durationSec: [31, 58, 24, 45, 62, 19, 37, 51][index],
        views: [4200, 3100, 2400, 1900, 1200, 860, 540, 310][index],
        createdAt: `2026-12-${27 - (index % 4)}T19:1${index}:00.000Z`,
        creator: ["alice", "bob", "carol"][index % 3],
        category: "Pond Simulator",
        mature: false,
        play: "https://example.com/invented/clip.m3u8",
        clipId: index === 1 ? "clip-here" : null,
    }));
    const streams = ["Slow evening by the pond", "Building the long bridge", "Just talking", "Crocodile night"].map(
        (title, index) => ({
            site: "twitch",
            id: `stream-${index + 1}`,
            url: `https://www.twitch.tv/videos/100000${index + 1}`,
            title,
            startedAt: `2026-12-${28 - index * 2}T18:00:00.000Z`,
            durationSec: [18420, 12600, 7260, 21900][index],
            live: index === 0,
            locked: index === 2 ? "Only for subscribers." : null,
            expiresAt: `2027-01-${10 - index}T18:00:00.000Z`,
            here: index === 1,
        })
    );
    const channel = head(CHANNELS[0], art(0));
    const found = {
        typed: "name",
        found: CHANNELS.map((one, index) => head(one, art(index))),
        missing: [],
        open: null,
        addresses: [],
        refused: [],
    };
    const known = ["Night Owl", "Paper Fox", "Tin Kettle", "Moss Badger"].map((name, index) => ({
        slug: name.toLowerCase().replace(" ", ""),
        name,
        picture: art(index),
        channels: [{ site: index % 2 ? "kick" : "twitch", channel: name.toLowerCase().replace(" ", "") }],
    }));
    const shared: Answers = {
        "browse.known": { streamers: known },
        "browse.find": found,
        "browse.clips": { head: channel, clips, next: null, partial: null },
        "browse.streams": { head: channel, streams },
        "browse.takes": { takes: [] },
        "browse.locked": { locked: null },
        "browse.play": { url: "https://example.com/invented/clip.m3u8" },
        "browse.take": { takeId: null, jobs: [] },
        "browse.retry": {},
        "browse.watch": { slug: "nightowl" },
    };
    const items = ["done", "loading", "waiting", "failed"].map((state, index) => ({
        key: `i${index + 1}`,
        url: clips[index + 2].url,
        title: clips[index + 2].title,
        fromSec: null,
        toSec: null,
        state,
        clipId: state === "done" ? "clip-done" : null,
        error: state === "failed" ? "The site did not answer. Look at your network and try again." : null,
    }));
    const take = {
        version: 1,
        id: "20261229120000-ab12",
        createdAt: "2026-12-29T12:00:00.000Z",
        want: "clips",
        title: null,
        format: "16x9",
        video: null,
        items,
    };
    const addresses = [0, 2, 3].map((index) => ({
        kind: "clip",
        url: clips[index].url,
        title: clips[index].title,
        thumbnail: clips[index].thumbnail,
        durationSec: clips[index].durationSec,
        clipId: null,
        locked: null,
    }));
    addresses.push({
        kind: "stream",
        url: streams[0].url,
        title: streams[0].title,
        thumbnail: art(5),
        durationSec: streams[0].durationSec,
        clipId: null,
        locked: null,
    });

    return {
        "browse-start": shared,
        "browse-channel": { ...shared, "browse.find": { ...found, open: { site: "twitch", channel: "nightowl" } } },
        "browse-found": shared,
        "browse-take": {
            ...shared,
            "browse.find": { ...found, open: { site: "twitch", channel: "nightowl" } },
            "browse.takes": { takes: [take] },
        },
        "browse-paste": {
            ...shared,
            "browse.find": {
                typed: "addresses",
                found: [],
                missing: [],
                open: null,
                addresses,
                refused: [{ line: "https://example.com/holiday", why: "This is no address of Twitch or Kick." }],
            },
        },
    };
}

/** Every invented poster of a fixture ("/invented/…jpg") becomes a drawing, and every person of a card a cut-out head. */
export function drawn(answers: Answers, art: Art): Answers {
    const seen = new Map<string, string>();
    const text = SafeJSON.stringify(answers).replace(/\/invented\/[^"\\]+\.(jpg|png)/g, (path) => {
        const known = seen.get(path) ?? art(seen.size, path.endsWith("/cover.png"));
        seen.set(path, known);
        return known;
    });
    return SafeJSON.parse(text, { strict: true }) as Answers;
}

function videoPages(art: Art): Record<string, Answers> {
    const all = drawn({ ...methodsOf("compilation"), ...methodsOf("video-post") }, art);
    const video = all["compilation.get"] as { compilation: Record<string, unknown>; [key: string]: unknown };
    const list = all["compilation.list"] as { formats: unknown[] };
    const formats = [
        { id: "16x9", title: "Wide", full: { width: 1920, height: 1080 } },
        { id: "1x1", title: "Square", full: { width: 1080, height: 1080 } },
        { id: "9x16", title: "Upright", full: { width: 1080, height: 1920 } },
    ];
    const withMusic = { ...video.compilation, music: { file: "/invented/Evening walk.m4a", volume: 0.2 } };
    const shared: Answers = {
        ...all,
        "compilation.list": { ...list, formats },
        "compilation.get": { ...video, compilation: withMusic },
        "audience.video": methodsOf("audience")["audience.video"],
    };

    return {
        videos: shared,
        "videos-square": {
            ...shared,
            "compilation.get": { ...video, compilation: { ...withMusic, format: "1x1" } },
        },
        "videos-finished": {
            ...shared,
            "compilation.get": {
                ...video,
                compilation: withMusic,
                state: "ready",
                made: { kind: "finished", changed: 0 },
                toRender: { draft: { parts: 0, seconds: 0, say: "" }, full: { parts: 0, seconds: 0, say: "" } },
                byHand: [],
                entries: (video.entries as Record<string, unknown>[]).map((entry) => ({
                    ...entry,
                    part: { draft: "have", full: "have" },
                })),
            },
        },
    };
}

/** An account that says who watches it, so that Posting shows the choice. */
function accountPages(): Answers {
    const data: { overview: { channels: { accounts: Record<string, unknown>[] }[] }; publishers: unknown[] } =
        SafeJSON.parse(readFileSync(join(SERVICE, "__fixtures__", "window.json"), "utf8"), { strict: true });
    const levels = ["every-app", "with-children", "grown-ups"];
    const channels = data.overview.channels.map((channel) => ({
        ...channel,
        accounts: channel.accounts.map((account, index) => ({ ...account, audience: levels[index % levels.length] })),
    }));

    return {
        overview: { ...data.overview, channels },
        "publisher.list": { publishers: data.publishers },
        "audience.account": {},
        "channel.add": {},
    };
}

export function writePages(folder: string): void {
    mkdirSync(join(folder, "art"), { recursive: true });
    const art = artIn(folder);
    const files: Record<string, Answers> = {
        ...browsePages(art),
        ...videoPages(art),
        words: methodsOf("audience"),
        accounts: accountPages(),
    };

    for (const [name, answers] of Object.entries(files)) {
        const methods = Object.fromEntries(Object.entries(answers).map(([method, result]) => [method, { result }]));
        writeFileSync(join(folder, `${name}.json`), SafeJSON.stringify({ methods }));
    }
}
