import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { RpcSocketClient } from "@genesiscz/utils/rpc/socket-client";
import { testChildEnv } from "@genesiscz/utils/test/child-env";
import { readAuto, readPaused, setPaused } from "../auto";
import { clipDir, clipsDir } from "../paths";
import { type JobRequest, JobStore } from "../service/job-store";
import { type ClipsService, startClipsService } from "../service/service";
import { asWindow } from "../service/test-service";
import { stopOneJob } from "../work-desk";
import { type DangerWorld, openWorld } from "./__fixtures__/danger-world";
import { connectAccount } from "./accounts";
import { markChangedPlans } from "./plan-check";
import { planFacts } from "./plan-facts";
import { changePlan, runDuePosts } from "./plan-run";
import { type PostView, planAsks, planRows } from "./post-place";
import { type PostRequest, previewPost } from "./post-preview";
import { listPosts, readPost, savePost } from "./post-record";
import { startPost } from "./posting";
import { CHANNEL_ID, CLIP_ID, type SharedWorld, saveTestClip, type TestPosting } from "./test-posting";

// What must never happen: a post without his click, a post twice, or no post without a word about it.

const signal = new AbortController().signal;
const run = { signal, progress: () => {} };
const HOUR = 3_600_000;
let at: DangerWorld;
let home = "";
let world: SharedWorld;
let posting: TestPosting;
let service: ClipsService | undefined;

beforeEach(async () => {
    at = openWorld();
    ({ home, world, posting } = at);
    const request = { publisher: "x", channelId: CHANNEL_ID, platform: "x" as const, method: "browser" };
    await connectAccount(posting.deps, { ...request, values: { clientId: "fake-id" } }, { signal, say: () => {} });
});

afterEach(async () => {
    service?.stop("test");
    await service?.stopped;
    service = undefined;
    await at.close();
});

const wanted: PostRequest = { clipId: CLIP_ID, channelId: CHANNEL_ID, platform: "x", caption: "That was close #clips" };
const sleepUntil = (ms: number) => at.sleepUntil(ms);
const tweets = () => posting.sites.calls.filter((call) => call === "POST /x/2/tweets").length;
const saved = () => readPost(CLIP_ID, "x");

/** The person looks at the preview and approves it for in one hour. */
async function plan(asked: PostRequest = wanted) {
    const later = { ...asked, at: new Date(posting.deps.host.now() + HOUR).toISOString() };
    const { preview } = await previewPost(posting.deps, later, signal);
    return startPost(posting.deps, { ...later, fingerprint: preview.fingerprint }, run);
}

const clock = () => at.clock();

async function until(isSo: () => boolean): Promise<void> {
    const end = Date.now() + 10_000;

    while (!isSo() && Date.now() < end) {
        await Bun.sleep(20);
    }
}

/** The run of the next minute, with no service to hand the post to. */
const nextMinute = () => runDuePosts(posting.deps, run);

/** Kills the service while the site holds the request, and lets the site answer nobody. */
async function killAt(path: RegExp, mode: "drop" | "lose") {
    const hold = posting.sites.holdAt(path, mode);
    const running = clock().catch((error: unknown) => error);
    await hold.reached;
    const child = at.children.at(-1);
    child?.kill("SIGKILL");
    await child?.exited;
    hold.release();
    await running;
}

describe("the service is killed", () => {
    for (const [when, path, mode] of [
        ["before the upload", /media\/upload\/initialize$/, "drop"],
        ["during the upload", /\/append$/, "drop"],
        ["before the post is made", /\/2\/tweets$/, "drop"],
        ["after the site made the post", /\/2\/tweets$/, "lose"],
    ] as const) {
        test(`${when}: one post, or a row that says to look`, async () => {
            await plan();
            sleepUntil(HOUR + 60_000);
            await killAt(path, mode);
            await nextMinute();
            const record = saved();
            const made = posting.sites.x.posts.length;

            // Never twice. When it is not out, the record says so and a person decides.
            expect(made).toBeLessThanOrEqual(1);

            if (made === 0) {
                expect(record?.state).not.toBe("published");
                expect(record?.message).toBeTruthy();
            } else {
                expect(["published", "unknown"]).toContain(record?.state ?? "");
            }

            await nextMinute();
            expect(posting.sites.x.posts.length).toBe(made);
        }, 30_000);
    }
});

