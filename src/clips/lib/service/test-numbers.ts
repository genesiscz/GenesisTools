import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { isObject } from "@genesiscz/utils/object";

/**
 * Every number that the window gets, beside the same number counted from the files. The files are read here as plain JSON
 * and counted in the plainest way, without a function of the app, so one fault cannot stand on both sides.
 *
 * For a copy of a real home: `GENESIS_TOOLS_HOME=<copy> bun src/clips/lib/service/test-numbers.ts`.
 */
export interface Fact {
    what: string;
    shown: unknown;
    file: unknown;
}

export type Ask = (method: string, params?: Record<string, unknown>) => Promise<Json>;

// biome-ignore lint/suspicious/noExplicitAny: files and answers are compared as they are, without a schema between them
type Json = any;

const read = (path: string): Json =>
    existsSync(path) ? SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }) : undefined;
const names = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);
const count = <T>(list: readonly T[], isOne: (item: T) => boolean) => list.filter(isOne).length;
const tenth = (value: number) => Math.round(value * 10) / 10;

/** Each sentence of an answer, with its place in it. */
function sentences(value: Json, path: string): Array<{ path: string; text: string }> {
    if (typeof value === "string") {
        return /\s/u.test(value) ? [{ path, text: value }] : [];
    }

    if (Array.isArray(value)) {
        return value.flatMap((item) => sentences(item, path));
    }

    return isObject(value) ? Object.entries(value).flatMap(([key, item]) => sentences(item, `${path}.${key}`)) : [];
}

