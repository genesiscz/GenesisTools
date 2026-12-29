import { existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { movieBehind } from "../clip";
import type { Span } from "./cover";
import { yourSoundPath } from "./your-sounds";

/**
 * Sounds that are made of the clip's own sound, or cut to the length of a word: his word backwards, a scream that is
 * softer. They lie beside the movie and go with the clip. A proposal names the file, and it is made when somebody takes
 * the proposal or looks at it.
 */

const FOLDER = "takes";
const RATE = "48000";
/** A hard edge clicks. */
const FADE_SEC = 0.012;

const KINDS = {
    backwards: "areverse",
    // Deep enough that the melody of the voice stays and no word can be understood.
    underwater: "lowpass=f=260,lowpass=f=260,lowpass=f=260,vibrato=f=5:d=0.5,volume=2",
    softer: "lowpass=f=3000,volume=0.3",
    own: "anull",
} as const;
export type TakeKind = keyof typeof KINDS;

interface Take {
    kind: TakeKind;
    movie: string;
    span: Span;
    /** The name of a sound of the person (your-sounds.ts), which is cut to the length of the span. */
    file?: string;
}

const ms = (seconds: number) => Math.round(seconds * 1000);

/** The name says all that is needed to make the file. */
export function takePath({ kind, movie, span, file }: Take): string {
    const own = file ? `-${file.replaceAll("/", " ")}` : "";
    return join(dirname(movie), FOLDER, `${kind}-${ms(span.fromSec)}-${ms(span.toSec)}${own}.wav`);
}

const NAME = /^(backwards|underwater|softer|own)-(\d+)-(\d+)(?:-(.+))?\.wav$/u;

function takeIn(path: string): { kind: TakeKind; span: Span; file: string | null } | null {
    const found = basename(dirname(path)) === FOLDER ? NAME.exec(basename(path)) : null;

    if (!found) {
        return null;
    }

    const [, kind, from, to, file] = found;
    return {
        // The pattern lets only these names through.
        kind: kind as TakeKind,
        span: { fromSec: Number(from) / 1000, toSec: Number(to) / 1000 },
        file: file ? yourSoundPath(file) : null,
    };
}

/** How long a take plays, from its name; null for a sound that is none. */
export function takeSeconds(path: string): number | null {
    const take = takeIn(path);
    return take && take.span.toSec - take.span.fromSec;
}

/** A sound of the person that was brought again under the same name is newer than what was cut from it. */
const isOutdated = (made: string, sound: string | null) => {
    const kept = sound ? statSync(sound, { throwIfNoEntry: false }) : undefined;
    return kept !== undefined && kept.mtimeMs > statSync(made).mtimeMs;
};

/** Makes the takes that these operations play and that are not there yet, or are of an older sound. */
export async function ensureTakes(ops: readonly EditOp[], movie: string, signal?: AbortSignal): Promise<void> {
    const source = movieBehind(movie);

    for (const op of ops) {
        const take = op.op === "voiceover" && op.file ? takeIn(op.file) : null;

        if (op.op !== "voiceover" || !op.file || !take || (existsSync(op.file) && !isOutdated(op.file, take.file))) {
            continue;
        }

        const { kind, span, file } = take;
        const length = span.toSec - span.fromSec;
        const input =
            kind === "own" && file
                ? ["-t", String(length), "-i", file]
                : ["-ss", String(span.fromSec), "-t", String(length), "-i", source];
        const edges = `afade=t=in:d=${FADE_SEC},afade=t=out:st=${Math.max(0, length - FADE_SEC)}:d=${FADE_SEC}`;
        const part = `${op.file}.${process.pid}.part.wav`;
        mkdirSync(dirname(op.file), { recursive: true });
        await runVideoCommand({
            command: [
                ...["ffmpeg", "-v", "error", "-nostdin", "-y", ...input, "-vn", "-map", "0:a:0"],
                ...["-af", `${KINDS[kind]},${edges}`, "-ac", "1", "-ar", RATE, "-c:a", "pcm_s16le", part],
            ],
            signal,
        });
        renameSync(part, op.file);
    }
}
