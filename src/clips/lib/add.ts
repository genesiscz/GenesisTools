import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { downloadChat } from "@app/video/clips/chat";
import { pickChatSource } from "@app/video/clips/chat-sources";
import { downloadClip } from "@app/video/clips/download";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import type { ClipProvider, Clip as SiteClip } from "@app/video/clips/types";
import { readKickCaptions } from "@app/video/kick/captions";
import { voicesHeardIn } from "@genesiscz/utils/ai/media/voice-prints";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger, out } from "@genesiscz/utils/logger";
import { readMediaFacts } from "@genesiscz/utils/video/media-facts";
import { type CaptionTranscript, cutCaptions, linesOfWords } from "./captions";
import { type Clip, saveClip } from "./clip";
import { actorHere } from "./clip-decision";
import { ensureWords } from "./clip-words";
import { type CutResult, clipIdFrom, savedClip } from "./cut";
import type { Actor } from "./decision";
import { slugOf } from "./find";
import { clipDir, transcriptPathFor } from "./paths";
import { isYoutubeUrl, providerOfUrl } from "./sites";
import { madeFile } from "./studio/made-files";
import { downloadCaptions, downloadYoutubeSection, readYoutubeInfo } from "./youtube";

export interface AddOptions {
    input: string;
    streamer?: string;
    language?: string;
    title?: string;
    transcribe: boolean;
    /** False asks nobody in a terminal. */
    interactive?: boolean;
    /** Who adds it, when that is not the one who started this program. */
    by?: Actor;
    /** A longer movie is refused: a whole recording is no clip. */
    mostSec?: number;
    signal?: AbortSignal;
}

/** Chat before the clip is the usual level that a spike is measured against; a little after it, chat reacts. */
const CHAT_HISTORY_SEC = 600;
const CHAT_AFTER_SEC = 30;

/**
 * The chat of a site clip's moment, so that the director has chat for a clip that somebody else cut, as it has for a
 * cut candidate. A clip whose recording is gone, or whose site keeps no replay, is added without chat and says so.
 */
async function chatOfClip({
    provider,
    remote,
    dir,
    signal,
}: {
    provider: ClipProvider;
    remote: SiteClip;
    dir: string;
    signal?: AbortSignal;
}): Promise<string | null> {
    if (remote.vodOffsetSec === null) {
        return null;
    }

    try {
        const vod = await provider.vodOfClip(remote, signal);
        const output = join(dir, "chat.jsonl");
        const span = {
            fromSec: Math.max(0, Math.floor(remote.vodOffsetSec) - CHAT_HISTORY_SEC),
            toSec: Math.ceil(remote.vodOffsetSec + remote.durationSec) + CHAT_AFTER_SEC,
        };
        const recording = { vod, span };
        const { source } = await pickChatSource(recording, { signal });
        await downloadChat({
            recording,
            source,
            ...span,
            output,
            force: false,
            jobs: 4,
            signal,
        });
        return output;
    } catch (error) {
        signal?.throwIfAborted();
        logger.warn({ error, id: remote.id }, "[clips] no chat for this clip");
        out.log.warn(`No chat for this clip: ${error instanceof Error ? error.message : String(error)}`);
        return null;
    }
}

async function durationOf(movie: string, signal?: AbortSignal): Promise<number> {
    const { durationSec } = await readMediaFacts({ input: movie, signal });

    if (!durationSec) {
        throw new Error(`${movie} has no length that ffprobe can read; it may not be a video`);
    }

    return durationSec;
}

/** The voices of programs that are heard in a movie. Their terms go with the clip, whatever is done to its sound later. */
async function madeVoicesIn(movie: string, signal?: AbortSignal): Promise<Clip["voices"]> {
    const voices = (await voicesHeardIn(movie, signal)).map(({ provider, model, name }) => ({ provider, model, name }));

    if (voices.length > 0) {
        const names = [...new Set(voices.map(({ name, provider }) => `${name || provider} (${provider})`))].join(", ");
        out.log.warn(`A voice that a program made here is heard in it: ${names}. A post of it carries that label.`);
    }

    return voices;
}