/** What a program says and no person: a name that nobody filled in, a number that is none, "1 times". */
const BROKEN =
    /\$\{|\{\w+\}|\bundefined\b|\bNaN\b|\bnull\b|\[object|\b1 (?:times|clips|viewers|words|messages|minutes|days|moments|posts|people|recordings)\b|\b0 MB\b/u;

/** Titles and what somebody said are his own words. */
const OWN_WORDS =
    /\.(?:title|text|caption|word|label|name|program|quote|say_quote|about|words)$|\.lines\.|\.ops\.|\.values\.|\.hooks\./u;

export async function factsOf(ask: Ask, root: string): Promise<Fact[]> {
    const facts: Fact[] = [];
    const say = (what: string, shown: unknown, file: unknown) => facts.push({ what, shown, file });
    const answers: Record<string, Json> = {};
    const get = async (method: string, params: Record<string, unknown> = {}) => {
        const answer = await ask(method, params);
        answers[[method, ...Object.values(params)].join(" ")] = answer;
        return answer;
    };

    const clips = names(join(root, "clips")).flatMap((id) => {
        const dir = join(root, "clips", id);
        const clip = read(join(dir, "clip.json"));

        if (!clip) {
            return [];
        }

        const movie = join(dir, String(clip.movie).split("/").at(-1) ?? "");
        const edit = read(movie.replace(/\.\w+$/u, ".edit.json"));
        return [
            {
                ...{ id, clip, movie, edit },
                facts: read(`${movie}.facts.json`)?.facts ?? [],
                proposals: read(`${movie}.proposals.json`)?.proposals ?? [],
                posts: names(join(dir, "posts")).map((name) => read(join(dir, "posts", name))),
                exports: count(names(join(dir, "exports")), (name) => name.endsWith(".mp4") && !name.startsWith(".")),
            },
        ];
    });
    const vods = names(join(root, "vods")).map((id) => {
        const dir = join(root, "vods", id);
        const chat = join(dir, "chat.jsonl");
        const lines: Json[] = existsSync(chat)
            ? readFileSync(chat, "utf8")
                  .split("\n")
                  .filter(Boolean)
                  .map((line) => SafeJSON.parse(line, { strict: true }))
            : [];
        return {
            ...{ id, header: read(join(dir, "recording.json")), found: read(join(dir, "candidates.json")) },
            ...{ viewers: read(join(dir, "viewer-clips.json")), hasChat: existsSync(chat) },
            messages: count(lines, ({ type, user }) => user && (!type || type === "message" || type === "reply")),
        };
    });
    const prepared: Json[] = names(join(root, "prepared")).map((name) => read(join(root, "prepared", name)));
    const streamers = [
        ...new Set([...clips.map(({ clip }) => clip.streamer), ...vods.map(({ found }) => found?.vod.streamer)]),
    ].filter((slug): slug is string => Boolean(slug));
    const isPreparedReady = (id: string) => {
        const steps = prepared
            .flatMap((file) => file.clips.filter((item: Json) => item.clipId === id))
            .map((item) => item.steps);
        const isDone = (step: Json) => step.state === "done" || step.state === "skipped";
        return (
            steps.length === 0 ||
            steps.some((own) => ["cut", "scan", "propose", "preview"].every((name) => isDone(own[name])))
        );
    };

    // The lists.
    const list = await get("clip.list");
    say("clips on the wall", list.clips.length, clips.length);
    const overview = await get("overview");
    say("clips of the overview", overview.clips.length, clips.length);
    say(
        "recordings of the overview",
        overview.recordings.length,
        count(vods, ({ found }) => Boolean(found))
    );
    const drafts = new Set(prepared.flatMap((file) => file.clips.flatMap((item: Json) => item.clipId ?? [])));
    say(
        "drafts, each clip once",
        overview.drafts.length,
        count(clips, ({ id }) => drafts.has(id) && existsSync(join(root, "clips", id, "draft.json")))
    );

    for (const { id, found } of vods.filter((vod) => vod.found)) {
        const row = overview.recordings.find((item: Json) => item.id === id);
        const of = (state: string) => count<Json>(found.candidates, (item) => item.state === state);
        say(`moments to decide, ${id}`, row.candidates.new, of("new"));
        say(`moments kept, ${id}`, row.candidates.kept, of("kept"));
        say(`moments dropped, ${id}`, row.candidates.dropped, of("dropped"));
        say(`spikes, ${id}`, row.spikes, of("new") + of("kept"));
        say(`length of the recording, ${id}`, row.durationSec, found.vod.durationSec);
        say(
            `moments of the list, ${id}`,
            (await get("recording.candidates", { vodId: id })).candidates.length,
            found.candidates.length
        );
    }

    // The words and the curves of a recording.
    for (const { id, messages, hasChat, viewers, found } of vods.filter((vod) => vod.found)) {
        say(
            `messages of the chat, ${id}`,
            (await get("recording.words", { vodId: id })).messages,
            hasChat ? messages : null
        );
        const activity = await get("recording.activity", { vodId: id }).catch(() => null);

        if (activity && viewers) {
            const lane = activity.lanes.find((item: Json) => item.id === "clips");
            say(`clips of the viewers, ${id}`, activity.clips.length, viewers.clips.length);
            say(
                `clips in the curve, ${id}`,
                (lane.values ?? []).reduce((sum: number, value: number) => sum + value, 0),
                viewers.clips.length
            );
        }

        // "3 viewers made a clip of it" needs the maker of each clip, and a list without makers can count only clips.
        const isNamed = viewers?.clips.every((item: Json) => typeof item.maker === "number") ?? false;
        const shown = [...found.candidates, ...(activity?.spikes ?? [])].map(({ id: moment }: Json) => moment);
        const reasons = [...(answers[`recording.candidates ${id}`].candidates as Json[]), ...(activity?.spikes ?? [])]
            .flatMap((item: Json) => item.reasons as string[])
            .flatMap((text) => /^(\d+) viewers made a clip/u.exec(text) ?? []);
        say(`numbers of viewers without their names, ${id} (${shown.length} moments)`, isNamed ? 0 : reasons.length, 0);
    }

    for (const slug of streamers) {
        const own = clips.filter(({ clip }) => clip.streamer === slug);
        const row = (await get("streamers.list")).streamers.find((item: Json) => item.slug === slug);
        const isOver = new Set(["published", "failed"]);
        say(`clips of ${slug}`, row.counts.clips, own.length);
        say(
            `posts of ${slug}`,
            row.counts.posts,
            own.reduce(
                (sum, { posts }) =>
                    sum + count(posts, (post) => !isOver.has(post.state) && !post.cancelledAt && !post.gaveUp),
                0
            )
        );
        const page = overview.streamers.find((item: Json) => item.slug === slug);
        say(`clips of ${slug} in the overview`, page.clips, own.length);
        say(
            `recordings of ${slug} in the overview`,
            page.recordings,
            count(vods, ({ found }) => found?.vod.streamer === slug)
        );
        const rows: Json[] = (await get("streamer.recordings", { streamer: slug })).recordings;
        const known = vods.filter(({ found, header }) => (found?.vod.streamer ?? header?.streamer) === slug);
        say(`recordings of ${slug}`, rows.length, known.length);
        say(
            `recordings on the page of ${slug}`,
            (await get("streamer.get", { streamer: slug })).recordings,
            known.length
        );

        for (const { id, found, header } of known) {
            const recording = rows.find((item) => item.recordingId === id);
            say(
                `moments of ${id} on the page`,
                recording.moments,
                count<Json>(found?.candidates ?? [], (item) => item.state !== "dropped")
            );
            say(`length of ${id} on the page`, recording.durationSec, found?.vod.durationSec ?? header?.durationSec);
            say(`start of ${id} on the page`, recording.startedAt, header?.startedAt ?? null);
            say(
                `clips of ${id} on the page`,
                recording.clips,
                count(
                    clips,
                    ({ id: clip, clip: file }) =>
                        String(file.candidateId ?? "").startsWith(`${id}-`) ||
                        prepared.some(
                            (item) => item.source.id === id && item.clips.some((one: Json) => one.clipId === clip)
                        )
                )
            );
        }
    }

    // Each clip, on its card and in the editor.
    for (const { id, clip, facts: seen, proposals, edit, posts, exports } of clips) {
        const card = list.clips.find((item: Json) => item.clipId === id);
        // A finished clip has the length of what is left in it, and only the laughs that are left.
        const kept: Array<{ from: number; to: number; speed: number }> =
            card.preview && edit
                ? edit.clips.map((part: Json) => ({ from: part.fromUs / 1e6, to: part.toUs / 1e6, speed: part.speed }))
                : [{ from: 0, to: clip.durationSec, speed: 1 }];
        const length = kept.reduce((sum, { from, to, speed }) => sum + (to - from) / speed, 0);
        say(`length of ${id}`, card.durationSec, clip.durationSec);
        say(`played length of ${id}`, card.preview ? tenth(card.playsSec) : null, card.preview ? tenth(length) : null);
        say(`second of ${id}`, card.atSec, clip.source.site === "file" ? null : clip.source.fromSec);
        say(`${id} is ready`, card.ready, isPreparedReady(id));
        const music = proposals.find((item: Json) => item.effect === "music-warning" && item.state === "proposed");
        say(
            `music in ${id}`,
            count<Json>(card.warnings, (item) => item.kind === "music-warning"),
            music ? 1 : 0
        );
        const views = posts.find((post) => post.state === "published")?.views?.at(-1)?.count ?? null;
        say(`views of ${id}`, card.out?.[0]?.views ?? null, views);

        for (const why of card.why.filter((item: Json) => item.reason === "viewers" && item.count !== null)) {
            say(`the number and the sentence of ${id}`, why.count, Number(/\d+/u.exec(why.say)?.[0]));
        }

        const loud = (label: string) =>
            seen.some(
                (fact: Json) =>
                    fact.kind === "sound" &&
                    fact.label === label &&
                    fact.score >= 0.5 &&
                    kept.some(({ from, to }) => Math.min(to, fact.toSec) - Math.max(from, fact.fromSec) >= 0.4)
            );

        for (const label of ["laugh", "shout"]) {
            say(
                `a ${label} on the hill of ${id}`,
                (card.marks ?? []).some((mark: Json) => mark.reason === label),
                loud(label)
            );
        }

        const detail = await get("clip.get", { clipId: id });
        // The words are shown as he corrected them, and a correction can be more or fewer words than were heard.
        const kinds: string[] = seen.map((fact: Json) => fact.kind).filter((kind: string) => kind !== "word");

        for (const kind of new Set(kinds)) {
            say(
                `facts "${kind}" of ${id}`,
                detail.facts.counts[kind],
                count(kinds, (one) => one === kind)
            );
        }

        say(`exports of ${id}`, detail.exports.length, exports);

        if (edit && detail.trim && seen.length > 0) {
            const { trim } = detail;
            const parts: Array<{ fromUs: number; toUs: number }> = edit.clips;
            const [from, to] = [
                Math.min(...parts.map((part) => part.fromUs)),
                Math.max(...parts.map((part) => part.toUs)),
            ];
            say(`first second of ${id}`, tenth(trim.fromSec), tenth(from / 1e6));
            say(`last second of ${id}`, tenth(trim.toSec), tenth(to / 1e6));
            // What plays and what is out make up the whole movie, whoever took it out.
            const lengthOf = (items: Json[]) => items.reduce((sum, item) => sum + item.toSec - item.fromSec, 0);
            const whole = lengthOf(trim.pieces) + lengthOf(trim.ownCuts) + lengthOf(trim.effectCuts);
            say(
                `pieces and cuts of ${id} make up the movie`,
                Math.abs(whole - edit.source.durationUs / 1e6) < 0.5,
                true
            );
        }
    }

    // The queue, the night and the disk.
    const [work, rows] = [await get("work.get"), await get("work.list")];
    // Read here and not above: a page that asks for the curve of a recording adds a job.
    const jobs: Json[] = names(join(root, "jobs")).map((name) => read(join(root, "jobs", name)));
    const open = jobs.filter(({ job }) => job.state === "queued" || job.state === "running");
    say("jobs that are open", work.running + work.waiting, open.length);
    say(
        "rows of the open jobs",
        count<Json>(rows.rows, ({ job }) => job.state === "queued" || job.state === "running"),
        open.length
    );
    const night = await get("night.get");
    const auto = read(join(root, "config.json"))?.auto ?? {};
    const usual = {
        awayMin: 10,
        waiting: 16,
        keepFreeGb: 15,
        batteryAbove: 50,
        mostLoad: 200,
        dropDays: 7,
        outDays: 14,
    };

    for (const [key, value] of Object.entries(usual)) {
        say(`the limit ${key}`, night[key], key in auto ? auto[key] : value);
    }

    const sizes =
        names(root).length === 0
            ? []
            : readdirSync(root, { recursive: true }).map((name) =>
                  statSync(join(root, String(name)), { throwIfNoEntry: false })
              );
    const onDisk = sizes.reduce((sum, file) => sum + (file?.isFile() ? file.blocks * 512 : 0), 0);
    const disk = await get("disk.get");
    say("bytes on the disk, within 2 percent", Math.abs(disk.bytes - onDisk) <= onDisk * 0.02 + 65_536, true);
    const fit = await get("effects.fit", { effect: "punch-in" });
    say(
        "clips that an effect was tried on",
        fit.of + fit.unknown,
        count(clips, ({ clip }) => clip.decision?.is !== "dropped")
    );
    await get("today.get");
    await get("post.plan");

    // Each sentence can be said to a person, and the parts of a sum add up.
    for (const [name, answer] of Object.entries(answers)) {
        const broken = sentences(answer, name).filter(({ path, text }) => BROKEN.test(text) && !OWN_WORDS.test(path));
        say(
            `broken sentences in ${name}`,
            broken.map(({ path, text }) => `${path}: ${text}`),
            []
        );
        const sums = sentences(answer, name).flatMap(({ text }) => {
            const said = /Music plays for (\d+) of \d+ s \(([^)]*)\)/u.exec(text);
            const parts = [...(said?.[2] ?? "").matchAll(/(\d+) to (\d+) s/gu)];
            const sum = parts.reduce((all, [, from, to]) => all + Number(to) - Number(from), 0);
            return said && Math.abs(sum - Number(said[1])) > SAVED_ROUNDING ? [text] : [];
        });
        say(`sums that do not add up in ${name}`, sums, []);
    }

    return facts;
}

/** A sentence that an older version saved was rounded part by part. */
const SAVED_ROUNDING = 2;

export const wrongOnes = (facts: readonly Fact[]): Fact[] =>
    facts.filter(({ shown, file }) => !Bun.deepEquals(shown, file));

if (import.meta.main) {
    const { startClipsService } = await import("./service");
    const { quietClock, quietMac } = await import("./test-service");
    const { RpcSocketClient } = await import("@genesiscz/utils/rpc/socket-client");
    const { clipsDir } = await import("../paths");
    const { fakePosting } = await import("../publishers/test-posting");
    const { setPaused } = await import("../auto");
    // Nothing loads, so the files stay as they are while they are read.
    await setPaused(true);
    const start = await startClipsService({ mac: quietMac, deps: { clock: quietClock, posting: fakePosting().deps } });

    if (start.status !== "started") {
        throw new Error("A service runs in this home already");
    }

    const { entry } = start.service;
    const client = await RpcSocketClient.connect({ socket: entry.socket, logScope: "clips-test", label: "clips" });
    const facts = await factsOf((method, params) => client.call(method, params, { timeoutMs: 60_000 }), clipsDir());
    const wrong = wrongOnes(facts);
    process.stdout.write(
        `${facts.length} facts, ${wrong.length} wrong\n${wrong.map((fact) => SafeJSON.stringify(fact)).join("\n")}\n`
    );
    process.exit(wrong.length > 0 ? 1 : 0);
}