describe("the network and the clock", () => {
    test("the network is away at the time: it waits, says so, and goes out once when it is back", async () => {
        await plan();
        sleepUntil(HOUR + 60_000);
        writeFileSync(world.offlineFile, "");
        await nextMinute();
        expect(tweets()).toBe(0);
        expect(saved()?.message).toContain("cut");
        rmSync(world.offlineFile);
        await nextMinute();
        await nextMinute();
        expect(saved()?.state).toBe("published");
        expect(posting.sites.x.posts.length).toBe(1);
    });

    test("the network goes away during the upload: one post in the end, or none with a reason", async () => {
        await plan();
        sleepUntil(HOUR + 60_000);
        const hold = posting.sites.holdAt(/\/append$/, "drop");
        const running = nextMinute();
        await hold.reached;
        writeFileSync(world.offlineFile, "");
        hold.release();
        await running;
        expect(tweets()).toBe(0);
        expect(saved()?.message).toBeTruthy();
        rmSync(world.offlineFile);
        await nextMinute();
        expect(posting.sites.x.posts.length).toBe(1);
    });

    test("the Mac slept past the time: nothing is sent, and the post says why", async () => {
        await plan();
        sleepUntil(HOUR + 31 * 60_000);
        await clock();
        expect(tweets()).toBe(0);
        expect(saved()).toMatchObject({ state: "late" });
        expect(saved()?.message).toContain("nothing was sent");
    });

    test("the clip changes after the plan: nothing is sent, and the row says why before and after the time", async () => {
        await plan();
        saveTestClip(4 * 1024 * 1024);
        const changed = await markChangedPlans(posting.deps, CLIP_ID, signal);
        expect(changed.map((record) => record.platform)).toEqual(["x"]);
        const rows = () => {
            const records = listPosts();
            const facts = planFacts({ records, jobs: [], now: posting.deps.host.now(), paused: false });
            return planRows(records, facts);
        };
        expect(rows()[0]?.title).toContain("You changed the clip");
        sleepUntil(HOUR + 60_000);
        await nextMinute();
        expect(tweets()).toBe(0);
        expect(saved()?.state).toBe("late");
    });

    test("a row says how a paid post is labelled and when its link was handed in", async () => {
        await plan({ ...wanted, disclosure: "paid" });
        const records = listPosts();
        const facts = planFacts({ records, jobs: [], now: posting.deps.host.now(), paused: false });
        expect(planRows(records, facts)[0]).toMatchObject({ disclosure: "paid", submittedAt: null });
        const handedIn = records.map((record) => ({ ...record, submittedAt: "2026-12-27T10:00:00.000Z" }));
        expect(planRows(handedIn, facts)[0]?.submittedAt).toBe("2026-12-27T10:00:00.000Z");
    });

    test("Stop all holds what this Mac sends, and says that a site still posts what it holds", async () => {
        const request = {
            publisher: "youtube",
            channelId: CHANNEL_ID,
            platform: "youtube" as const,
            method: "browser",
        };
        const values = { clientId: "fake-id", clientSecret: "fake-secret" };
        await connectAccount(posting.deps, { ...request, values }, { signal, say: () => {} });
        await plan();
        await plan({
            ...wanted,
            platform: "youtube",
            title: "The close call",
            settings: { privacy: "public", kids: "no" },
        });
        await setPaused(true);
        sleepUntil(HOUR + 60_000);
        await clock();
        expect(tweets()).toBe(0);
        expect(at.children).toHaveLength(0);
        const records = listPosts();
        const now = posting.deps.host.now() - 2 * HOUR;
        const rows = planRows(records, planFacts({ records, jobs: [], now, paused: true }));
        const asks = planAsks(rows, { daemon: true, armed: true, paused: true }).map((ask) => ask.text);
        expect(asks.join("\n")).toContain("will not go out");
        expect(asks.join("\n")).toContain("YouTube holds the post");
    });

    test("tools daemon is off: the posts that wait are named, with the key that starts it", async () => {
        await plan();
        const records = listPosts();
        const facts = planFacts({ records, jobs: [], now: posting.deps.host.now(), paused: false });
        const [ask] = planAsks(planRows(records, facts), { daemon: false, armed: true, paused: false });
        expect(ask?.text).toContain("tools daemon does not run");
        expect(ask?.answers[0]?.method).toBe("queue.alarm");
    });
});