async function finish(
    clip: Clip,
    options: AddOptions,
    captions: ReturnType<typeof cutCaptions> | null = null
): Promise<CutResult> {
    const words = await ensureWords({
        movie: clip.movie,
        durationSec: clip.durationSec,
        language: clip.language,
        captions,
        transcribe: options.transcribe,
        interactive: options.interactive,
    });
    return { clip, words };
}

/** Whether two files hold the same bytes. Read in pieces, and the first difference ends it. */
async function sameContent(one: string, other: string): Promise<boolean> {
    if (!existsSync(other) || statSync(one).size !== statSync(other).size) {
        return false;
    }

    const size = statSync(one).size;
    const step = 4 * 1024 * 1024;

    for (let from = 0; from < size; from += step) {
        const [a, b] = await Promise.all(
            [one, other].map((path) =>
                Bun.file(path)
                    .slice(from, from + step)
                    .arrayBuffer()
            )
        );

        if (!Buffer.from(a).equals(Buffer.from(b))) {
            return false;
        }
    }

    return true;
}

async function addFile(options: AddOptions): Promise<CutResult> {
    const input = resolve(options.input);
    const stat = statSync(input);

    if (!stat.isFile()) {
        throw new Error(`${input} is not a file`);
    }

    const stem = basename(input, extname(input));
    const hash = createHash("sha1").update(`${input}:${stat.size}`).digest("hex").slice(0, 6);
    let id = `${clipIdFrom(stem).slice(0, 40)}-${hash}`;
    let known = savedClip(id);

    // The same path and size can hold another export. A file that was written after the import is compared.
    if (known && stat.mtimeMs > Date.parse(known.createdAt) && !(await sameContent(input, known.movie))) {
        id = `${id}-${Math.round(stat.mtimeMs).toString(36)}`;
        known = savedClip(id);
    }

    if (known) {
        return finish(known, options);
    }

    // Before the copy, so that a file that is no movie leaves no folder behind.
    const durationSec = await durationOf(input, options.signal);

    if (options.mostSec !== undefined && durationSec > options.mostSec) {
        const [has, most] = [durationSec, options.mostSec].map((seconds) => Math.round(seconds / 60));
        throw new Error(`This movie is ${has} minutes long, and a clip has at most ${most}. Cut the part out first.`);
    }

    const dir = clipDir(id);
    mkdirSync(dir, { recursive: true });
    const movie = join(dir, `movie${extname(input).toLowerCase() || ".mp4"}`);
    copyFileSync(input, movie, constants.COPYFILE_FICLONE);
    const beside = transcriptPathFor(input);

    if (existsSync(beside)) {
        copyFileSync(beside, transcriptPathFor(movie), constants.COPYFILE_FICLONE);
    }

    // A movie of the Studio stays one, with its script, its voice and its label.
    const made = madeFile(movie);
    const voices = await madeVoicesIn(movie, options.signal);
    const clip = saveClip({
        version: 1,
        id,
        title: options.title ?? stem,
        streamer: options.streamer ?? null,
        language: options.language ?? null,
        movie,
        durationSec,
        source: { site: "file", url: null, fromSec: 0, toSec: durationSec, chat: null },
        candidateId: null,
        origin: made ? { kind: "studio", video: made.video } : { kind: "file" },
        voices,
        decision: { is: "kept", by: options.by ?? actorHere(), at: new Date().toISOString() },
        createdAt: new Date().toISOString(),
    });
    return finish(clip, options);
}

async function addSiteClip(options: AddOptions, site: "twitch" | "kick"): Promise<CutResult> {
    const provider = CLIP_PROVIDERS[site];
    const target = provider.parseTarget(options.input);

    if (target.kind !== "clip") {
        throw new Error(
            `"${options.input}" is not a ${provider.label} clip; for a whole recording use \`${toolCommand("clips find")}\``
        );
    }

    const remote = await provider.fetchClip(target.id, options.signal);
    const id = clipIdFrom(`${site}-${remote.id}`);
    const known = savedClip(id);

    if (known) {
        return finish(known, options);
    }

    const dir = clipDir(id);
    mkdirSync(dir, { recursive: true });
    const row = await downloadClip({ provider, clip: remote, outDir: dir, force: false, signal: options.signal });

    if (row.status === "failed") {
        throw new Error(`The clip could not be loaded: ${row.error}`);
    }

    const facts = await readMediaFacts({ input: row.output, signal: options.signal });
    const fromSec = remote.vodOffsetSec ?? 0;
    const chat = await chatOfClip({ provider, remote, dir, signal: options.signal });
    const clip = saveClip({
        version: 1,
        id,
        title: options.title ?? remote.title,
        streamer: options.streamer ?? slugOf(remote.channel),
        language: options.language ?? null,
        movie: row.output,
        durationSec: facts.durationSec ?? remote.durationSec,
        source: { site, url: remote.pageUrl, fromSec, toSec: fromSec + remote.durationSec, chat },
        candidateId: null,
        origin: { kind: "file" },
        clippedBy: remote.creator,
        game: remote.category,
        decision: { is: "kept", by: options.by ?? actorHere(), at: new Date().toISOString() },
        createdAt: new Date().toISOString(),
    });
    const captions = site === "kick" ? await siteCaptions({ remote, clip, options }) : null;
    return finish(clip, options, captions);
}

