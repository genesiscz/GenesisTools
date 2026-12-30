import { afterEach, describe, expect, test } from "bun:test";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEdit } from "@app/recorder/lib/movie-client";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import type { ClipProvider } from "@app/video/clips/types";
import { SafeJSON } from "@genesiscz/utils/json";
import { jsonItems, jsonMembers, skipJsonSpace } from "@genesiscz/utils/json-spans";
import { formatOfAspect } from "@genesiscz/utils/recording-editor/formats";
import { projectPathFor, readProject, wholeProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import { RpcSocketClient } from "@genesiscz/utils/rpc/socket-client";
import { VaultKeyDeniedError } from "@genesiscz/utils/security/keyring/app-gate";
import { z } from "zod";
import { activitySchema } from "../activity";
import { candidatesFileSchema, PLACES_VERSION, saveCandidates } from "../candidates";
import { saveChannels } from "../channels";
import { readClip, saveClip } from "../clip";
import { locateCandidate } from "../cut";
import { saveFacts } from "../facts";
import { wordsForWindow } from "../for-window";
import { saveSignals, signalsFileSchema } from "../measure/results";
import { transcriptPathFor } from "../paths";
import { LIVE_PREPARE } from "../prepare/live";
import type { PrepareRun } from "../prepare/state";
import { fakePosting } from "../publishers/test-posting";
import { addRangeCandidate } from "../range-candidate";
import { noTrack } from "../reader/recording-track";
import { NewerPicture, StillLine } from "../still-line";
import { readStreamerMemory } from "../streamer-memory";
import { fakeDoor, PAGE_ONE, VOICE_ROW } from "../studio/test-video";
import { factsWith, HEAD, heads, SOURCE, speech, WEBCAM } from "../test-facts";
import { AREAS } from "./areas";
import { WHO_JOBS } from "./areas/settings/protocol";
import {
    clipDetailSchema,
    clipsApi,
    effectRowSchema,
    type Job,
    jobSchema,
    NOTIFICATION_SCHEMAS,
    overviewSchema,
} from "./protocol";
import { type ClipsService, startClipsService } from "./service";
import { asWindow, quietClock, quietMac } from "./test-service";

const fixtureSchema = z.object({
    methods: z.record(
        z.string(),
        z.object({ params: z.unknown(), result: z.unknown(), otherResults: z.array(z.unknown()).optional() })
    ),
    events: z.object({
        job: z.array(z.unknown()),
        changed: z.array(z.unknown()),
        prepare: z.array(z.unknown()),
    }),
});

const fixtures = fixtureSchema.parse(
    SafeJSON.parse(readFileSync(join(import.meta.dir, "__fixtures__", "protocol.json"), "utf8"), { strict: true })
);

const inAreas: ReadonlySet<string> = new Set(
    Object.values(AREAS).flatMap((methods) => methods.map((method): string => method.name))
);

describe("the clips service protocol", () => {
    // An area keeps the examples of its methods beside them, also of those that no service has yet.
    const own = clipsApi.methods.filter((method) => !inAreas.has(method.name));

    test("has one fixture for every method and no other", () => {
        expect(Object.keys(fixtures.methods).sort()).toEqual(own.map((method) => method.name).sort());
    });

    test("the invented video of the window fits the studio methods", () => {
        const answers = z.record(z.string(), z.unknown()).parse(
            SafeJSON.parse(readFileSync(join(import.meta.dir, "__fixtures__", "studio.json"), "utf8"), {
                strict: true,
            })
        );
        const same = z.object({ as: z.string() });
        const studio = own.filter((method) => method.name.startsWith("studio.") && method.name !== "studio.still");
        expect(studio.length).toBeGreaterThan(10);

        for (const { name, result } of studio) {
            const alias = same.safeParse(answers[name]);
            const answer = alias.success ? answers[alias.data.as] : answers[name];
            expect({ name, error: result.safeParse(answer).error?.message }).toEqual({ name, error: undefined });
        }
    });

    test("every fixture fits its schema", () => {
        for (const method of own) {
            const fixture = fixtures.methods[method.name];
            expect(method.params.safeParse(fixture.params).error?.message).toBeUndefined();

            for (const result of [fixture.result, ...(fixture.otherResults ?? [])]) {
                expect(method.result.safeParse(result).error?.message).toBeUndefined();
            }
        }

        for (const job of fixtures.events.job) {
            expect(NOTIFICATION_SCHEMAS.job.safeParse(job).error?.message).toBeUndefined();
        }

        for (const changed of fixtures.events.changed) {
            expect(NOTIFICATION_SCHEMAS.changed.safeParse(changed).error?.message).toBeUndefined();
        }

        for (const run of fixtures.events.prepare) {
            expect(NOTIFICATION_SCHEMAS.prepare.safeParse(run).error?.message).toBeUndefined();
        }
    });
});

test("every method of an area has an invented answer that fits", () => {
    const areaSchema = z.object({
        methods: z.record(z.string(), z.object({ params: z.unknown(), result: z.unknown() })),
    });

    for (const [area, methods] of Object.entries(AREAS)) {
        const text = readFileSync(join(import.meta.dir, "areas", area, "fixture.json"), "utf8");
        const examples = areaSchema.parse(SafeJSON.parse(text, { strict: true })).methods;
        expect(Object.keys(examples).sort()).toEqual(methods.map((method) => method.name).sort());

        for (const method of methods) {
            expect(method.params.safeParse(examples[method.name].params).error?.message).toBeUndefined();
            expect(method.result.safeParse(examples[method.name].result).error?.message).toBeUndefined();
        }
    }
});

/** The invented recordings and clips that the Swift window draws in its pictures and tests. */
const windowSchema = z.object({
    overview: overviewSchema,
    activity: z.record(z.string(), activitySchema),
    candidates: z.record(z.string(), candidatesFileSchema),
    clips: z.record(z.string(), clipDetailSchema),
    effects: z.array(effectRowSchema),
    jobs: z.array(jobSchema),
});

test("the window's invented data fits the protocol", () => {
    const text = readFileSync(join(import.meta.dir, "__fixtures__", "window.json"), "utf8");
    expect(windowSchema.safeParse(SafeJSON.parse(text, { strict: true })).error?.message).toBeUndefined();
});

/** The first object that names a key twice, as a path. */
function repeatedKeyIn(bytes: Buffer, at = skipJsonSpace(bytes, 0), path = "$"): string | null {
    const opens = String.fromCharCode(bytes[at]);
    if (opens !== "{" && opens !== "[") {
        return null;
    }

    const parts = opens === "{" ? jsonMembers(bytes, at)?.members : jsonItems(bytes, at);
    if (!parts) {
        return path;
    }

    for (const [index, part] of parts.entries()) {
        const found = repeatedKeyIn(bytes, part.start, `${path}.${"key" in part ? part.key : index}`);
        if (found) {
            return found;
        }
    }

    return null;
}

// Swift reads the first of two equal keys and JSON.parse the last, and a merge without a conflict can leave both.
test("no fixture names a key twice", () => {
    const folder = join(import.meta.dir, "__fixtures__");
    for (const name of readdirSync(folder).filter((file) => file.endsWith(".json"))) {
        expect([name, repeatedKeyIn(readFileSync(join(folder, name)))]).toEqual([name, null]);
    }

    expect(repeatedKeyIn(Buffer.from('{ "a": [{ "b": 1 }, { "b": 1, "c": {}, "b": 2 }] }'))).toBe("$.a.1");
});

test("the stage goes before a list, the newest picture first, and one that nobody waits for is not drawn", async () => {
    const drawn: string[] = [];
    const gates: Array<() => void> = [];
    const line = new StillLine(({ out }) => {
        drawn.push(out);
        return new Promise((done) => gates.push(() => done({ width: 9, height: 16 })));
    });
    const { signal } = new AbortController();
    const still = (out: string, more: object = {}) =>
        line.draw({ ...{ edit: "e.json", atSec: 0, out, width: 90 }, ...more }, signal).then(
            () => out,
            (error: unknown) => (error instanceof NewerPicture ? `${out} is old` : "failed")
        );
    const asked = [
        ...[still("running"), still("tile", { isSmall: true }), still("before", { isOld: () => true })],
        still("newest"),
    ];

    for (let index = 0; index < 3; index++) {
        gates[index]();
        await Bun.sleep(1);
    }

    expect(await Promise.all(asked)).toEqual(["running", "tile", "before is old", "newest"]);
    expect(drawn).toEqual(["running", "newest", "tile"]);
});

const YOUTUBE = "https://www.youtube.com/watch?v=abcdefghijk";
const TWITCH = "https://www.twitch.tv/videos/1000001";
const STREAM = "https://example.com/chunked/index-dvr.m3u8";

/** Invented channels of both sites: Browse never asks a real one in a test. */
function standInSites(): typeof CLIP_PROVIDERS {
    const site = (id: "kick" | "twitch"): ClipProvider => ({
        ...CLIP_PROVIDERS[id],
        channelHead: async (channel) => ({
            ...{ provider: id, channel, name: "Streamer B", picture: null, followers: 9, live: false },
            url: `https://example.com/${channel}`,
        }),
        clipPage: async () => ({ clips: [], next: null, partial: null }),
        listVods: async () => [],
        fetchVod: async (vodId) => ({
            ...{ provider: id, id: vodId, streamId: vodId, title: "Evening", channel: "streamer-b" },
            ...{ startedAt: "2026-12-27T18:00:00.000Z", durationSec: 3600, live: false, access: "public" },
            pageUrl: null,
        }),
        refusal: async () => null,
        fetchClip: async () => {
            throw new Error("fetch failed");
        },
        clipMedia: async () => ({ url: "https://example.com/clip.mp4", quality: "source", best: true }),
    });
    return { kick: site("kick"), twitch: site("twitch") };
}

function candidatesFor(id: string, url: string, site: "twitch" | "youtube", candidateId: string) {
    saveCandidates({
        version: 1,
        vod: { id, url, site, title: "A long night", streamer: "streamer-a", durationSec: 600, chat: null },
        foundAt: "2026-01-01T00:00:00.000Z",
        placesVersion: PLACES_VERSION,
        candidates: [
            { id: candidateId, vodUrl: url, fromSec: 100, toSec: 130, score: 2, reasons: ["loud"], state: "new" },
        ],
    });
}

test("no sentence for a window names a command", () => {
    const said = [
        ["/x/a.mp4 was not scanned yet. Run: tools clips scan /x/a.mp4", "/x/a.mp4 was not scanned yet."],
        ["A channel m already exists; change it with `tools clips channels edit m`", "A channel m already exists."],
        [
            "The post is not there. Look on the profile, or ask with: tools clips posts --refresh",
            "The post is not there. Look on the profile.",
        ],
        ["Known: none yet (tools clips channels add)", "Known: none yet."],
        ["Name the effect: tools clips effects <effect> --on|--off", "Name the effect."],
        ["TikTok refused the file: it is too long", "TikTok refused the file: it is too long"],
    ];

    for (const [written, read] of said) {
        expect(wordsForWindow(written)).toBe(read);
    }
});

describe("the clips service on its socket", () => {
    const home = process.env.GENESIS_TOOLS_HOME;
    let folder = "";
    let service: ClipsService | undefined;
    let client: RpcSocketClient | undefined;
    const posting = fakePosting();

    afterEach(async () => {
        client?.close();
        service?.stop("test");
        await service?.stopped;
        await posting.sites.stop();

        if (home === undefined) {
            delete process.env.GENESIS_TOOLS_HOME;
        } else {
            process.env.GENESIS_TOOLS_HOME = home;
        }

        rmSync(folder, { recursive: true, force: true });
    });

    test("answers every method, queues heavy jobs and cancels one", async () => {
        folder = mkdtempSync(join(tmpdir(), "clips-svc-"));
        process.env.GENESIS_TOOLS_HOME = join(folder, "home");
        mkdirSync(process.env.GENESIS_TOOLS_HOME);
        const movie = join(folder, "streamer-a.mp4");
        writeFileSync(movie, "");
        writeProject(projectPathFor(movie), wholeProject({ video: movie, durationUs: 30_000_000, ...SOURCE }));
        const spoken = speech(9, "That was close. Really close.", 0.4);
        const window = { kind: "webcam-box" as const, fromSec: 0, toSec: 30, box: WEBCAM, score: 1 };
        saveFacts({
            ...factsWith([window, ...heads(0, 30, () => HEAD), ...spoken, { kind: "loudness", atSec: 12, z: 4 }]),
            movie,
        });
        candidatesFor("twitch-1000001", TWITCH, "twitch", "twitch-1000001-1");
        candidatesFor("youtube-abcdefghijk", YOUTUBE, "youtube", "youtube-abcdefghijk-1");
        const clip = {
            version: 1 as const,
            id: "twitch-1000001-1",
            title: "A long night",
            streamer: "streamer-a",
            language: "en",
            movie,
            durationSec: 30,
            source: { site: "twitch" as const, url: TWITCH, fromSec: 100, toSec: 130, chat: null },
            candidateId: "twitch-1000001-1",
            createdAt: "2026-01-01T00:00:00.000Z",
        };
        saveClip(clip);
        saveChannels({
            version: 1,
            channels: [{ id: "mixed", name: "Mixed", scope: { kind: "mixed" }, accounts: [] }],
            publications: [],
        });

        const vault = { isShut: true, asked: 0 };
        let release = () => {};
        let rendering = new Promise<void>((done) => {
            release = done;
        });
        const runs: string[][] = [];
        const studioPicture = {
            provider: "xai",
            model: "picture-one",
            kind: "image",
            title: "",
            shape: {},
            readAt: "",
        } as const;
        const fakeDoorOnce = fakeDoor(join(folder, "voices"), [
            VOICE_ROW,
            { ...studioPicture, price: [{ per: "picture", usd: 0.02 }] },
        ]);
        const started = await startClipsService({
            dir: join(folder, "svc"),
            idleMs: 0,
            mac: quietMac,
            callerReads: asWindow,
            deps: {
                readStream: async (url) => (url === TWITCH ? { url: STREAM, previewUrl: STREAM } : null),
                transcribe: async (args) => {
                    const segments = [{ start: 1, end: 4, text: "That was close." }];
                    writeFileSync(args[args.indexOf("--output") + 1], SafeJSON.stringify({ segments }));
                    return { success: true, stderr: "" };
                },
                requireExporter: () => {},
                canExport: () => true,
                clock: quietClock,
                renderStill: async ({ out, width }) => {
                    writeFileSync(out, "picture");
                    return { width, height: (width * 16) / 9 };
                },
                loadFullQuality: async () => true,
                browse: standInSites(),
                loadMovieAgain: async (clipId) => {
                    const clip = readClip(clipId);
                    writeFileSync(clip.movie, "movie");
                    return clip;
                },
                scan: async ({ movie: scanned }) => {
                    const facts = { ...factsWith([window, ...heads(0, 30, () => HEAD)]), movie: scanned };
                    saveFacts(facts);
                    const nothing = { native: null, matte: null, music: null, newWebcamBox: null, streamer: null };
                    return { facts, ran: [], skipped: [], failed: [], ...nothing };
                },
                hearPart: async () => {
                    throw new Error("the network is away");
                },
                loadLonger: async () => {
                    throw new Error("the network is away");
                },
                studio: {
                    openDoor: async () => fakeDoorOnce,
                    loadPage: async (url) => ({ html: PAGE_ONE, url }),
                },
                writer: {
                    openModel: async () => ({
                        model: "fake",
                        account: "work",
                        ask: async ({ step, schema }) => ({
                            object: schema.parse({ statesAFact: true, grade: "cannot-tell", words: "", why: "fake" }),
                            call: { step, seconds: 0, inputTokens: 1, outputTokens: 1 },
                        }),
                    }),
                    loadPage: async (url) => ({ html: PAGE_ONE, url }),
                    drivers: () => [],
                },
                measuring: {
                    plan: async ({ groups }) => ({
                        stages: [],
                        seconds: groups.length > 1 ? 600 : 5,
                        megabytes: 700,
                        measuredHere: true,
                    }),
                    run: async ({ groups }) => {
                        const { signals, vod } = signalsFileSchema.parse(fixtures.methods["recording.signals"].result);
                        saveSignals(
                            vod,
                            groups,
                            signals.map(({ spans, missing, ...signal }) => ({ signal, spans, missing }))
                        );
                    },
                    refresh: async () => {},
                },
                reading: {
                    words: async (vodId) =>
                        vodId.startsWith("youtube")
                            ? { from: "captions", language: "cs", lines: [], say: "the captions" }
                            : noTrack({ durationSec: 3600 }),
                    run: async ({ onProgress }) => {
                        if (vault.isShut) {
                            const cause = new VaultKeyDeniedError("clips", "denied");
                            throw new Error("the model call failed", { cause });
                        }

                        onProgress?.(0.5, "Reading piece 1 of 1");
                    },
                    account: async () => ({ account: "work", needs: null }),
                    askAgain: () => {
                        vault.asked += 1;
                    },
                },
                posting: posting.deps,
                prepare: {
                    ...LIVE_PREPARE,
                    requireApp: () => {},
                    resolve: async (from) => ({
                        kind: "recording",
                        id: "twitch-1000001",
                        from,
                        title: "A long night",
                        streamer: "streamer-a",
                        site: "twitch",
                    }),
                    chat: async () => {},
                    curves: async () => {},
                    moments: async () => [
                        {
                            momentId: "twitch-1000001-300",
                            stream: "twitch-1000001",
                            peakSec: 310,
                            clipped: null,
                            title: null,
                            score: 9,
                            kind: "laugh",
                            reasons: ["loud"],
                            why: [],
                            file: null,
                        },
                    ],
                    cut: async () => {
                        const copy = join(folder, "prepared.mp4");
                        writeFileSync(copy, "");
                        writeProject(
                            projectPathFor(copy),
                            wholeProject({ video: copy, durationUs: 30_000_000, ...SOURCE })
                        );
                        const id = "twitch-1000001-300";
                        return { clip: saveClip({ ...clip, id, movie: copy }), quality: "low", notes: [] };
                    },
                    cutout: async () => {
                        throw new Error("no app in a test");
                    },
                    scan: async (path) => {
                        saveFacts({ ...factsWith(heads(0, 30, () => WEBCAM)), movie: path });
                    },
                    preview: async (made) => ({ movie: made.movie, poster: null }),
                    transcribe: async (made) => {
                        const segments = [{ start: 1, end: 4, text: "That was close." }];
                        writeFileSync(transcriptPathFor(made.movie), SafeJSON.stringify({ segments }));
                    },
                    titles: async () => {
                        throw new Error("no account in a test");
                    },
                },
                titleDoor: async () => ({
                    provider: "anthropic-sub",
                    model: "claude-test",
                    effort: "low",
                    ask: async ({ system }) => {
                        if (system.includes("checkable fact")) {
                            return { object: { claims: [{ line: 1, claim: "That was close" }] }, costUsd: 0 };
                        }

                        const text = { text: "That was close", lines: [1] };
                        return { object: { hooks: [text], title: text }, costUsd: 0 };
                    },
                }),
                renderExport: async (argv) => {
                    if (argv.includes("--looks")) {
                        return { code: 0, stdout: SafeJSON.stringify({ ok: true }), stderr: "" };
                    }

                    runs.push(argv);
                    await rendering;
                    const out = argv[argv.indexOf("--out") + 1];
                    writeFileSync(out, "movie");
                    return { code: 0, stdout: SafeJSON.stringify({ ok: true, path: out }), stderr: "" };
                },
            },
        });

        if (started.status !== "started") {
            throw new Error("no service started");
        }

        service = started.service;
        client = await RpcSocketClient.connect({
            socket: service.entry.socket,
            logScope: "clips-test",
            label: "clips service",
        });
        const events: Job[] = [];
        const moved: PrepareRun[] = [];
        client.onNotification(({ method, params }) => {
            if (method === "prepare") {
                moved.push(NOTIFICATION_SCHEMAS.prepare.parse(params));
            }

            if (method === "job") {
                events.push(NOTIFICATION_SCHEMAS.job.parse(params));
            }
        });
        await client.call("subscribe", {});

        const called = new Set<string>();
        const call = async <M extends (typeof clipsApi.methods)[number]["name"]>(name: M, params: unknown) => {
            const method = clipsApi.methods.find((item) => item.name === name);

            if (!method) {
                throw new Error(name);
            }

            called.add(name);
            const answer = await client?.call(name, params);
            return method.result.parse(answer) as z.infer<
                Extract<(typeof clipsApi.methods)[number], { name: M }>["result"]
            >;
        };
        const settled = async (jobId: string): Promise<Job> => {
            for (;;) {
                const job = (await call("job.list", {})).jobs.find((item) => item.id === jobId);

                if (job && !["queued", "running"].includes(job.state)) {
                    return job;
                }

                await Bun.sleep(20);
            }
        };

        await call("hello", { protocol: 1 });
        expect((await call("overview", {})).recordings).toHaveLength(2);
        const open = await call("recording.open", { url: YOUTUBE });
        expect((await settled(open.job.id)).state).toBe("done");
        await call("recording.activity", { vodId: "youtube-abcdefghijk" });
        await call("recording.candidates", { vodId: "twitch-1000001" });
        expect((await call("recording.stream", { vodId: "twitch-1000001" })).url).toBe(STREAM);
        await expect(call("recording.stream", { vodId: "youtube-abcdefghijk" })).rejects.toThrow("own page");
        await call("candidate.set", { vodId: "twitch-1000001", id: "twitch-1000001-1", state: "kept" });

        expect(await call("recording.words", { vodId: "twitch-1000001" })).toMatchObject({ messages: null, words: [] });
        const near = { vodId: "twitch-1000001", fromSec: 10, toSec: 40 };
        expect(await call("recording.near", near)).toEqual({ sound: null, chat: null, loading: true });
        await expect(call("recording.near", { ...near, toSec: 700 })).rejects.toThrow("10 minutes");
        expect(await call("recording.transcribe", { vodId: "twitch-1000001" })).toMatchObject({ status: "confirm" });
        expect(await call("words.settings.set", { wholeStream: "button" })).toEqual({ wholeStream: "button" });
        expect(await call("words.settings.get", {})).toEqual({ wholeStream: "button" });
        await expect(call("recording.signals", { vodId: "twitch-1000001" })).rejects.toThrow("Nobody measured");
        const long = await call("recording.measure", { vodId: "twitch-1000001", groups: ["voice", "faces"] });
        expect(long).toMatchObject({ job: null, plan: { say: "about 10 min and 700 MB to load" } });
        const short = await call("recording.measure", { vodId: "twitch-1000001", groups: ["voice"] });
        expect(short.job && (await settled(short.job.id)).state).toBe("done");
        const only = { vodId: "twitch-1000001", groups: ["voice"], planOnly: true };
        expect((await call("recording.measure", only)).job).toBeNull();
        expect((await call("recording.signals", { vodId: "twitch-1000001" })).signals[0].id).toBe("laugh");

        const silent = await call("recording.read", { vodId: "twitch-1000001", confirmed: true });
        expect(silent).toMatchObject({ plan: null, job: null, words: { from: null, workSec: 349, share: null } });
        const unread = await call("recording.read", { vodId: "youtube-abcdefghijk" });
        expect(unread).toMatchObject({ job: null, plan: { isDone: false, account: "work", needs: null } });
        const read = { vodId: "youtube-abcdefghijk", confirmed: true };
        const refused = await call("recording.read", read);
        expect(refused.job && (await settled(refused.job.id))).toMatchObject({
            state: "failed",
            message:
                "GenesisTools may not use your Claude account yet, so nothing was read. Try again, and allow it in its window.",
        });
        vault.isShut = false;
        const reading = await call("recording.read", read);
        expect(reading.job && (await settled(reading.job.id)).state).toBe("done");
        // Each press of a person lets GenesisTools open its window again, also after a "no".
        expect(vault.asked).toBe(2);

        expect((await call("clip.transcribe", { clipId: clip.id })).status).toBe("confirm");
        expect(existsSync(transcriptPathFor(movie))).toBe(false);
        const words = await call("clip.transcribe", { clipId: clip.id, confirmed: true });
        expect(words.status).toBe("started");

        if (words.status === "started") {
            expect((await settled(words.job.id)).state).toBe("done");
        }

        const cut = await call("clip.cut", { vodId: "twitch-1000001", candidateId: "twitch-1000001-1" });
        expect((await settled(cut.job.id)).result?.clipId).toBe(clip.id);
        expect((await call("clip.get", { clipId: clip.id })).transcript).toBe(true);
        const range = addRangeCandidate("twitch-1000001", 200, 230);
        expect(locateCandidate(range.id).candidate.fromSec).toBe(200);
        const proposed = await call("clip.propose", { clipId: clip.id });
        expect((await settled(proposed.job.id)).state).toBe("done");
        const { proposals } = await call("clip.get", { clipId: clip.id });
        const layout = proposals.find((item) => item.ops.length > 0);
        expect(layout).toBeDefined();
        const preview = { clipId: clip.id, proposalId: layout?.id };
        const asked = await call("clip.preview", preview);
        expect(asked.status).toBe("started");
        release();

        if (asked.status === "started") {
            expect((await settled(asked.job.id)).state).toBe("done");
        }

        const ready = await call("clip.preview", preview);
        expect(ready.status === "ready" && ready.spans.length).toBe(1);
        expect(runs.map((argv) => argv.slice(-4))).toEqual([["--size", "360x640", "--fps", "30"]]);
        expect((await call("clip.get", { clipId: clip.id })).proposals.every((item) => item.state === "proposed")).toBe(
            true
        );
        rendering = new Promise<void>((done) => {
            release = done;
        });
        const taken = await call("proposal.set", { clipId: clip.id, ids: [layout?.id], state: "accepted" });
        // The accepted effect gives the same pictures as its preview, so nothing is rendered twice.
        expect((await call("clip.preview", preview)).status).toBe("ready");
        expect(taken.changed).toHaveLength(1);
        await call("clip.undo", { clipId: clip.id });
        const dropped = await call("proposal.set", { clipId: clip.id, ids: [layout?.id], state: "dropped" });
        expect(dropped.proposals.find((item) => item.id === layout?.id)?.state).toBe("dropped");
        expect(readStreamerMemory("streamer-a").effects[layout?.effect ?? ""]?.droppedInARow).toBe(1);
        const reopened = await call("proposal.set", { clipId: clip.id, ids: [layout?.id], state: "proposed" });
        expect(reopened.proposals.find((item) => item.id === layout?.id)?.state).toBe("proposed");
        expect(readStreamerMemory("streamer-a").effects[layout?.effect ?? ""]?.droppedInARow).toBe(0);
        const at = { clipId: clip.id, id: layout?.id };
        const tuned = await call("proposal.tune", { ...at, values: { "face-height": 0.6 } });
        expect(tuned.proposals.find((item) => item.id === layout?.id)).toMatchObject({
            state: "accepted",
            changed: true,
        });
        expect(tuned.undo).toBe("Face over game");
        await expect(call("proposal.tune", { ...at, values: { colour: "red" } })).rejects.toThrow("no control colour");
        const still = await call("proposal.still", { ...at, values: { "face-height": 0.5 }, atSec: 3 });
        expect(existsSync(still.path)).toBe(true);
        await call("proposal.still", { clipId: clip.id, look: { layout: "whole" }, atSec: 3 });
        // The example of an effect stands on the clip itself, so no second has to be named for it.
        const ground = await call("proposal.still", { clipId: clip.id, bare: true });
        expect(existsSync(ground.path)).toBe(true);
        expect(ground.note).toBeNull();
        await expect(call("proposal.still", { clipId: clip.id })).rejects.toThrow("Name the second");
        // The page of a video counts what the clip plays, and two seconds are out before its fourth one.
        await call("piece.cut", { clipId: clip.id, fromSec: 1, toSec: 3 });
        expect((await call("proposal.still", { clipId: clip.id, playsAtSec: 2 })).atSec).toBe(4);
        await call("clip.undo", { clipId: clip.id });
        const hooked = await call("clip.hook.set", { clipId: clip.id, text: "Nobody saw it" });
        expect(hooked.hook?.text).toBe("Nobody saw it");
        const other = await call("proposal.still", { clipId: clip.id, hook: "Somebody saw it", atSec: 1 });
        expect(existsSync(other.path)).toBe(true);
        expect((await call("clip.get", { clipId: clip.id })).hook?.text).toBe("Nobody saw it");
        expect((await call("clip.undo", { clipId: clip.id })).hook).toBeNull();
        const notInIt = { clipId: clip.id, effect: "punch-in", atSec: 11 };
        const shownIn = await call("proposal.still", notInIt);
        // A list asks for it again and again: the same clip is drawn once.
        const drawnAt = statSync(shownIn.path).mtimeMs;
        expect(await call("proposal.still", notInIt)).toEqual(shownIn);
        expect(statSync(shownIn.path).mtimeMs).toBe(drawnAt);
        await expect(call("proposal.still", { ...notInIt, look: { layout: "whole" } })).rejects.toThrow(
            "one new effect"
        );
        const reset = await call("proposal.reset", at);
        expect(reset.proposals.find((item) => item.id === layout?.id)?.changed).toBe(false);
        expect((await call("clip.undo", { clipId: clip.id })).proposals.find((item) => item.changed)?.id).toBe(
            layout?.id
        );
        expect((await call("clip.redo", { clipId: clip.id })).proposals.some((item) => item.changed)).toBe(false);
        const looked = await call("clip.look", { clipId: clip.id, look: { layout: "whole" } });
        expect(looked.look.layout.value).toBe("whole");
        const zoom = { clipId: clip.id, effect: "punch-in" };
        const { id: added } = await call("effect.add", { ...zoom, atSec: 20, values: { strength: 1.3 } });
        await call("proposal.set", { clipId: clip.id, ids: [added], state: "proposed" });
        const tried = await call("effect.when.try", { ...zoom, values: { "loud-over": 1 } });
        expect(tried.moments.some((moment) => moment.came)).toBe(false);
        await call("effect.when", { ...zoom, values: { "loud-over": 0.9 } });
        expect((await call("clip.explain", zoom)).effects).toHaveLength(1);
        // The page of a clip never waits for the reasons: it asks for them alone.
        expect((await call("clip.get", { clipId: clip.id })).effects).toBeNull();
        const all = (await call("clip.explain", { clipId: clip.id })).effects;
        const on = (await call("clip.explain", { clipId: clip.id, switchedOn: true })).effects;
        expect(on.length).toBeGreaterThan(0);
        expect(on.length).toBeLessThan(all.length);
        const saved = await call("effect.defaults", { effect: "punch-in", scope: "all", values: { strength: 1.1 } });
        expect(saved.all).toEqual({ strength: 1.1 });
        expect((await call("look.defaults", { scope: "all", look: { zooms: "none" } })).look.zooms).toBe("none");

        const gallery = await call("captions.styles", { clipId: clip.id });
        expect(gallery.styles.length).toBeGreaterThanOrEqual(24);
        expect(gallery.chosen).toBeNull();
        expect(gallery.follows.find((follow) => follow.id === "speaker")?.blocked).toContain("two people");
        const captions = { clipId: clip.id, styleId: "comic", follow: "face", changes: { color: "#30D158" } } as const;
        const styled = await call("captions.set", { ...captions, remember: "creator" });
        expect(styled.proposals.find((item) => item.effect === "acting-captions")).toMatchObject({
            state: "accepted",
            values: { style: "comic", follow: "face", color: "#30D158" },
        });
        expect((await call("captions.styles", { clipId: clip.id })).chosen).toEqual({
            styleId: "comic",
            follow: "face",
            changes: { color: "#30D158" },
            from: "clip",
            look: expect.objectContaining({
                fill: expect.objectContaining({ color: "#30D158" }),
                from: { style: "comic", revision: 1 },
            }),
        });
        // Another style begins without the colour, also because the creator's own choice holds one.
        const plain = await call("captions.set", { clipId: clip.id, styleId: "film" });
        const film = gallery.styles.find((style) => style.id === "film")?.values.color;
        expect(plain.proposals.find((item) => item.effect === "acting-captions")?.values?.color).toBe(film);
        // A whole look takes the place of the single controls, and it is what the clip answers with.
        const whole = {
            ...(await call("captions.styles", { clipId: clip.id })).chosen?.look,
            fill: { color: "#123456" },
        };
        const dressed = await call("captions.set", { clipId: clip.id, look: whole });
        expect(dressed.proposals.find((item) => item.effect === "acting-captions")?.values).not.toHaveProperty("look");
        expect((await call("captions.styles", { clipId: clip.id })).chosen).toMatchObject({
            styleId: "film",
            look: { fill: { color: "#123456" }, from: { style: "film" } },
        });
        await call("captions.set", { clipId: clip.id, styleId: "comic" });
        expect((await call("captions.styles", { clipId: clip.id })).chosen?.look?.fill.color).not.toBe("#123456");
        const moving = await call("captions.preview", { clipId: clip.id, styleId: "candy" });
        expect(moving).toMatchObject({ movie: null, job: { kind: "captions.preview", target: { url: "candy" } } });
        release();
        expect((await settled(moving.job?.id ?? "")).state).toBe("done");
        rendering = new Promise<void>((done) => {
            release = done;
        });
        expect((await call("captions.preview", { clipId: clip.id, styleId: "candy" })).movie).toContain("candy.mp4");
        const { style: mine } = await call("captions.save", { title: "Moje žlutá", styleId: "comic", changes: {} });
        expect(mine).toMatchObject({ id: "my-moje-zluta", group: "own", own: true });
        await call("captions.set", { clipId: clip.id, styleId: mine.id });
        expect(await call("captions.forget", { styleId: mine.id })).toEqual({ removed: true });
        await expect(call("captions.set", { clipId: clip.id, styleId: "nothing" })).rejects.toThrow("no caption style");

        const styleFile = join(folder, "alice-green.json");
        const look = { type: { font: "poppins", weight: 700 } };
        const { style: own } = await call("styles.save", { kind: "text", title: "Alice green", look });
        expect(own).toMatchObject({ id: "my-alice-green", revision: 1, owner: "own" });
        expect((await call("styles.list", { kind: "transition" })).styles.length).toBeGreaterThan(5);
        expect((await call("styles.get", { id: own.id })).style.title).toBe("Alice green");
        expect((await call("styles.copy", { id: "crossfade", title: "Slow fade" })).style.basedOn?.id).toBe(
            "crossfade"
        );
        await call("styles.export", { id: own.id, path: styleFile });
        expect((await call("styles.import", { path: styleFile })).style.id).toBe("my-alice-green-2");
        expect(await call("styles.forget", { id: own.id })).toEqual({ removed: true });
        expect((await call("styles.restore", { id: own.id, revision: 1 })).style.revision).toBe(2);
        expect(Object.keys((await call("styles.pictures", { ids: [own.id] })).pictures)).toEqual([own.id]);
        expect((await call("styles.preview", { id: own.id, text: "Alice" })).picture).toContain("pictures");
        expect((await call("clip.get", { clipId: clip.id })).trim).toMatchObject({
            fromSec: 0,
            toSec: 30,
            beforeSec: 60,
        });
        const trimmed = await call("clip.trim", { clipId: clip.id, fromSec: 2, toSec: 28 });
        expect(trimmed.trim).toMatchObject({ fromSec: 2, toSec: 28 });
        expect(trimmed).toMatchObject({ undo: "The start of the clip", shiftedSec: 0, loaded: false });
        expect((await call("clip.undo", { clipId: clip.id })).trim).toMatchObject({ fromSec: 0, toSec: 30 });
        const { items } = await call("item.list", { clipId: clip.id });
        const piece = items.find((item) => item.kind === "piece")?.id ?? "";
        const sped = await call("item.set", { clipId: clip.id, id: piece, values: { factor: 2 } });
        expect(sped.items.find((item) => item.id === piece)?.kind).toBe("piece");
        expect(sped.undo).toBe("Change of Piece 1");
        await call("clip.undo", { clipId: clip.id });
        await expect(call("item.order", { clipId: clip.id, id: piece, to: "top" })).rejects.toThrow("only layers");
        await expect(call("proposal.apart", { clipId: clip.id, id: "nothing" })).rejects.toThrow(
            "does not fit the clip"
        );
        await call("piece.split", { clipId: clip.id, atSec: 10 });
        const pieces = (await call("item.list", { clipId: clip.id })).items.filter((item) => item.kind === "piece");
        await call("item.remove", { clipId: clip.id, id: pieces[1]?.id ?? "" });
        await call("clip.undo", { clipId: clip.id });
        {
            const added = await call("item.add", {
                clipId: clip.id,
                kind: "text",
                atSec: 4,
                toSec: 8,
                values: { text: "Alice\nthe guest", look: "bar-plate", x: 0.4, y: 0.8 },
            });
            expect(added).toMatchObject({ undo: "Add Text" });
            const placed = await call("item.get", { clipId: clip.id, id: added.made ?? "" });
            expect(placed.item).toMatchObject({ kind: "text", fromSec: 4, toSec: 8, by: { who: "you" } });
            expect(placed.values).toMatchObject({ look: "bar-plate", x: 0.4 });
            expect(placed.look).toMatchObject({ rows: expect.anything() });
            const second = await call("item.add", {
                clipId: clip.id,
                kind: "text",
                atSec: 9,
                values: { text: "Hello" },
            });
            expect(second.items.find((item) => item.id === second.made)?.toSec).toBe(12);
            // A note and a text are two kinds for a person, so "same-kind" of a note does not reach a text.
            await expect(
                call("item.copyLook", { clipId: clip.id, from: added.made ?? "", to: "same-kind" })
            ).rejects.toThrow("no other element of this kind");
            await call("item.copyLook", { clipId: clip.id, from: added.made ?? "", to: [second.made ?? ""] });
            const takers = await call("item.takers", { clipId: clip.id, from: added.made ?? "" });
            expect(takers.clips.every((other) => other.clipId !== clip.id)).toBe(true);
            const dressed = await call("item.get", { clipId: clip.id, id: second.made ?? "" });
            expect(dressed.values).toMatchObject({ look: "bar-plate", text: "Hello" });
            const closer = await call("item.add", {
                clipId: clip.id,
                kind: "zoom",
                atSec: 5,
                values: { focus: { x: 0.8, y: 0.7 } },
            });
            const twice = await call("item.duplicate", { clipId: clip.id, id: closer.made ?? "" });
            expect(twice.items.filter((item) => item.kind === "zoom")).toHaveLength(2);
            await expect(
                call("item.add", { clipId: clip.id, kind: "layer", atSec: 5, values: { colour: "red" } })
            ).rejects.toThrow("cannot add this");

            for (const _step of [twice, closer, dressed, second, added]) {
                await call("clip.undo", { clipId: clip.id });
            }
        }

        const without = await call("piece.cut", { clipId: clip.id, fromSec: 10, toSec: 16 });
        expect(without.undo).toBe("0:10 to 0:16 out");
        expect(without.trim?.pieces).toMatchObject([
            { fromSec: 0, toSec: 10 },
            { fromSec: 16, toSec: 30 },
        ]);
        expect((await call("piece.join", { clipId: clip.id, atSec: 10 })).trim?.pieces).toHaveLength(1);
        expect((await call("clip.undo", { clipId: clip.id })).trim?.pieces).toHaveLength(2);
        const back = { clipId: clip.id, piece: without.trim?.pieces[1].id ?? "", fromSec: 14 };
        const edged = await call("piece.edge", back);
        expect(edged.trim?.pieces[1].fromSec).toBe(14);
        expect(edged.trim?.ownCuts).toEqual([{ fromSec: 10, toSec: 14, say: "4 s are cut out at 0:10" }]);
        const played = await call("piece.back", { clipId: clip.id, fromSec: 10, toSec: 14 });
        expect(played.trim).toMatchObject({ fromSec: 0, toSec: 30, ownCuts: [] });
        await call("clip.undo", { clipId: clip.id });

        for (let step = 0; step < 3; step++) {
            await call("clip.undo", { clipId: clip.id });
        }

        await expect(call("clip.trim", { clipId: clip.id, fromSec: -90, toSec: 30 })).rejects.toThrow(
            "at most a minute"
        );
        const ahead = await call("clip.ahead", { clipId: clip.id });
        expect((await settled(ahead.jobId ?? "")).state).toBe("failed");

        expect((await call("clip.check", { clipId: clip.id, channelId: "mixed" })).verdict).toBe("no-rules");

        const titles = await call("clip.titles", { clipId: clip.id });
        expect((await settled(titles.job.id)).state).toBe("done");
        expect((await call("clip.get", { clipId: clip.id })).titles?.title?.text).toBe("That was close");

        await expect(call("clip.pair", { clipId: clip.id, others: [clip.id], as: "earlier-try" })).rejects.toThrow(
            "different"
        );

        const noted = await call("clip.notes", { clipId: clip.id, kind: "claims" });
        expect((await settled(noted.job.id)).state).toBe("done");
        const claim = { atSec: 1, claim: "That was close", verdict: "true", source: "https://example.com/proof" };
        const checked = await call("clip.notes.check", { clipId: clip.id, ...claim });
        await call("clip.notes.check", { clipId: clip.id, ...claim, verdict: "false" });
        expect(checked.notes.checks).toHaveLength(1);
        expect((await call("clip.get", { clipId: clip.id })).notes.checks[0].verdict).toBe("false");

        const typed = await call("clip.post.set", { clipId: clip.id, title: " Nobody saw it coming " });
        expect(typed.post).toMatchObject({ title: "Nobody saw it coming", hook: null });
        await call("clip.post.set", { clipId: clip.id, hook: "That was close" });
        await call("clip.post.set", { clipId: clip.id, text: "My own text" });
        // A change of one key leaves the others as they are.
        expect((await call("clip.get", { clipId: clip.id })).post).toMatchObject({
            title: "Nobody saw it coming",
            hook: "That was close",
            text: "My own text",
        });

        expect((await call("clip.get", { clipId: clip.id })).webcam?.box).toEqual(WEBCAM);
        expect((await call("streamer.webcam.get", { streamer: "streamer-a" })).seen).toMatchObject({
            clipId: clip.id,
            box: WEBCAM,
        });
        const corrected = { ...WEBCAM, y: 0.02 };
        const confirmed = await call("streamer.webcam.set", {
            streamer: "streamer-a",
            box: corrected,
            clipId: clip.id,
        });
        expect(confirmed).toEqual({ streamer: "streamer-a", box: corrected, rescan: false });
        expect((await call("streamer.webcam.get", { streamer: "streamer-a" })).box).toEqual(corrected);
        const known = await call("clip.get", { clipId: clip.id });
        expect(known.webcam).toBeNull();
        expect(known.facts.webcam).toEqual(corrected);

        const exported = await call("clip.export", { clipId: clip.id });
        const scan = await call("clip.scan", { clipId: clip.id });
        expect(scan.job.state).toBe("queued");
        expect((await call("job.cancel", { jobId: scan.job.id })).job.state).toBe("cancelled");
        const point = await call("clip.point", { clipId: clip.id, x: 0.42, y: 0.61, atSec: 12.5 });
        expect((await call("job.cancel", { jobId: point.job.id })).job.state).toBe("cancelled");
        release();
        const rendered = await settled(exported.job.id);
        expect(rendered.state).toBe("done");
        expect(existsSync(rendered.result?.path ?? "")).toBe(true);
        // The movie of this test is no movie: the step for the loudness fails, and the export is there all the same.
        expect(rendered.result?.loudness).toMatchObject({
            to: null,
            note: expect.stringContaining("as it was rendered"),
        });
        expect(await call("export.settings.get", {})).toEqual({ loudness: "apps" });
        expect(await call("export.settings.set", { loudness: "as-is" })).toEqual({ loudness: "as-is" });
        expect(await call("export.settings.set", { loudness: "apps" })).toEqual({ loudness: "apps" });

        // Nobody scanned this one. A click on a layout starts the scan, and the layout goes in after it.
        const fresh = { ...clip, id: "twitch-1000001-2", movie: join(folder, "fresh.mp4") };
        writeFileSync(fresh.movie, "");
        writeProject(
            projectPathFor(fresh.movie),
            wholeProject({ video: fresh.movie, durationUs: 30_000_000, ...SOURCE })
        );
        saveClip(fresh);
        const unseen = call("proposal.still", { clipId: fresh.id, atSec: 3 });
        await expect(unseen).rejects.toThrow(/^This movie was not scanned yet\.$/);
        const postponed = await call("clip.look", { clipId: fresh.id, look: { layout: "whole" } });
        expect(postponed.job).toMatchObject({ kind: "clip.scan", label: "Looks for his face first, about a minute" });
        expect(postponed.facts.scanned).toBe(false);
        expect((await settled(postponed.job?.id ?? "")).state).toBe("done");
        const seen = await call("clip.get", { clipId: fresh.id });
        expect(seen.look.layout.value).toBe("whole");
        expect(seen.facts.faceSec).not.toBeNull();

        // The frame tool gives the clip another shape: its layout is laid out again for it, so nothing is cut through.
        const reach = () =>
            (readProject(projectPathFor(fresh.movie)).layers?.media ?? [])
                .filter((layer) => layer.source === "movie")
                .map(({ y, width, crop = { width: 1, height: 1 } }) => {
                    const { source, frame } = readProject(projectPathFor(fresh.movie));
                    const canvas = formatOfAspect(frame?.aspect)?.full ?? { width: 9, height: 16 };
                    const tall = (width * canvas.width * crop.height * source.height) / (crop.width * source.width);
                    const half = tall / canvas.height / 2;
                    return { top: y - half, bottom: y + half };
                });
        await call("clip.look", { clipId: fresh.id, look: { layout: "steady" } });
        expect(reach().length).toBeGreaterThan(0);
        await applyEdit(fresh.movie, [{ op: "frame", aspect: "1:1" }]);
        await call("clip.settle", { clipId: fresh.id });
        expect(reach().length).toBeGreaterThan(0);
        expect(Math.min(...reach().map(({ top }) => top))).toBeGreaterThan(-0.01);
        expect(Math.max(...reach().map(({ bottom }) => bottom))).toBeLessThan(1.01);
        // The shape and its layout are one wish: one undo takes both back, and one redo makes both again.
        const aspectNow = () => readProject(projectPathFor(fresh.movie)).frame?.aspect ?? "9:16";
        const squareLayers = readProject(projectPathFor(fresh.movie)).layers;
        const unshaped = await call("clip.undo", { clipId: fresh.id });
        expect(aspectNow()).not.toBe("1:1");
        expect(unshaped.redo).not.toContain("Laid out");
        const shaped = await call("clip.redo", { clipId: fresh.id });
        expect(aspectNow()).toBe("1:1");
        expect(shaped.undo).not.toContain("Laid out");
        expect(readProject(projectPathFor(fresh.movie)).layers).toEqual(squareLayers);
        await applyEdit(fresh.movie, [{ op: "frame", aspect: "9:16" }]);
        await call("clip.settle", { clipId: fresh.id });
        expect(reach().length).toBeGreaterThan(0);
        expect(Math.max(...reach().map(({ bottom }) => bottom))).toBeLessThan(1.01);

        // The same clip in a wide video: every tool names the shape, and the clip itself stays as it is.
        const wide = { clipId: fresh.id, format: "16x9" };
        const uprightClip = await call("clip.get", { clipId: fresh.id });
        const settledWide = await call("clip.settle", wide);
        expect(settledWide.shape).toMatchObject({ format: "16x9", byHand: [] });
        expect(settledWide.undo).toBeNull();
        expect((await call("clip.hook.set", { ...wide, text: "Only in the video" })).hook?.text).toBe(
            "Only in the video"
        );
        const written = await call("item.add", { ...wide, kind: "text", atSec: 2, values: { text: "By hand" } });
        expect(written.items.some(({ id, title }) => id === written.made && title.includes("By hand"))).toBe(true);
        // A key and a copied look are steps of the shape that is on the screen.
        const wideText = written.made ?? "";
        const keyedWide = await call("item.set", { ...wide, id: wideText, values: { key: { at: 3, size: 0.08 } } });
        expect(keyedWide.items.find(({ id }) => id === wideText)?.keys).toMatchObject([{ at: 3, size: 0.08 }]);
        const lookedWide = await call("item.copyLook", { ...wide, from: wideText, to: "same-kind" });
        expect(lookedWide.undo).toBe("Look of By hand for one more");
        await call("clip.undo", wide);
        await call("clip.undo", wide);
        expect((await call("item.list", wide)).items.every(({ keys }) => !keys)).toBe(true);
        expect((await call("proposal.still", { ...wide, atSec: 3 })).path).toContain("16x9-still");
        expect(await call("clip.get", { clipId: fresh.id })).toEqual(uprightClip);
        // A cut is one thing in every shape, and one Undo goes over all of it.
        const cutWide = await call("piece.cut", { ...wide, fromSec: 10, toSec: 14 });
        expect(cutWide.trim?.ownCuts).toHaveLength(1);
        expect((await call("clip.get", { clipId: fresh.id })).trim?.ownCuts).toHaveLength(1);
        expect((await call("clip.undo", wide)).trim?.ownCuts).toEqual([]);
        expect((await call("clip.get", { clipId: fresh.id })).trim?.ownCuts).toEqual([]);
        await call("clip.undo", wide);
        expect((await call("item.list", wide)).items.some(({ title }) => title.includes("By hand"))).toBe(false);
        expect((await call("clip.undo", wide)).hook).toBeNull();
        expect((await call("clip.redo", wide)).hook?.text).toBe("Only in the video");
        await expect(call("item.set", { ...wide, id: "nobody", values: {} })).rejects.toThrow("No element nobody");

        // Nobody is in this one and nobody arranged it. Its layouts still have a picture.
        const bare = { ...clip, id: "twitch-1000001-3", movie: join(folder, "bare.mp4") };
        writeFileSync(bare.movie, "");
        const upright = { ...SOURCE, width: 1080, height: 1920 };
        writeProject(
            projectPathFor(bare.movie),
            wholeProject({ video: bare.movie, durationUs: 30_000_000, ...upright })
        );
        saveClip(bare);
        saveFacts({ ...factsWith([]), movie: bare.movie });
        const bareLayouts = (await call("layout.list", { clipId: bare.id })).layouts.filter((item) => !item.blocked);
        expect(bareLayouts.length).toBeGreaterThan(0);
        expect(bareLayouts.filter((item) => item.parts.length === 0)).toEqual([]);
        expect(seen.undo).not.toBeNull();

        const { run } = await call("prepare.start", { source: "streamer-a", count: 2 });
        expect(run.state).toBe("running");
        const ended = async () => {
            for (;;) {
                const known = (await call("prepare.status", {})).runs.filter((item) => item.id.startsWith("job-"));

                if (known.length > 0 && known.every((item) => item.state !== "running")) {
                    return known[0];
                }

                await Bun.sleep(20);
            }
        };
        expect(await ended()).toMatchObject({ state: "finished", ready: 1, clips: 1, words: { clips: 1 } });
        expect(new Set(moved.map((item) => item.step))).toContain("scan");
        const { drafts } = await call("overview", {});
        expect(drafts).toMatchObject([{ clipId: "twitch-1000001-300", state: "draft", ready: true, touched: false }]);
        expect((await call("prepare.words", { sourceId: "twitch-1000001" })).status).toBe("confirm");
        expect((await call("prepare.words", { sourceId: "twitch-1000001", confirmed: true })).status).toBe("started");
        expect(await ended()).toMatchObject({ words: null, ready: 1, message: expect.stringContaining("no account") });
        const picked = await call("draft.set", { clipId: "twitch-1000001-300", state: "picked" });
        expect(picked.draft.state).toBe("picked");
        const more = await call("prepare.start", { source: "streamer-a", count: 3 });
        await call("prepare.stop", { runId: more.run.id });
        await expect(call("prepare.stop", { runId: run.id })).rejects.toThrow("No preparation");

        expect(await call("queue.pause", { paused: true })).toMatchObject({
            paused: true,
            say: "You stopped all work.",
        });
        const held = await call("clip.propose", { clipId: clip.id });
        await call("job.first", { jobId: held.job.id });
        const waits = async () => (await call("work.list", {})).rows.find((row) => row.job.id === held.job.id)?.waits;

        while ((await waits())?.code !== "paused") {
            await Bun.sleep(10);
        }

        await call("job.cancel", { jobId: held.job.id });
        expect((await call("queue.pause", { paused: false })).paused).toBe(false);
        const { job: another } = await call("job.again", { jobId: held.job.id });
        expect((await settled(another.id)).state).toBe("done");
        expect((await call("work.get", {})).paused).toBe(false);
        const usual = await call("night.get", {});
        const polite =
            "It waits for power when the battery is at 50 % or less, and while this Mac is hot or busy with other work.";
        expect(usual.say).toBe(
            `Works from 1:00 to 8:00, or when you are away for 10 minutes, and keeps 15 GB free. ${polite}`
        );
        const longer = { hours: { from: "23:00", to: "08:00" }, awayMin: 1, keepFreeGb: 20 };
        expect(await call("night.set", longer)).toEqual({
            ...usual,
            ...longer,
            say: `Works from 23:00 to 8:00, or when you are away for 1 minute, and keeps 20 GB free. ${polite}`,
        });
        expect((await call("night.set", { hours: null, batteryAbove: null, mostLoad: null })).say).toBe(
            "Works at any time, and keeps 20 GB free."
        );
        await expect(call("night.set", { hours: { from: "8:00", to: "8" } })).rejects.toThrow("23:00");
        await expect(call("night.set", { hours: { from: "08:00", to: "08:00" } })).rejects.toThrow("another time");
        await expect(call("night.set", { paused: false })).rejects.toThrow("different versions");

        const site = { channelId: "mixed", platform: "tiktok" };
        const values = { clientKey: "fake-key", clientSecret: "fake-client-secret" };
        const signIn = { publisher: "tiktok", method: "browser", values, ...site };
        const login = await call("publisher.connect", signIn);
        expect((await settled(login.job.id)).state).toBe("done");
        const [tiktok] = (await call("publisher.list", {})).publishers;
        expect(tiktok?.connections).toMatchObject([{ channelId: "mixed", handle: "mixed.one" }]);
        const wanted = { clipId: clip.id, caption: "That was close", ...site };
        const { preview: shown } = await call("post.preview", wanted);
        expect(shown).toMatchObject({ ready: true, publisher: "tiktok", movie: rendered.result?.path });
        await expect(call("post.start", { ...wanted, fingerprint: shown.fingerprint })).rejects.toThrow(
            "different versions"
        );
        const sent = await call("post.start", { ...wanted, fingerprint: shown.fingerprint, confirmed: true });
        expect((await settled(sent.job.id)).state).toBe("done");
        expect((await call("post.status", { clipId: clip.id })).posts[0]?.state).toBe("needs-person");
        const url = "https://www.tiktok.com/@mixed.one/video/1";
        const { post } = await call("post.finish", { clipId: clip.id, platform: "tiktok", url });
        expect(post).toMatchObject({ state: "published", url });
        const byHand = { ...wanted, platform: "facebook" };
        const { preview: page } = await call("post.preview", byHand);
        const opened = await call("post.start", { ...byHand, fingerprint: page.fingerprint, confirmed: true });
        expect((await settled(opened.job.id)).state).toBe("done");
        expect((await call("post.forget", { clipId: clip.id, platform: "facebook" })).post.state).toBe("failed");
        const later = { ...byHand, at: new Date(Date.now() + 3_600_000).toISOString() };
        const { preview: waiting } = await call("post.preview", later);
        const planned = await call("post.start", { ...later, fingerprint: waiting.fingerprint, confirmed: true });
        expect((await settled(planned.job.id)).state).toBe("done");
        const place = { clipId: clip.id, platform: "facebook", confirmed: true };
        await expect(call("post.move", { ...place, at: later.at })).rejects.toThrow("new approval");
        expect((await call("post.cancel", place)).post).toMatchObject({ state: "failed", plan: null });

        const page1 = await call("post.plan", {});
        expect(page1.days.flatMap((day) => day.cards).length).toBeGreaterThan(0);
        // Nothing waits, so the job of the clock ends without a send.
        const dueJob = await call("post.due", { clipId: place.clipId, platform: place.platform });
        expect((await settled(dueJob.job.id)).state).toBe("done");
        expect((await call("queue.alarm", {})).daemon).toBe(true);
        expect((await call("publisher.disconnect", site)).removed).toBe(true);
        const ownPage = { platform: "tiktok" as const, url: "https://www.tiktok.com/@alice-clips" };
        const made = await call("channel.add", { name: "Alice Clips", accounts: [ownPage] });
        const seenBy = { channelId: made.channel.id, platform: made.channel.accounts[0].platform };
        const strict = await call("audience.account", { ...seenBy, level: "every-app" });
        expect(strict.channel.accounts[0].audience).toBe("every-app");
        await call("audience.account", { ...seenBy, level: null });
        expect(made.channel).toMatchObject({ id: "alice-clips", scope: { kind: "mixed" }, accounts: [ownPage] });
        expect((await call("channel.add", { name: "Alice Clips", accounts: [ownPage] })).channel.id).toBe(
            "alice-clips-2"
        );
        expect((await call("overview", {})).channels.map(({ id }) => id)).toContain("alice-clips");
        await call("publication.add", { clipId: clip.id, channelId: "mixed", platform: "tiktok" });
        const { spans } = await call("layout.spans", { clipId: clip.id });
        expect(spans).toMatchObject([{ id: "s0", chosen: false, by: "found" }]);
        const { layouts } = await call("layout.list", { clipId: clip.id });
        expect(layouts.find((item) => item.id === "half")).toMatchObject({ blocked: null, warnings: [] });
        const drawn = { ...WEBCAM, width: 0.25 };
        const half = {
            clipId: clip.id,
            span: "s0",
            layout: "half",
            boxes: { camera: drawn },
            remember: true,
            replace: true,
        };
        const [laid] = (await call("layout.set", half)).spans;
        expect(laid).toMatchObject({ layout: "half", chosen: true, by: "hand", boxes: { camera: drawn } });
        expect((await call("layout.scenes", { streamer: "streamer-a" })).scenes).toMatchObject([{ layout: "half" }]);
        const halves = await call("layout.border", { clipId: clip.id, atSec: 12, there: true });
        expect(halves.spans.map((item) => item.layout)).toEqual(["half", "half"]);
        await expect(call("layout.set", { ...half, layout: "two-cameras" })).rejects.toThrow("second camera");
        await call("layout.scenes", { streamer: "streamer-a", forget: "scene-1" });
        expect((await call("layout.reset", { clipId: clip.id, span: "all" })).spans).toHaveLength(1);
        await expect(call("layout.snap", { clipId: clip.id, span: "s0", box: WEBCAM })).rejects.toThrow();
        await call("effects.list", { streamer: "streamer-a" });
        const effects = await call("effects.set", { effect: "punch-in", on: false });
        const zoomRow = (rows: typeof effects) => rows.effects.find((item) => item.id === "punch-in");
        expect(zoomRow(effects)).toMatchObject({ on: false, comes: "never", mayAlways: true });
        const inEvery = await call("effects.set", { effect: "punch-in", comes: "always" });
        expect(zoomRow(inEvery)).toMatchObject({ on: true, comes: "always" });
        await expect(call("effects.set", { effect: "music-warning", comes: "always" })).rejects.toThrow("every clip");
        const fit = await call("effects.fit", { effect: "punch-in" });
        expect(fit.of).toBeGreaterThan(0);
        expect(fit.fits).toBeLessThanOrEqual(fit.of);

        const studioOverTheSocket = async () => {
            const videoId = (await call("studio.new", { question: "Why does it not fall?", id: "cloud" })).video.id;
            await expect(call("studio.build", { videoId })).rejects.toThrow("There is no sentence yet");
            await call("studio.source", { videoId, url: "https://one.test/cloud" });
            const quote = "That is about 500,000 kilograms";
            const invented = { videoId, source: "s1", says: "x", quote: "It weighs nothing" };
            await expect(call("studio.fact", invented)).rejects.toThrow("word for word");
            await call("studio.fact", { videoId, source: "s1", says: "500 t", quote });
            const sky = join(folder, "sky.png");
            writeFileSync(sky, "picture");
            const archive = { archive: "Archive", page: "https://archive.test/sky", licence: "cc0", title: "Sky" };
            const { video } = await call("studio.find", { videoId, id: "sky", from: sky, ...archive });
            const see = { from: "drawing", drawing: "drops", values: {} };
            const script = { scenes: [{ id: "s1", say: "It holds water.", shots: [{ id: "a", fromWord: 0, see }] }] };
            const change = { videoId, revision: video.revision, change: script };
            const written = await call("studio.set", change);
            await expect(call("studio.set", change)).rejects.toThrow("Read it again");
            expect(written.needs).toMatchObject([{ scene: "s1", part: "voice", state: "to-make", costs: "free" }]);
            const parts = await call("studio.make", { videoId });
            expect([parts.jobs.length, parts.bill]).toEqual([1, null]);
            expect((await settled(parts.jobs[0])).state).toBe("done");
            const again = await call("studio.again", { videoId, scene: "s1", part: "voice" });
            expect((await settled(again.jobId)).state).toBe("done");
            const picked = await call("studio.pick", { videoId, scene: "s1", part: "voice", orderId: "mo_1" });
            expect(picked.needs).toMatchObject([{ state: "have", take: 1 }]);
            const read = await call("studio.get", { videoId });
            const verdict = { videoId, scene: "s1", key: read.check.scenes[0].key, holds: true };
            await expect(call("studio.verdict", verdict)).rejects.toThrow("different versions");
            const late = { ...verdict, key: "of other words", confirmed: true };
            await expect(call("studio.verdict", late)).rejects.toThrow("changed since you read it");
            const accept = { videoId, key: "a movie", confirmed: true };
            await expect(call("studio.accept", accept)).rejects.toThrow("Watch it again");
            const said = await call("studio.verdict", { ...verdict, confirmed: true });
            expect(said.check.scenes).toMatchObject([{ scene: "s1", yes: "person", faults: [] }]);
            // A voice of this Mac may not be published, whoever said yes to the words.
            expect(said.post.faults).toEqual([expect.objectContaining({ status: "missing" })]);
            const yes = { videoId, fingerprint: "another", confirmed: true };
            await expect(call("studio.yes", yes)).rejects.toThrow("bill changed");
            const still = await call("studio.still", { videoId, scene: "s1", width: 90 });
            expect(existsSync(still.path)).toBe(true);
            expect((await call("studio.get", { videoId })).video.scenes).toHaveLength(1);
            const { videos } = await call("studio.list", {});
            expect(videos).toMatchObject([{ id: "cloud", sentences: 1, clipId: null }]);
            const judged = await settled((await call("studio.judge", { videoId })).jobId);
            expect(judged.state).toBe("done");
            // The video has a script of its own, so the writer leaves it and says why.
            const written2 = await settled((await call("studio.write", { videoId })).jobId);
            expect(written2).toMatchObject({ state: "failed", details: expect.stringContaining("--again") });
            await expect(call("studio.write", { videoId: "nobody" })).rejects.toThrow("No video nobody");
        };
        await studioOverTheSocket();

        const compilationOverTheSocket = async () => {
            const id = "both";
            const made = await call("compilation.new", { title: "Both", format: "16x9", clipIds: [clip.id, clip.id] });
            expect(made).toMatchObject({ state: "plan", compilation: { id }, undo: null });
            const [first, second] = made.entries.map((entry) => entry.id);
            await call("compilation.set", { id, change: { op: "move", entry: second, to: 0 } });
            expect((await call("compilation.undo", { id })).entries[0].id).toBe(first);
            expect((await call("compilation.redo", { id })).entries[0].id).toBe(second);
            expect((await call("compilation.reset", { id, items: ["plan-intro"] })).byHand).toEqual([]);
            expect((await call("compilation.get", { id })).toRender.draft.parts).toBe(1);
            expect((await call("audience.video", { id })).level).toBeNull();
            await call("compilation.set", { id, change: { op: "audience", audience: "every-app" } });
            expect((await call("audience.video", { id })).level).toBe("every-app");
            await call("compilation.undo", { id });
            expect((await call("compilation.chapters", { id })).why).toContain("this video has 2 clips");
            const post = await call("compilation.post", { id });
            expect(post.source).toContain("No model is asked");
            // The movie of this clip is invented, so no picture can be taken of it, and the page hears why.
            expect([post.thumbnail.proposals, post.thumbnail.why !== null]).toEqual([[], true]);
            const choice = { entry: first, atSec: 0, text: "Two of them", look: "split" };
            await expect(call("compilation.thumbnail", { id, choice })).rejects.toThrow();
            expect((await call("compilation.face", { id, entry: first })).format).toBe("16x9");
            expect((await call("compilation.clippers", { streamer: "streamer-a" })).shown).toBe(true);
            await expect(call("compilation.still", { id, atSec: 1 })).rejects.toThrow("Build it first");
            // The movie of this clip is invented, so nothing can be drawn of it either.
            await expect(call("compilation.movie", { id, entry: first })).rejects.toThrow();
            await expect(call("compilation.card", { id, card: "intro" })).rejects.toThrow("no intro");

            for (const answer of [
                await call("compilation.build", { id, quality: "draft" }),
                await call("compilation.export", { id }),
            ]) {
                // The fake renderer writes no movie, and the job says so.
                const job = await settled(answer.status === "started" ? answer.jobId : "none");
                expect(job).toMatchObject({ state: "failed", target: { url: id } });
            }

            const { compilations, formats } = await call("compilation.list", {});
            expect([compilations[0].state, formats.length]).toEqual(["failed", 3]);
            expect((await call("compilation.forget", { id })).compilations).toEqual([]);
        };
        await compilationOverTheSocket();

        const { streamers } = await call("streamers.list", {});
        expect(streamers).toMatchObject([{ slug: "streamer-a", watched: false, after: "nothing", verdict: null }]);
        const watched = await call("streamer.watch", { streamer: "streamer-a", after: "prepare", count: 8 });
        expect(watched.streamers[0]).toMatchObject({ watched: true, after: "prepare", count: 8 });
        expect(await call("streamer.learned", { streamer: "nobody-yet" })).toEqual({ learned: [] });
        await expect(call("streamer.forget", { streamer: "nobody-yet", key: "camera" })).rejects.toThrow("already");
        const head = await call("streamer.cutout", { streamer: "streamer-a", never: true });
        expect(head).toMatchObject({ neverCutOut: true, face: null, may: { quote: null } });
        expect((await call("streamer.get", { streamer: "streamer-a" })).recordings).toBe(2);
        await expect(call("streamer.get", { streamer: "nobody" })).rejects.toThrow("Nobody knows");
        const joined = await call("streamer.join", { streamer: "streamer-a-tv", into: "streamer-a" });
        expect(joined.streamers.map(({ slug }) => slug)).not.toContain("streamer-a-tv");
        expect((await call("streamer.get", { streamer: "streamer-a-tv" })).names).toEqual(["streamer-a-tv"]);
        await call("streamer.separate", { streamer: "streamer-a-tv" });
        await call("streamer.apart", { streamer: "streamer-a-tv", from: "streamer-a" });
        const listed = await call("streamer.recordings", { streamer: "streamer-a" });
        expect(listed.recordings.map(({ recordingId }) => recordingId).sort()).toEqual([
            "twitch-1000001",
            "youtube-abcdefghijk",
        ]);
        expect((await call("today.get", {})).unreadable).toEqual([]);
        const counts = await call("moments.get", { streamer: "streamer-a" });
        expect(counts.reasons).toHaveLength(8);
        const chosen = await call("moments.set", { streamer: "streamer-a", reason: "laugh", dots: 3 });
        expect(chosen.reasons[0]).toMatchObject({ reason: "laugh", dots: 3, layer: "streamer" });
        const word = { streamer: "streamer-a", word: "zoinks", who: "chat" };
        expect((await call("moments.word", { ...word, on: true })).words).toMatchObject([
            { word: "zoinks", own: true },
        ]);
        expect(await call("moments.try", word)).toEqual({ peaks: 0, curve: null });

        // Keep exports the clip some minutes later. His own click makes that export his, and no second one starts.
        const exportsNow = async () =>
            (await call("job.list", {})).jobs.filter(({ kind, state }) => kind === "clip.export" && state !== "done");
        const kept = await call("clip.decide", { clipId: clip.id, is: "kept" });
        expect(kept.clip).toMatchObject({ clipId: clip.id, decidedBy: "you", stage: "out", gone: null });
        expect((await exportsNow()).map(({ state }) => state)).toEqual(["queued"]);
        expect((await call("clip.decide", { clipId: clip.id, is: null })).clip.decidedBy).toBeNull();
        expect((await exportsNow()).map(({ state }) => state)).toEqual(["cancelled"]);
        await call("clip.decide", { clipId: clip.id, is: "kept" });
        const [, waiting1] = await exportsNow();
        const his = await call("clip.export", { clipId: clip.id });
        expect(his.job.id).toBe(waiting1?.id ?? "");
        expect((await settled(his.job.id)).state).toBe("done");
        await call("clip.decide", { clipId: clip.id, is: "kept" });
        expect(await exportsNow()).toHaveLength(1);
        const inWords = await call("clip.words", { clipId: clip.id });
        expect((await call("clip.words.loose", { clipId: clip.id })).sounds).toEqual([]);
        const { level, levels } = await call("audience.get", { clipId: clip.id });
        expect([level, levels.map(({ id }) => id)]).toEqual([
            "grown-ups",
            ["raw", "grown-ups", "every-app", "with-children"],
        ]);
        // Nothing was turned over yet, so nothing goes back.
        expect((await call("audience.turn", { clipId: clip.id, hidden: null })).audience?.byHand).toBe(0);
        await expect(call("audience.turn", { clipId: clip.id, hidden: true })).rejects.toThrow("Name the words");
        const mixed = await call("audience.how", { clipId: clip.id, set: "duck", values: { loud: 0.3 } });
        expect(mixed.audience).toMatchObject({ set: null, mix: { sound: "duck", loud: 0.3 } });
        await expect(call("audience.how", { clipId: clip.id, set: "nobody" })).rejects.toThrow("nobody");
        const honk = { sound: "horn", letters: "word", instead: "honk" };
        const { set } = await call("audience.save", { title: "Goose", values: honk });
        const { sets, ways } = await call("audience.sets", { clipId: clip.id });
        expect(sets.at(-1)).toMatchObject({ id: set.id, title: "Goose", own: true });
        expect(ways.sounds.map(({ id }) => id)).toContain("backwards");
        expect(await call("audience.forget", { set: set.id })).toEqual({ removed: true });
        const learned = { clipId: clip.id, text: "zoinks", rude: true, scope: "streamer" } as const;
        expect((await call("audience.learn", learned)).audience?.level).toBe("grown-ups");
        // The movie of this test has no sound to hide a word in; audience.test.ts draws one from a real movie.
        await expect(call("audience.preview", { clipId: clip.id, set: "duck" })).rejects.toThrow(
            /no video|ffmpeg is missing/u
        );
        await call("clip.undo", { clipId: clip.id });
        const lineOne = inWords.lines[0];
        const rewritten = await call("clip.words.set", { clipId: clip.id, n: lineOne.n, text: `${lineOne.text} hele` });
        expect(rewritten.lines[0].text).toBe(`${lineOne.text} hele`);
        const both = { clipId: clip.id, n: lineOne.n, text: "zadne vecko", also: [{ n: 99, text: "x" }] };
        await expect(call("clip.words.set", both)).rejects.toThrow("No line 99");
        expect((await call("clip.words", { clipId: clip.id })).lines[0].text).toBe(`${lineOne.text} hele`);
        const replaced = await call("clip.words.replace", { clipId: clip.id, find: "hele", replace: "tak" });
        expect(replaced.replaced).toBe(1);
        await call("clip.cover", { clipId: clip.id, poster: true });
        expect(readClip(clip.id).cover).toBe("poster");
        const { clips: cards } = await call("clip.list", {});
        expect(cards.find((card) => card.clipId === clip.id)).toMatchObject({ ready: true, step: null, cover: null });

        const { rows, spend } = await call("who.get", {});
        expect(rows.map(({ job }) => job)).toEqual([...WHO_JOBS]);
        expect(spend.limitUsd).toBe(0);
        await expect(call("who.set", { job: "words", choice: null })).rejects.toThrow("Somebody has to do this");
        expect((await call("who.limit", { usd: 2, confirmed: true })).spend.limitUsd).toBe(2);
        expect((await call("disk.get", {})).streamers.map(({ streamer }) => streamer)).toContain("streamer-a");
        await expect(call("clip.add", { url: "https://kick.com/streamer-a" })).rejects.toThrow("This is a channel");
        rmSync(clip.movie);
        const gone = (await call("clip.list", {})).clips.find((card) => card.clipId === clip.id);
        expect(gone).toMatchObject({ ready: false, missing: { state: "movie-gone", path: clip.movie, canLoad: true } });
        const again = await call("clip.movie.load", { clipId: clip.id });
        expect((await settled(again.job.id)).state).toBe("done");
        expect((await call("clip.movie.find", { clipId: clip.id, path: clip.movie })).clip.missing).toBeNull();
        {
            const wall = { site: "kick", channel: "streamer-b" } as const;
            await call("browse.known", {});
            expect((await call("browse.find", { input: "streamer-b" })).found).toHaveLength(2);
            expect((await call("browse.clips", wall)).clips).toEqual([]);
            expect((await call("browse.streams", wall)).streams).toEqual([]);
            expect((await call("browse.locked", { site: "kick", id: "a-vod" })).locked).toBeNull();
            await call("browse.play", { site: "kick", id: "a-clip" }).catch(() => undefined);
            const address = "https://kick.com/streamer-b/clips/clip_01ARZ3NDEKTSV4RRFFQ69G5FAV";
            const chosen = await call("browse.take", {
                want: "clips",
                items: [{ url: address, title: "A wall jump" }],
            });
            expect((await settled(chosen.jobs[0].id)).state).toBe("failed");
            const [last] = (await call("browse.takes", {})).takes;
            expect(last.items).toMatchObject([{ state: "failed" }]);
            await settled((await call("browse.retry", { takeId: last.id, key: "i1" })).job.id);
            expect((await call("browse.watch", wall)).slug).toBe("streamer-b");
        }

        expect([...called].sort()).toEqual(clipsApi.methods.map((method) => method.name).sort());
        expect(events.some((job) => job.id === exported.job.id && job.state === "done")).toBe(true);
    }, 60_000);
});
