import { constants, copyFileSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { requireRecorderPart, runFaceProcess } from "@app/recorder/lib/library";
import { probeVideo } from "@genesiscz/utils/video/probe";
import type { Audience } from "../audience/levels";
import { type ClipChannel, readChannels } from "../channels";
import { checkMovie } from "../check-clip";
import type { Clip } from "../clip";
import { clipName, nameIfTitled } from "../clip-name";
import { clipIdFrom } from "../cut";
import { exportClip } from "../export-clip";
import type { ExportLoudness } from "../export-loudness";
import { postCaption } from "../post-caption";
import { savePostChoice } from "../post-choice";
import { loadFullQuality } from "../prepare/full-quality";
import { LIVE_POSTING } from "../publishers/deps";
import { markChangedPlans } from "../publishers/plan-check";
import { findChannel } from "../publishing";
import type { Platform } from "../rules-check";
import { within } from "./start";

const EXPORT_MS = 20 * 60_000;

/** Stands in when nobody named a channel: no programme, no account. */
const NO_CHANNEL: ClipChannel = { id: "none", name: "No channel", scope: { kind: "mixed" }, accounts: [] };

const channelOf = (id: string | undefined) => (id ? findChannel(readChannels(), id) : NO_CHANNEL);

export interface CaptionOptions {
    title?: string;
    channel?: string;
    platform?: Platform;
}

/** The text under the post: title, who it is, and the tags that his programme asks for. */
export async function captionOf(clip: Clip, options: CaptionOptions = {}) {
    keepTitle(clip, options);
    return writtenCaption(clip, options);
}

function keepTitle(clip: Clip, { title }: CaptionOptions): void {
    if (title !== undefined) {
        savePostChoice(clip.movie, { title });
    }
}

/** The caption with the title of these options, before anything of it is saved. */
async function writtenCaption(clip: Clip, { title, channel, platform }: CaptionOptions) {
    const { caption, notes } = await postCaption({
        clip,
        channel: channelOf(channel),
        platform: platform ?? null,
        title,
    });
    return { caption, notes };
}

export interface ExportOptions extends CaptionOptions {
    /** An existing or new folder that gets the movie and its caption. */
    to?: string;
    /** The name of the file, without its ending. */
    name?: string;
    /** Writes over a file with this name. */
    replace?: boolean;
    /** Who watches where it goes. Absent: the level of the account, when channel and platform name one. */
    audience?: Audience;
    /** For this export only: "as-is" keeps the loudness that the clip has. */
    loudness?: ExportLoudness;
    signal?: AbortSignal;
}

const captionPathOf = (movie: string) => movie.replace(/\.mp4$/, ".txt");

/** Puts the movie and its caption where they belong, as one: an export that failed leaves no half of itself. */
export function putExport({
    made,
    target,
    words,
    caption,
    replace,
}: {
    made: string;
    target: string | null;
    words: string;
    caption: string;
    replace: boolean;
}): void {
    // A file that came up while the movie rendered stays too.
    if (target) {
        copyFileSync(made, target, replace ? 0 : constants.COPYFILE_EXCL);
    }

    try {
        writeFileSync(words, `${caption}\n`, { flag: target && !replace ? "wx" : "w" });
    } catch (error) {
        // Only the movie that this export wrote: it would refuse the next try.
        if (target && !replace) {
            unlinkSync(target);
        }

        throw error;
    }
}

/** Renders the finished clip in full size and puts it with its caption into a folder. */
export async function finishClip(clip: Clip, options: ExportOptions = {}) {
    const { to, name, replace = false, channel, platform } = options;
    const signal = within(EXPORT_MS, options.signal);
    const account = channelOf(channel).accounts.find((item) => item.platform === platform);
    const atLeast = options.audience ?? account?.audience;

    if (to !== undefined && !isAbsolute(to)) {
        throw new Error(`Give the folder with its whole path, not "${to}"`);
    }

    const { caption, notes } = await writtenCaption(clip, options);
    const { title } = options;
    const called = name ?? (title === undefined ? clipName(clip).text : nameIfTitled(clip, title));
    const stem = clipIdFrom(called).slice(0, 60);
    const target = to ? join(to, `${stem}.mp4`) : null;

    // The caption goes beside the movie, so a person's own file of that name counts too.
    const taken = target && !replace ? [target, captionPathOf(target)].find((path) => existsSync(path)) : undefined;

    if (taken) {
        throw new Error(
            `${taken} is there already. Give another name, or replace it (--replace, in the REPL replace: true)`
        );
    }

    requireRecorderPart("export a clip");
    await loadFullQuality(clip.id, signal);
    const started = Date.now();
    const {
        path: made,
        loudness,
        lost,
    } = await exportClip({
        clip,
        atLeast,
        loudness: options.loudness,
        deps: { renderExport: (argv, stop) => runFaceProcess(argv, stop) },
        signal,
    });
    const renderSec = Math.round((Date.now() - started) / 100) / 10;
    // Only now: an export that was refused or failed leaves the title as it was.
    keepTitle(clip, options);
    await markChangedPlans(LIVE_POSTING, clip.id, signal);
    const movie = target ?? made;
    const words = captionPathOf(movie);

    if (to) {
        mkdirSync(to, { recursive: true });
    }

    putExport({ made, target, words, caption, replace });
    const facts = await probeVideo({ input: movie, hdr: "allow", signal });
    const rules = channel
        ? await checkMovie({ movie: made, channel: channelOf(channel), platform: platform ?? null, caption, signal })
        : null;
    return {
        movie,
        captionFile: words,
        caption,
        seconds: Math.round(facts.durationUs / 10_000) / 100,
        size: `${facts.width}x${facts.height}`,
        renderSec,
        loudness,
        ...(lost ? { lost } : {}),
        notes,
        ...(rules
            ? {
                  rules: {
                      verdict: rules.verdict,
                      open: rules.findings.filter((item) => item.status !== "ok").map((item) => item.message),
                  },
              }
            : {}),
    };
}
