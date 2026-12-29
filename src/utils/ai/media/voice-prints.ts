import { constants, copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { aiDataDir } from "@genesiscz/utils/ai/config/paths";
import {
    heardPairs,
    indexSound,
    PRINT_RATE,
    printSamples,
    printWindows,
    type SoundPrint,
    soundPrint,
} from "@genesiscz/utils/audio/sound-print";
import { sha256File } from "@genesiscz/utils/fs/disk-usage";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { readJsonFile } from "@genesiscz/utils/storage/json-file";
import { z } from "zod";
import { listOrders } from "./store";

/**
 * Every voice that a program made here is remembered by its sound. A voice has terms ("may not be published", "say that it is
 * made by AI"), and they belong to the sound and not to a file: a copy, a cut, a new encoding or music under it changes
 * the file and none of the terms. So whoever posts a file or takes it in asks which voices are heard in it.
 *
 * One file for each sound: ai/media/voices/<sha>.json
 */

const printSchema = z.object({
    version: z.literal(1),
    /** The content of the file that the voice was made as. */
    sha: z.string(),
    provider: z.string(),
    model: z.string(),
    /** The voice as its provider names it. */
    name: z.string(),
    /** What it was made for, as an order names it; null for a sound that nobody ordered. */
    scope: z.string().nullable(),
    at: z.string(),
    marks: z.string(),
    times: z.string(),
});

export interface MadeVoice {
    provider: string;
    model: string;
    name: string;
    scope: string | null;
}
export interface HeardVoice extends MadeVoice {
    sha: string;
}
interface Known extends HeardVoice {
    print: SoundPrint;
}

const voicesDir = () => aiDataDir("media", "voices");
const printPath = (sha: string) => join(voicesDir(), `${sha.slice(0, 32)}.json`);

/**
 * So many pairs at one distance are no accident. Measured 2026-12-28 with 10 voices of macOS: 300 clips and voices of people
 * (162 minutes) had 8 at the most. Of 80 copies 78 had 14 or more, and all but the ones of a short "Hello" had 18 or more.
 */
const LEAST_PAIRS = 14;

const packed = (numbers: Uint32Array) =>
    Buffer.from(numbers.buffer, numbers.byteOffset, numbers.byteLength).toString("base64");

function unpacked(text: string): Uint32Array {
    const bytes = Buffer.from(text, "base64");
    return new Uint32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
}

function save(row: z.infer<typeof printSchema>): void {
    atomicWriteFileSync(printPath(row.sha), `${SafeJSON.stringify(printSchema.parse(row))}\n`);
}

/**
 * The hash and the print of a sound have to be of the same bytes, and a file can be written again while ffmpeg reads
 * it. So both read a copy of their own, which costs nothing where the disk can clone.
 */
async function withCopyOf<T>(path: string, work: (copy: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), "gt-voice-"));

    try {
        const copy = join(dir, `sound${extname(path)}`);
        copyFileSync(path, copy, constants.COPYFILE_FICLONE);
        return await work(copy);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

/** Notes how a made voice sounds. The same file is noted once. */
export async function rememberVoice(
    { path, ...voice }: MadeVoice & { path: string },
    signal?: AbortSignal
): Promise<void> {
    await withCopyOf(path, async (copy) => {
        const sha = sha256File(copy);
        const known = readJsonFile(printPath(sha), printSchema);

        if (known) {
            // The engine notes its sound first, and the order that asked for it knows what it is for.
            if (known.scope === null && voice.scope !== null) {
                save({ ...known, scope: voice.scope });
            }

            return;
        }

        const { marks, at } = soundPrint(await printSamples(copy, signal));
        const made = { version: 1 as const, sha, ...voice, at: new Date().toISOString() };
        save({ ...made, marks: packed(marks), times: packed(at) });
    });
}

const read = new Map<string, Known>();

/** The voices that are noted, and a mark that changes when one of them is added or written again, by any process. */
function knownVoices(): { known: Known[]; revision: string } {
    const places: string[] = [];
    const names = existsSync(voicesDir()) ? readdirSync(voicesDir()).filter((name) => name.endsWith(".json")) : [];
    const known = names.flatMap((name) => {
        const path = join(voicesDir(), name);
        const { ino, size, mtimeMs } = statSync(path);
        const place = `${path}:${ino}:${size}:${mtimeMs}`;
        places.push(place);
        const saved = read.get(place);

        if (saved) {
            return [saved];
        }

        // A print that does not read is a voice that nobody would find any more, so it is no reason to go on.
        const row = readJsonFile(path, printSchema);

        if (!row) {
            return [];
        }

        const { sha, provider, model, name: voice, scope, marks, times } = row;
        const known = {
            sha,
            provider,
            model,
            name: voice,
            scope,
            print: { marks: unpacked(marks), at: unpacked(times) },
        };
        read.set(place, known);
        return [known];
    });
    return { known, revision: String(Bun.hash(places.join("\n"))) };
}

/** The voices of orders that an older version made, before anybody noted their sound. */
async function rememberOrders(signal?: AbortSignal): Promise<void> {
    for (const { ask, state, file, provider, model, scope } of listOrders()) {
        if (
            ask.kind !== "speech" ||
            state !== "ready" ||
            !file ||
            existsSync(printPath(file.sha)) ||
            !existsSync(file.path)
        ) {
            continue;
        }

        await rememberVoice({ path: file.path, provider, model, name: ask.voice ?? "", scope }, signal);
    }
}

/** A long sound is looked through in parts, so that nothing else waits for it. */
const PART = 40 * PRINT_RATE;
const OVERLAP = 4 * PRINT_RATE;
const heard = new Map<string, HeardVoice[]>();
const MOST_HEARD = 200;

/** The made voices that are heard in a file, whatever happened to them since. Empty: none that was made here. */
export async function voicesHeardIn(path: string, signal?: AbortSignal): Promise<HeardVoice[]> {
    await rememberOrders(signal);
    const { known, revision } = knownVoices();
    const { ino, size, mtimeMs, ctimeMs } = statSync(path);
    const key = [path, ino, size, mtimeMs, ctimeMs, voicesDir(), revision].join(":");
    const saved = heard.get(key);

    if (saved || known.length === 0) {
        return saved ?? [];
    }

    const found = await withCopyOf(path, async (copy) => {
        const sha = sha256File(copy);
        const matches = new Set(known.filter((voice) => voice.sha === sha));
        await printWindows(copy, { size: PART + OVERLAP, step: PART, signal }, async (samples) => {
            const index = indexSound(samples);

            for (const voice of known) {
                if (!matches.has(voice) && heardPairs(index, voice.print) >= LEAST_PAIRS) {
                    matches.add(voice);
                }
            }

            await Bun.sleep(0);
        });
        return matches;
    });

    const voices = [...found].map(({ print: _print, ...voice }) => voice);

    if (heard.size >= MOST_HEARD) {
        heard.clear();
    }

    heard.set(key, voices);
    logger.debug({ path, voices: voices.length, known: known.length }, "media: looked for made voices in a sound");
    return voices;
}
