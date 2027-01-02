import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { jsonItems, jsonMembers, skipJsonSpace } from "@genesiscz/utils/json-spans";
import { z } from "zod";
import { activitySchema } from "../activity";
import { candidatesFileSchema } from "../candidates";
import { locateCandidate } from "../cut";
import { wordsForWindow } from "../for-window";
import { factsPathFor, transcriptPathFor } from "../paths";
import { addRangeCandidate } from "../range-candidate";
import { NewerPicture, StillLine } from "../still-line";
import { readStreamerMemory } from "../streamer-memory";
import { WEBCAM } from "../test-facts";
import { ONLY_PROTOCOL_METHODS, ONLY_STUDIO_METHODS, SHARED_METHODS } from "./__fixtures__/clips-service-methods";
import { closeClipsWorld, fixtures, openClipsWorld, STREAM, YOUTUBE } from "./__fixtures__/clips-service-world";
import { AREAS } from "./areas";
import {
    clipDetailSchema,
    clipsApi,
    effectRowSchema,
    jobSchema,
    NOTIFICATION_SCHEMAS,
    overviewSchema,
} from "./protocol";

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

test("a picture that is refused at once leaves the line to the next one", async () => {
    let isStopped = true;
    const line = new StillLine(() => {
        if (isStopped) {
            throw new Error("all work is stopped");
        }

        return Promise.resolve({ width: 9, height: 16 });
    });
    const { signal } = new AbortController();
    const still = () => line.draw({ edit: "e.json", atSec: 0, out: "a.jpg", width: 90 }, signal);
    await expect(still()).rejects.toThrow("all work is stopped");
    isStopped = false;
    expect(await still()).toEqual({ width: 9, height: 16 });
});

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

// Each file of the service checks that it called its own list, so together the lists have to be the whole protocol.
test("the two test files of the service call every method, and name a shared one as shared", () => {
    const listed: string[] = [...ONLY_PROTOCOL_METHODS, ...ONLY_STUDIO_METHODS, ...SHARED_METHODS];
    expect(listed.sort()).toEqual(clipsApi.methods.map((method) => method.name).sort());
});

describe("the clips service on its socket", () => {
    afterEach(closeClipsWorld);

    test("answers the methods of a recording and a clip, queues heavy jobs and cancels one", async () => {
        const { folder, movie, clip, vault, runs, events, called, call, settled, release, holdRendering } =
            await openClipsWorld();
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
        expect(await call("clip.get", { clipId: clip.id })).toMatchObject({ transcript: true, words: null });
        const heard = readFileSync(transcriptPathFor(movie));
        const text = [...Array.from({ length: 55 }, () => "slovo"), "j", "č", "h", "js"].join(" ");
        writeFileSync(transcriptPathFor(movie), SafeJSON.stringify({ text, segments: [{ start: 0, end: 9, text }] }));
        // The page of the captions says it, and offers to hear the clip again.
        const { words: lost } = await call("clip.get", { clipId: clip.id });
        expect(lost).toMatchObject({ broken: 4, of: 59, hearAgain: { sec: expect.any(Number) } });
        writeFileSync(transcriptPathFor(movie), heard);
        expect((await call("prepare.status", {})).runs).toEqual([]);

        // A bare cut is prepared by itself, as a clip from Browse is.
        const scanned = factsPathFor(movie);
        renameSync(scanned, `${scanned}.away`);
        const unprepared = await call("clip.cut", { vodId: "twitch-1000001", candidateId: "twitch-1000001-1" });
        expect((await settled(unprepared.job.id)).state).toBe("done");
        const [run] = (await call("prepare.status", {})).runs;
        expect(run.source).toBe(`clip:${clip.id}`);
        await settled(run.id);
        renameSync(`${scanned}.away`, scanned);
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
        holdRendering();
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
        // A clip that nobody scanned, such as a full video, wears none, and the styles are there all the same.
        const facts = factsPathFor(clip.movie);
        renameSync(facts, `${facts}.away`);
        const bare = await call("captions.styles", { clipId: clip.id });
        renameSync(`${facts}.away`, facts);
        expect([bare.styles.length, bare.chosen, bare.phrase]).toEqual([gallery.styles.length, null, null]);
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
        holdRendering();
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
        const fontPath = join(
            import.meta.dir,
            "../../../utils/recording-editor/text-fonts/bangers/Bangers-Regular.ttf"
        );
        const hand = await call("styles.font.add", { path: fontPath, licence: "OFL", title: "Alice Hand" });
        expect((await call("styles.font.list", {})).fonts.map((font) => font.family)).toEqual([hand.font.family]);
        expect(await call("styles.font.remove", { family: hand.font.family })).toEqual({ removed: true });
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

        expect([...called].sort()).toEqual([...ONLY_PROTOCOL_METHODS, ...SHARED_METHODS].sort());
        expect(events.some((job) => job.id === exported.job.id && job.state === "done")).toBe(true);
    }, 60_000);
});
