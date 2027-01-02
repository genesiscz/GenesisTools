import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyEdit } from "@app/recorder/lib/movie-client";
import { formatOfAspect } from "@genesiscz/utils/recording-editor/formats";
import { projectPathFor, readProject, wholeProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import { readClip, saveClip } from "../clip";
import { saveFacts } from "../facts";
import { factsWith, SOURCE } from "../test-facts";
import { ONLY_STUDIO_METHODS, SHARED_METHODS } from "./__fixtures__/clips-service-methods";
import { closeClipsWorld, openClipsWorld } from "./__fixtures__/clips-service-world";
import { WHO_JOBS } from "./areas/settings/protocol";

describe("the clips service on its socket: the subjects that stand alone", () => {
    afterEach(closeClipsWorld);

    test("shapes a clip, posts it, makes videos, knows the streamers and browses", async () => {
        const { folder, clip, moved, called, call, settled, release } = await openClipsWorld();

        // The subjects here need the words and one finished export of the clip.
        const words = await call("clip.transcribe", { clipId: clip.id, confirmed: true });

        if (words.status === "started") {
            await settled(words.job.id);
        }

        release();
        const exported = await call("clip.export", { clipId: clip.id });
        const rendered = await settled(exported.job.id);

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
        expect(await call("queue.pause", { paused: true })).toMatchObject({
            paused: true,
            say: "You stopped all work.",
        });
        // It waits in the paused queue, so it cannot end before the stop.
        const more = await call("prepare.start", { source: "streamer-a", count: 3 });
        await call("prepare.stop", { runId: more.run.id });
        await expect(call("prepare.stop", { runId: run.id })).rejects.toThrow("No preparation");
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
        const publicOut = { clipId: clip.id, platform: "x" as const };
        await call("publication.add", { ...publicOut, channelId: "mixed" });
        await expect(call("publication.count", publicOut)).rejects.toThrow("no link");
        const publicLink = "https://x.com/alice-clips/status/1";
        await call("publication.add", { ...publicOut, channelId: "mixed", url: publicLink });
        const readNow = await call("publication.count", publicOut);
        expect(readNow).toMatchObject({ counted: true, publication: { views: [{ count: 4200 }] } });
        const typedViews = await call("publication.views", { ...publicOut, count: 4300 });
        expect(typedViews.publication.views.at(-1)?.count).toBe(4300);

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

            const supertonic = { provider: "supertonic", model: "supertonic-3" };
            const before = (await call("studio.voices", { language: "cs" })).voices;
            expect(before.map(({ title, group, missing }) => [title, group, missing?.model])).toEqual([
                ["Woman, Supertonic 3", "post", "Supertonic 3"],
                ["Man, Supertonic 3", "post", "Supertonic 3"],
            ]);
            expect((await call("studio.voices", { language: "de" })).voices).toEqual([]);
            const found = await call("studio.search", { videoId, words: "cloud" });
            expect(found).toEqual({ pictures: [], leftOut: 5, failed: [] });
            const kind = await call("studio.series", { from: "science", title: "Deep sea", madePictures: "never" });
            expect([kind.id, kind.rules.madePictures]).toEqual(["deep-sea", "never"]);
            expect((await call("studio.series", { id: "deep-sea", title: "Hlubiny" })).title).toBe("Hlubiny");
            const loading = { ...supertonic, confirmed: true };
            await expect(call("studio.loadVoice", supertonic)).rejects.toThrow("different versions");
            await expect(call("studio.loadVoice", { ...loading, model: "another" })).rejects.toThrow("No voice needs");
            const load = await call("studio.loadVoice", loading);
            expect((await settled(load.jobId)).state).toBe("done");
            expect((await call("studio.voices", { language: "cs" })).voices[0].missing).toBeNull();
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

        // The picture has to differ from that first export, or keeping the clip queues nothing.
        await call("clip.hook.set", { clipId: clip.id, text: "Nobody saw it" });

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

        const unknown = { moment: "twitch-1000001-999999", level: "top" } as const;
        await expect(call("clips.momentLevel", unknown)).rejects.toThrow();
        const { rows, spend } = await call("who.get", {});
        expect(rows.map(({ job }) => job)).toEqual([...WHO_JOBS]);
        expect(spend.limitUsd).toBe(0);
        await expect(call("who.set", { job: "words", choice: null })).rejects.toThrow("Somebody has to do this");
        expect((await call("who.limit", { usd: 2, confirmed: true })).spend.limitUsd).toBe(2);
        expect((await call("disk.get", {})).streamers.map(({ streamer }) => streamer)).toContain("streamer-a");
        expect(await call("disk.clean", { on: true })).toMatchObject({ on: true, dropDays: 7, outDays: 14 });
        await call("disk.clean", { on: false });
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

        expect([...called].sort()).toEqual([...ONLY_STUDIO_METHODS, ...SHARED_METHODS].sort());
    }, 60_000);
});
