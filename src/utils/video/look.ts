import { defaultVideoSettings } from "./defaults";
import { hasAudio, primaryVideo, readMediaFacts } from "./media-facts";
import { probeVideo } from "./probe";

/** Frames per second from dense to sparse. Each is a round number of seconds, or a half, between two pictures. */
const RATES = [4, 2, 1, 0.5, 0.2, 0.1, 0.05, 0.02, 0.01, 0.005, 0.002, 0.001];
/** A clip shorter than this is over in a few pictures at 2 a second. */
const SHORT_CLIP_SEC = 8;
/** As many pictures as an agent can look at in one go. */
const MOST_SHEETS = 8;

/** For an overview, more moments beat larger tiles: 16 are still about 1,000 pixels wide each. */
const LEAST_PER_SHEET = 16;

/** Settings that show a whole video in a few contact sheets. */
export interface SheetPlan {
    fps: number;
    framesPerImage: number;
    sheets: number;
    everySec: number;
}

/**
 * The densest rate at which the whole video fits in eight sheets, with tiles large enough to read. It is a start: an
 * agent that found the right moment asks for that range at a higher rate.
 */
export function planSheets({ durationSec, width }: { durationSec: number; width: number }): SheetPlan {
    const framesPerImage = Math.max(LEAST_PER_SHEET, defaultVideoSettings({ width }).framesPerImage);
    const sheetsAt = (fps: number) => Math.max(1, Math.ceil(Math.ceil(durationSec * fps) / framesPerImage));
    const rates = RATES.slice(durationSec < SHORT_CLIP_SEC ? 0 : 1);
    const fps = rates.find((rate) => sheetsAt(rate) <= MOST_SHEETS) ?? RATES[RATES.length - 1];
    return { fps, framesPerImage, sheets: sheetsAt(fps), everySec: 1 / fps };
}

/** What somebody needs to know about a video file before they decide how to look at it. */
export interface VideoFacts {
    path: string;
    bytes: number;
    durationSec: number;
    width: number;
    height: number;
    /** The frame rate of the movie, or null when it does not say. */
    fps: number | null;
    codec: string;
    hasSound: boolean;
    /** How to see the whole of it in a few pictures. */
    plan: SheetPlan;
}

export async function videoFacts({ input, signal }: { input: string; signal?: AbortSignal }): Promise<VideoFacts> {
    // The plan and the size are facts of an HDR movie too; only cutting its frames is refused.
    const [info, media] = await Promise.all([
        probeVideo({ input, signal, hdr: "allow" }),
        readMediaFacts({ input, signal }),
    ]);
    const durationSec = info.durationUs / 1_000_000;
    return {
        path: info.path,
        bytes: info.bytes,
        durationSec,
        width: info.displayWidth,
        height: info.displayHeight,
        fps: primaryVideo(media)?.frameRate ?? null,
        codec: info.codec,
        hasSound: hasAudio(media),
        plan: planSheets({ durationSec, width: info.displayWidth }),
    };
}

/** `0:07.5`, `38:02`, `1:02:05`. */
export function clock(seconds: number): string {
    const tenths = Math.round(seconds * 10);
    const whole = Math.floor(tenths / 10);
    const [hours, minutes, rest] = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60];
    const pad = (value: number) => String(value).padStart(2, "0");
    const fraction = tenths % 10 === 0 ? "" : `.${tenths % 10}`;
    return `${hours > 0 ? `${hours}:${pad(minutes)}` : minutes}:${pad(rest)}${fraction}`;
}

/** `1920x1080, 0:21.6, 60 fps, h264, no sound, 3.4 MB`. */
export function factsLine({
    width,
    height,
    durationSec,
    fps,
    codec,
    hasSound,
    bytes,
}: Omit<VideoFacts, "path" | "plan">) {
    return [
        `${width}x${height}`,
        clock(durationSec),
        ...(fps ? [`${Math.round(fps * 100) / 100} fps`] : []),
        codec,
        hasSound ? "with sound" : "no sound",
        `${(bytes / 1024 ** 2).toFixed(1)} MB`,
    ].join(", ");
}

/** `3 sheets, a frame each 0.5 s`. */
export function planLine({ sheets: count, everySec }: Pick<VideoFacts["plan"], "sheets" | "everySec">): string {
    return `${count} ${count === 1 ? "sheet" : "sheets"}, a frame each ${Math.round(everySec * 100) / 100} s`;
}
