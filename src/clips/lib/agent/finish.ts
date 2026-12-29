import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { requireRecorderPart, runFaceProcess } from "@app/recorder/lib/library";
import { probeVideo } from "@genesiscz/utils/video/probe";
import type { Audience } from "../audience/levels";
import { type ClipChannel, readChannels } from "../channels";
import { checkMovie } from "../check-clip";
import type { Clip } from "../clip";
import { clipName } from "../clip-name";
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
export async function captionOf(clip: Clip, { title, channel, platform }: CaptionOptions = {}) {
    if (title !== undefined) {
        savePostChoice(clip.movie, { title });
    }

    const { caption, notes } = await postCaption({ clip, channel: channelOf(channel), platform: platform ?? null });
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

/** Renders the finished clip in full size and puts it with its caption into a folder. */
export async function finishClip(clip: Clip, options: ExportOptions = {}) {
    const { to, name, replace = false, channel, platform } = options;
    const signal = within(EXPORT_MS, options.signal);
    const account = channelOf(channel).accounts.find((item) => item.platform === platform);
    const atLeast = options.audience ?? account?.audience;

    if (to !== undefined && !isAbsolute(to)) {
        throw new Error(`Give the folder with its whole path, not "${to}"`);
    }

    const { caption, notes } = await captionOf(clip, options);
    const stem = clipIdFrom(name ?? clipName(clip).text).slice(0, 60);
    const target = to ? join(to, `${stem}.mp4`) : null;

    if (target && existsSync(target) && !replace) {
        throw new Error(`${target} is there already. Give another name, or replace: true`);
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
    await markChangedPlans(LIVE_POSTING, clip.id, signal);
    const movie = target ?? made;
    const words = movie.replace(/\.mp4$/, ".txt");

    if (target && to) {
        mkdirSync(to, { recursive: true });
        copyFileSync(made, target);
    }

    writeFileSync(words, `${caption}\n`);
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
