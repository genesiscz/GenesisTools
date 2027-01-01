import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import type { ClipProvider } from "@app/video/clips/types";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { projectPathFor, wholeProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import { RpcSocketClient } from "@genesiscz/utils/rpc/socket-client";
import { VaultKeyDeniedError } from "@genesiscz/utils/security/keyring/app-gate";
import { z } from "zod";
import { PLACES_VERSION, saveCandidates } from "../../candidates";
import { saveChannels } from "../../channels";
import { readClip, saveClip } from "../../clip";
import { saveFacts } from "../../facts";
import { saveSignals, signalsFileSchema } from "../../measure/results";
import { transcriptPathFor } from "../../paths";
import { LIVE_PREPARE } from "../../prepare/live";
import type { PrepareRun } from "../../prepare/state";
import { fakePosting } from "../../publishers/test-posting";
import { noTrack } from "../../reader/recording-track";
import { fakeDoor, PAGE_ONE, VOICE_ROW } from "../../studio/test-video";
import { factsWith, HEAD, heads, SOURCE, speech, WEBCAM } from "../../test-facts";
import { clipsApi, type Job, NOTIFICATION_SCHEMAS } from "../protocol";
import { type ClipsService, startClipsService } from "../service";
import { asWindow, quietClock, quietMac } from "../test-service";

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

/** The model of a voice: it is not here until it was loaded, and nothing is fetched. */
function fakeVoiceModel() {
    let isHere = false;
    return {
        present: () => isHere,
        async load({ onBytes }: { onBytes?: (done: number, total: number) => void }) {
            onBytes?.(1, 2);
            isHere = true;
        },
    };
}

export const YOUTUBE = "https://www.youtube.com/watch?v=abcdefghijk";

const TWITCH = "https://www.twitch.tv/videos/1000001";

export const STREAM = "https://example.com/chunked/index-dvr.m3u8";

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

export const fixtures = fixtureSchema.parse(
    SafeJSON.parse(readFileSync(join(import.meta.dir, "protocol.json"), "utf8"), { strict: true })
);

/** The home of this process before a world was opened, and what `closeClipsWorld` has to take down. */
let home: string | undefined;
let folder = "";
let service: ClipsService | undefined;
let client: RpcSocketClient | undefined;
let posting: ReturnType<typeof fakePosting> | undefined;

export async function closeClipsWorld() {
    client?.close();
    service?.stop("test");
    await service?.stopped;
    await posting?.sites.stop();

    if (home === undefined) {
        env.testing.unset("GENESIS_TOOLS_HOME");
    } else {
        env.testing.set("GENESIS_TOOLS_HOME", home);
    }

    if (folder) {
        rmSync(folder, { recursive: true, force: true });
    }

    client = undefined;
    service = undefined;
    posting = undefined;
    folder = "";
}

/** One invented home with a movie, its facts, a clip, channels and a clips service on its socket, with a client on it. */
export async function openClipsWorld() {
    home = env.get("GENESIS_TOOLS_HOME");
    posting = fakePosting();
    folder = mkdtempSync(join(tmpdir(), "clips-svc-"));
    const sandbox = join(folder, "home");
    env.testing.set("GENESIS_TOOLS_HOME", sandbox);
    mkdirSync(sandbox);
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
    const voiceModel = fakeVoiceModel();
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
            readViews: async () => 4200,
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
                download: () => voiceModel,
                search: async ({ words }) => ({ pictures: [], leftOut: words.length, failed: [] }),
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
                askAgain: () => {
                    vault.asked += 1;
                },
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

    return {
        folder,
        movie,
        clip,
        vault,
        runs,
        events,
        moved,
        called,
        call,
        settled,
        release: () => release(),
        /** The next render waits again until `release`. */
        holdRendering: () => {
            rendering = new Promise<void>((done) => {
                release = done;
            });
        },
    };
}
