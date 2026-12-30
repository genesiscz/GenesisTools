import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { aiDataDir } from "../config/paths";
import { LEARNED_VOICE_ID, type LearnedVoice, learnedVoiceSchema } from "./types";

const RECORD = "voice.json";

export const voicesDir = (): string => aiDataDir("voices");

/** The folder of one voice. A name that is not an id never becomes a path. */
export function voiceDir(id: string): string {
    if (!LEARNED_VOICE_ID.test(id)) {
        throw new Error(`${id} is not the id of a learned voice`);
    }

    return join(voicesDir(), id);
}

export function newVoiceId(name: string): string {
    const slug = name
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40);
    return `${slug || "voice"}-${randomBytes(3).toString("hex")}`;
}

function read(id: string): LearnedVoice {
    const raw = SafeJSON.parse(readFileSync(join(voiceDir(id), RECORD), "utf8"), { strict: true });
    const voice = learnedVoiceSchema.parse(raw);

    if (voice.id !== id) {
        throw new Error(`The folder of the voice ${id} holds the record of ${voice.id}`);
    }

    return voice;
}

/** Writes the whole folder beside its place and then moves it, so a half written voice is never listed. */
export function saveVoice(voice: LearnedVoice, files: readonly { name: string; bytes: Uint8Array }[]): void {
    const record = learnedVoiceSchema.parse(voice);
    const staged = join(voicesDir(), `.new-${record.id}`);
    mkdirSync(staged, { recursive: true, mode: 0o700 });

    try {
        for (const { name, bytes } of files) {
            writeFileSync(join(staged, name), bytes, { mode: 0o600 });
        }

        writeFileSync(join(staged, RECORD), SafeJSON.stringify(record, null, 2), { mode: 0o600 });
        renameSync(staged, voiceDir(record.id));
    } catch (error) {
        // What was learned from a voice never stays where nobody sees it.
        rmSync(staged, { recursive: true, force: true });
        throw error;
    }
}

export function listLearnedVoices(): LearnedVoice[] {
    const root = voicesDir();

    if (!existsSync(root)) {
        return [];
    }

    return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && LEARNED_VOICE_ID.test(entry.name))
        .flatMap((entry) => {
            try {
                return [read(entry.name)];
            } catch (error) {
                logger.warn({ error, id: entry.name }, "[voices] a voice folder cannot be read");
                return [];
            }
        })
        .sort((a, b) => a.learnedAt.localeCompare(b.learnedAt));
}

/** A voice that is gone is an error, never another voice. */
export function getLearnedVoice(id: string): LearnedVoice {
    if (!LEARNED_VOICE_ID.test(id) || !existsSync(join(voiceDir(id), RECORD))) {
        throw new Error(`The learned voice "${id}" is not on this Mac. No other voice is used in its place.`);
    }

    return read(id);
}