/** The words Kick made for a clip, which come before a transcription; none is no reason to stop. */
async function siteCaptions({
    remote,
    clip,
    options,
}: {
    remote: SiteClip;
    clip: Clip;
    options: AddOptions;
}): Promise<CaptionTranscript | null> {
    if (!remote.mediaUrl) {
        return null;
    }

    try {
        const languages = options.language ? [options.language] : ["en"];
        const found = await readKickCaptions({ clipUrl: remote.mediaUrl, languages, signal: options.signal });

        if (!found) {
            return null;
        }

        const lines = linesOfWords(found.words);
        const cut = cutCaptions({ lines, fromSec: 0, toSec: clip.durationSec, language: found.language });
        return { ...cut, origin: "kick" };
    } catch (error) {
        options.signal?.throwIfAborted();
        logger.warn({ error, id: remote.id }, "[clips] Kick's subtitles of this clip could not be read");
        return null;
    }
}

async function addYoutube(options: AddOptions): Promise<CutResult> {
    const path = new URL(options.input).pathname;

    if (!/^\/(clip|shorts)\//.test(path)) {
        throw new Error(`Give a YouTube clip or Short; for a whole video use \`${toolCommand("clips find")}\``);
    }

    const info = await readYoutubeInfo(options.input, options.signal);
    const fromSec = info.section_start ?? 0;
    const toSec = info.section_end ?? info.duration ?? 0;
    const id = clipIdFrom(`youtube-${info.id}-${Math.round(fromSec)}`);
    const dir = clipDir(id);
    mkdirSync(dir, { recursive: true });
    const found = await downloadCaptions({ url: options.input, dir, signal: options.signal });
    const language = options.language ?? found?.language ?? info.language ?? null;
    const captions = found && toSec > fromSec ? cutCaptions({ lines: found.lines, fromSec, toSec, language }) : null;
    const known = savedClip(id);

    if (known) {
        return finish(known, options, captions);
    }

    const movie = join(dir, "movie.mp4");
    // yt-dlp trims a clip link to its own part by itself.
    await downloadYoutubeSection({ url: options.input, fromSec: 0, toSec: 0, output: movie, signal: options.signal });
    const durationSec = await durationOf(movie, options.signal);
    const clip = saveClip({
        version: 1,
        id,
        title: options.title ?? info.title ?? info.id,
        streamer: options.streamer ?? (info.channel ? slugOf(info.channel) : null),
        language,
        movie,
        durationSec,
        source: {
            site: "youtube",
            url: options.input,
            fromSec,
            toSec: toSec > fromSec ? toSec : fromSec + durationSec,
            chat: null,
        },
        candidateId: null,
        origin: { kind: "file" },
        decision: { is: "kept", by: options.by ?? actorHere(), at: new Date().toISOString() },
        createdAt: new Date().toISOString(),
    });
    return finish(clip, options, captions);
}

/** A clip from a file on disk or from a Twitch, Kick or YouTube clip link. */
export async function addClip(options: AddOptions): Promise<CutResult> {
    if (existsSync(options.input)) {
        return addFile(options);
    }

    if (isYoutubeUrl(options.input)) {
        return addYoutube(options);
    }

    const site = providerOfUrl(options.input);

    if (!site) {
        throw new Error(`"${options.input}" is neither a file on disk nor a Twitch, Kick or YouTube clip link`);
    }

    return addSiteClip(options, site);
}