describe("who can send", () => {
    async function inThisProcess(callerReads = asWindow) {
        // The scan finds nothing and is no work, so that a change behind it would go in at once.
        const deps = { posting: posting.deps, scan: async () => ({ facts: [] }) as never };
        const started = await startClipsService({ dir: join(home, "svc"), idleMs: 0, deps, callerReads });

        if (started.status !== "started") {
            throw new Error("another service runs in the test home");
        }

        service = started.service;
        const connect = () =>
            RpcSocketClient.connect({ socket: started.service.entry.socket, logScope: "clips-test", label: "clips" });
        return { connect, socket: started.service.entry.socket };
    }

    test("a program that is not the window sends nothing, also when no agent is seen behind it", async () => {
        const { connect } = await inThisProcess({ executable: () => "/bin/sh" });
        const client = await connect();
        const { preview } = await previewPost(posting.deps, wanted, signal);
        const click = { ...wanted, fingerprint: preview.fingerprint, confirmed: true };

        await expect(client.call("post.start", click)).rejects.toThrow("needs a click in the Clips window itself");
        expect(saved()).toBeNull();
        client.close();
    });

    test("a planned post hears at once that its streamer has another name with other rules", async () => {
        await plan();
        const profiles = join(home, "profiles");
        mkdirSync(profiles, { recursive: true });
        const rules = { platforms: [], onScreen: [], hashtags: ["#bob"], mentions: [], bioLink: null };
        const program = { name: "Bob clips", rules: { ...rules, submit: null, pay: { kind: "per-view" } } };
        const clippingPolicy = { verdict: "official-program", evidence: [], program };
        writeFileSync(join(profiles, "bob.json"), SafeJSON.stringify({ slug: "bob", name: "Bob", clippingPolicy }));
        writeFileSync(clipsDir("config.json"), SafeJSON.stringify({ profilesDir: profiles }));
        const { connect } = await inThisProcess();
        const client = await connect();
        const title = () => {
            const records = listPosts();
            const facts = planFacts({ records, jobs: [], now: posting.deps.host.now(), paused: false });
            return planRows(records, facts)[0]?.title;
        };

        await client.call("streamer.join", { streamer: "streamer-a", into: "bob" });
        expect(title()).toContain("not the post that you approved");
        expect(saved()?.changedWhy).toContain("another streamer now");

        await client.call("streamer.separate", { streamer: "streamer-a" });
        expect(saved()).toMatchObject({ changedAt: null, changedWhy: null });
        client.close();
    }, 30_000);

    test("an agent is refused at each method that needs a person, and nothing happens", async () => {
        await plan();
        const { socket } = await inThisProcess();
        const place = { clipId: CLIP_ID, platform: "x" };
        const calls = [
            { method: "post.start", params: { ...wanted, fingerprint: saved()?.fingerprint, confirmed: true } },
            {
                method: "post.move",
                params: { ...place, at: new Date(Date.now() + HOUR).toISOString(), confirmed: true },
            },
            { method: "post.cancel", params: { ...place, confirmed: true } },
            { method: "clip.transcribe", params: { clipId: CLIP_ID, confirmed: true } },
            { method: "prepare.words", params: { sourceId: "twitch-1", confirmed: true } },
            { method: "recording.read", params: { vodId: "twitch-1", confirmed: true } },
            { method: "post.forget", params: place },
            { method: "streamer.join", params: { streamer: "streamer-a", into: "bob" } },
            { method: "streamer.separate", params: { streamer: "streamer-a" } },
            { method: "streamer.apart", params: { streamer: "streamer-a", from: "bob" } },
            { method: "queue.pause", params: { paused: false } },
            { method: "queue.alarm", params: {} },
            { method: "night.set", params: { hours: null } },
            {
                method: "publisher.connect",
                params: { publisher: "x", channelId: CHANNEL_ID, method: "browser", values: {} },
            },
            { method: "publisher.disconnect", params: { channelId: CHANNEL_ID, platform: "x" } },
            { method: "studio.build", params: { videoId: "cloud", confirmed: true } },
            { method: "studio.yes", params: { videoId: "cloud", fingerprint: "seen", confirmed: true } },
            { method: "studio.loadVoice", params: { provider: "supertonic", model: "supertonic-3", confirmed: true } },
            {
                method: "studio.learnVoice",
                params: {
                    recording: "/invented/recording.wav",
                    name: "Alice",
                    language: "cs",
                    way: "fingerprint",
                    consent: "own-voice",
                    loadsBytes: 0,
                    confirmed: true,
                },
            },
            { method: "studio.forgetVoice", params: { id: "alice-0a1b2c", confirmed: true } },
            { method: "studio.removeLearningFiles", params: { confirmed: true } },
            { method: "studio.verdict", params: { videoId: "cloud", scene: "s1", holds: true, confirmed: true } },
            { method: "who.set", params: { job: "pictures", choice: "acc_a/xai/a", confirmed: true } },
            { method: "who.limit", params: { usd: 100, confirmed: true } },
            { method: "who.voiceService", params: { provider: "elevenlabs", on: true } },
            { method: "clip.movie.find", params: { clipId: CLIP_ID, path: "/invented/other.mp4" } },
        ];
        const script = join(import.meta.dir, "__fixtures__", "agent-client.ts");
        const child = Bun.spawn([process.execPath, "run", script, socket, SafeJSON.stringify(calls)], {
            stdout: "pipe",
            env: testChildEnv({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "invented-session" }),
        });
        const answers: Record<string, string> = SafeJSON.parse(await new Response(child.stdout).text(), {
            strict: true,
        });
        expect(Object.keys(answers)).toHaveLength(calls.length);

        for (const [method, answer] of Object.entries(answers)) {
            expect({ method, answer }).toMatchObject({
                answer: expect.stringContaining("needs the click of a person"),
            });
        }

        expect(tweets()).toBe(0);
        expect(saved()?.state).toBe("planned");
    }, 30_000);

    for (const [when, path, words] of [
        ["while it is prepared", /media\/upload\/initialize$/, "Cancelled before it was sent."],
        ["in the middle of the upload", /\/append$/, "Cancelled. The upload had begun, and it ends here."],
    ] as const) {
        test(`Cancel ${when}: it says so, and nothing goes out`, async () => {
            await plan();
            const { connect } = await inThisProcess();
            const client = await connect();
            sleepUntil(HOUR + 60_000);
            const hold = posting.sites.holdAt(path, "lose");
            const { job } = await client.call<{ job: { id: string } }>("post.due", { clipId: CLIP_ID, platform: "x" });
            await hold.reached;
            const cancel = { clipId: CLIP_ID, platform: "x", confirmed: true };
            const { post } = await client.call<{ post: PostView }>("post.cancel", cancel);
            expect(post).toMatchObject({ title: "You cancelled it.", message: expect.stringContaining(words) });
            hold.release();
            await until(() => service?.jobs.busy() === false);
            expect(service?.jobs.list().find(({ id }) => id === job.id)?.state).toBe("cancelled");
            await nextMinute();
            expect(tweets()).toBe(0);
            expect(saved()).toMatchObject({ state: "failed", plan: null, message: expect.stringContaining(words) });
            client.close();
        }, 30_000);
    }

    for (const method of ["job.cancel", "post.cancel"]) {
        test(`${method} in the first moment of a click, before the post has a record: nothing goes out`, async () => {
            const { connect } = await inThisProcess();
            const client = await connect();
            const { preview } = await previewPost(posting.deps, wanted, signal);
            const hold = posting.sites.holdAt(/\/users\/me$/, "lose");
            // X remembers the account for a while, so the click has to come later than the look.
            sleepUntil(HOUR);
            const click = { ...wanted, fingerprint: preview.fingerprint, confirmed: true };
            const { job } = await client.call<{ job: { id: string } }>("post.start", click);
            await hold.reached;
            expect(saved()).toBeNull();
            const params =
                method === "job.cancel" ? { jobId: job.id } : { clipId: CLIP_ID, platform: "x", confirmed: true };
            const answer = await client.call(method, params).then(() => "stopped", String);
            expect(answer).toMatch(/^stopped$|It was stopped before anything was sent/);
            hold.release();
            await until(() => service?.jobs.busy() === false);
            expect(posting.sites.x).toMatchObject({ uploads: 0, posts: [] });
            client.close();
        }, 30_000);
    }

    test("Cancel and Stop after the last request: both say that it is too late, and the post is out once", async () => {
        await plan();
        const { connect } = await inThisProcess();
        const client = await connect();
        sleepUntil(HOUR + 60_000);
        const hold = posting.sites.holdAt(/\/2\/tweets$/, "lose");
        const { job } = await client.call<{ job: { id: string } }>("post.due", { clipId: CLIP_ID, platform: "x" });
        await hold.reached;
        const cancel = client.call("post.cancel", { clipId: CLIP_ID, platform: "x", confirmed: true });
        await expect(cancel).rejects.toThrow("It is too late to cancel: the last part went to X, so it may be out.");
        await expect(client.call("job.cancel", { jobId: job.id })).rejects.toThrow("It is too late to stop it");
        // The queue itself holds to it too, whoever asks it.
        expect(service?.jobs.cancel(job.id)).toMatchObject({
            state: "running",
            message: expect.stringContaining("may have the post already"),
        });
        hold.release();
        await until(() => saved()?.state === "published");
        expect(posting.sites.x.posts.length).toBe(1);
        client.close();
    }, 30_000);

    test("Stop from a terminal with no service: a post that may be out is not called cancelled", async () => {
        await plan();
        const record = saved();

        if (!record) {
            throw new Error("nothing is planned");
        }

        savePost({ ...record, state: "uploading", reach: "maybe" });
        const store = new JobStore(clipsDir("jobs"));
        const { job } = store.add({
            kind: "post.due",
            label: "due",
            target: { clipId: CLIP_ID, url: "x" },
            key: "due",
            params: { clipId: CLIP_ID, platform: "x" },
            by: { kind: "person", name: null, session: null },
        });

        await expect(stopOneJob(job.id)).rejects.toThrow("the site may have the post already");
        expect(store.read(job.id)?.job.state).toBe("queued");
    }, 30_000);

    describe("a file is no click", () => {
        const by = { kind: "agent", name: "invented", session: null } as const;
        const target = { clipId: CLIP_ID, url: "x" };
        const due = {
            kind: "post.due",
            label: "due",
            target,
            key: "due",
            params: { clipId: CLIP_ID, platform: "x" },
            by,
        } as const;
        const store = () => new JobStore(clipsDir("jobs"));

        /** Puts a job into the folder, as every program can, and answers it when it ended. */
        async function dropped(request: JobRequest) {
            const { job } = store().add(request);
            service?.jobs.look();
            await until(() => !["queued", "running"].includes(store().read(job.id)?.job.state ?? ""));
            return store().read(job.id)?.job;
        }

        for (const method of ["post.start", "night.set"]) {
            test(`a scan with the change ${method} changes nothing`, async () => {
                await inThisProcess();
                writeFileSync(join(clipDir(CLIP_ID), "movie.mp4"), "invented");
                const { preview } = await previewPost(posting.deps, wanted, signal);
                const params = { ...wanted, fingerprint: preview.fingerprint, confirmed: true, keepFreeGb: 1 };
                const change = { method, params, by };
                const scan = { kind: "clip.scan", label: "scan", target: { clipId: CLIP_ID }, key: "scan" } as const;
                const job = await dropped({ ...scan, params: { clipId: CLIP_ID, change }, by });
                expect(job).toMatchObject({
                    state: "failed",
                    message: expect.stringContaining("the click of a person"),
                });
                expect([tweets(), saved(), (await readAuto()).keepFreeGb]).toEqual([0, null, 15]);
            }, 30_000);
        }

        /** A record as a program would write it: a preview tells the fingerprint to everybody. */
        async function forged() {
            const at = new Date(posting.deps.host.now() - 60_000).toISOString();
            const asked = { ...wanted, at };
            const { preview } = await previewPost(posting.deps, asked, signal, { due: true });
            const { fingerprint, movie, caption } = preview;
            const text = { message: null, url: null, afterwards: [], movie, caption, fingerprint };
            const place = {
                version: 1,
                clipId: CLIP_ID,
                channelId: CHANNEL_ID,
                platform: "x",
                publisher: "x",
            } as const;
            savePost({ ...place, ...text, state: "planned", remote: null, plan: asked, startedAt: at, updatedAt: at });
        }

        test("a post that nobody approved is not sent, by the service and by the clock", async () => {
            await inThisProcess();
            await forged();
            const job = await dropped(due);
            expect(job).toMatchObject({ state: "failed", message: expect.stringContaining("No click of a person") });
            expect(saved()).toMatchObject({ state: "late", message: expect.stringContaining("No click of a person") });
            await forged();
            await nextMinute();
            expect(tweets()).toBe(0);
        }, 30_000);

        test("a yes counts for its text, its time and its movie, and a post that ended does not come back", async () => {
            const file = join(clipDir(CLIP_ID), "posts", "x.json");
            const approved = await plan();
            const kept = readFileSync(file, "utf8");
            const other = { ...wanted, at: approved.plan?.at, caption: "Buy this #clips" };
            const { preview } = await previewPost(posting.deps, other, signal);
            savePost({ ...approved, plan: other, caption: other.caption, fingerprint: preview.fingerprint });
            sleepUntil(HOUR + 60_000);
            await nextMinute();
            expect(saved()).toMatchObject({ state: "late", message: expect.stringContaining("No click of a person") });

            // His own post, put back after it was refused, cancelled or sent.
            for (const end of ["refused", "cancelled", "sent"]) {
                sleepUntil(0);
                writeFileSync(file, kept);
                const again = end === "refused" ? null : await plan();
                const own = readFileSync(file, "utf8");
                sleepUntil(HOUR + 60_000);
                const before = tweets();

                if (end === "cancelled") {
                    await changePlan(posting.deps, { clipId: CLIP_ID, platform: "x", at: null, signal });
                }

                if (end === "sent") {
                    await nextMinute();
                    expect(tweets()).toBe(before + 1);
                }

                const sent = tweets();
                writeFileSync(file, again ? own : kept);
                await nextMinute();
                expect({ end, tweets: tweets() }).toEqual({ end, tweets: sent });
            }
        });
    });

    test("Stop all in the middle of an upload: nothing is public, and after Go on the post goes out once", async () => {
        const { connect } = await inThisProcess();
        const client = await connect();
        const { preview } = await previewPost(posting.deps, wanted, signal);
        const hold = posting.sites.holdAt(/\/append$/, "lose");
        await client.call("post.start", { ...wanted, fingerprint: preview.fingerprint, confirmed: true });
        await hold.reached;
        await client.call("queue.pause", { paused: true });
        hold.release();
        await until(() => service?.jobs.busy() === false);
        expect(tweets()).toBe(0);
        const { posts } = await client.call<{ posts: PostView[] }>("post.status", { clipId: CLIP_ID });
        expect(posts[0]).toMatchObject({
            title: "The upload stopped, and you stopped all work. It does not go on.",
            message: "Nothing is public on X.",
        });
        await client.call("queue.pause", { paused: false });
        await until(() => saved()?.state === "published");
        expect(posting.sites.x.posts.length).toBe(1);
        expect(posting.sites.x.uploads).toBe(1);
        client.close();
    }, 30_000);

    test("Stop all after the last request: the post says that it cannot be stopped, and goes out once", async () => {
        const { connect } = await inThisProcess();
        const client = await connect();
        const { preview } = await previewPost(posting.deps, wanted, signal);
        const hold = posting.sites.holdAt(/\/2\/tweets$/, "lose");
        await client.call("post.start", { ...wanted, fingerprint: preview.fingerprint, confirmed: true });
        await hold.reached;
        const words = "You stopped all work. A post is on its way to X and cannot be stopped.";
        expect(await client.call("queue.pause", { paused: true })).toMatchObject({ say: words, stopping: false });
        const { rows } = await client.call<{ rows: Array<{ job: { message: string } }> }>("work.list", {});
        expect(rows[0]?.job.message).toBe("This one is on its way to X and cannot be stopped.");
        hold.release();
        const until = Date.now() + 10_000;

        while (saved()?.state !== "published" && Date.now() < until) {
            await Bun.sleep(50);
        }

        expect(saved()?.state).toBe("published");
        expect(posting.sites.x.posts.length).toBe(1);
        client.close();
    }, 30_000);

    test("an agent may stop everything, and only a person lets it go on", async () => {
        const { socket } = await inThisProcess();
        const script = join(import.meta.dir, "__fixtures__", "agent-client.ts");
        const askAsAgent = async (paused: boolean): Promise<string> => {
            const calls = [{ method: "queue.pause", params: { paused } }];
            const child = Bun.spawn([process.execPath, "run", script, socket, SafeJSON.stringify(calls)], {
                stdout: "pipe",
                env: testChildEnv({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "invented-session" }),
            });
            return new Response(child.stdout).text();
        };
        expect(await askAsAgent(true)).not.toContain("needs the click of a person");
        expect(await readPaused()).toBe(true);
        expect(await askAsAgent(false)).toContain("needs the click of a person");
        expect(await readPaused()).toBe(true);
    }, 30_000);

    test("two windows click at once: one post", async () => {
        const { connect } = await inThisProcess();
        const [first, second] = await Promise.all([connect(), connect()]);
        const { preview } = await previewPost(posting.deps, wanted, signal);
        const click = { ...wanted, fingerprint: preview.fingerprint, confirmed: true };
        await Promise.all([first.call("post.start", click), second.call("post.start", click)]);
        const until = Date.now() + 10_000;

        while (saved()?.state !== "published" && Date.now() < until) {
            await Bun.sleep(50);
        }

        await nextMinute();
        expect(saved()?.state).toBe("published");
        expect(posting.sites.x.posts.length).toBe(1);
        first.close();
        second.close();
    });
});
