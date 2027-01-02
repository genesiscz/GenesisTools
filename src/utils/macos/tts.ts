import { existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rememberVoice } from "@genesiscz/utils/ai/media/voice-prints";
import { withOwnTimes } from "@genesiscz/utils/ai/media/word-times";
import type { SpokenWord } from "@genesiscz/utils/ai/types";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { Storage } from "@genesiscz/utils/storage/storage.ts";
import { z } from "zod";
import { genesisAppLauncherPath, installedAppAccepts } from "./genesis-app";
import { detectLanguage } from "./nlp";

const storage = new Storage("say");

// ============================================
// Types
// ============================================

export interface VoiceInfo {
    name: string;
    locale: string; // "cs_CZ", "en_US"
    lang: string; // "cs", "en"
    sample: string;
}

export interface SpeakOptions {
    /** Override voice (skips language detection) */
    voice?: string;
    /** Normalized rate on a 0..2 scale (1 = default cadence). See AI Synthesizer for mapping. */
    rate?: number;
    /** Volume 0.0 - 1.0, default: 1 */
    volume?: number;
    /** Block until done, default: false */
    wait?: boolean;
}

/**
 * Normalize volume: if <= 1, treat as 0.0–1.0 range.
 * If > 1, treat as percentage (e.g. 50 → 0.5).
 * Clamps result to [0, 1].
 */
export function normalizeVolume(v: number): number {
    const normalized = v > 1 ? v / 100 : v;
    return Math.max(0, Math.min(1, normalized));
}

// ============================================
// Voice Map (dynamic, cached)
// ============================================

let cachedVoiceMap: Map<string, VoiceInfo> | null = null;

/**
 * Parse `say -v ?` output into a map of lang -> VoiceInfo.
 * Each line looks like: "Zuzana              cs_CZ    # Dobrý den, jmenuji se Zuzana."
 * Returns a map keyed by language code (first voice per language wins).
 */
export async function getVoiceMap(): Promise<Map<string, VoiceInfo>> {
    if (cachedVoiceMap) {
        return cachedVoiceMap;
    }

    // Try storage cache first (voices rarely change)
    const cached = await storage.getCacheFile<Array<[string, VoiceInfo]>>("voice-map.json", "7 days");

    if (cached) {
        cachedVoiceMap = new Map(cached);
        return cachedVoiceMap;
    }

    const proc = Bun.spawn(["say", "-v", "?"], { stdout: "pipe", stderr: "ignore" });
    const output = await new Response(proc.stdout).text();
    await proc.exited;

    const map = new Map<string, VoiceInfo>();
    const lines = output.split("\n").filter(Boolean);

    for (const line of lines) {
        // Format: "Name                locale   # Sample text"
        const match = line.match(/^(\S+)\s+(\S+)\s+#\s*(.*)$/);

        if (!match) {
            continue;
        }

        const [, name, locale, sample] = match;
        const lang = locale.split("_")[0];

        // First voice per language wins (they're listed in preference order)
        if (!map.has(lang)) {
            map.set(lang, { name, locale, lang, sample });
        }
    }

    // Persist to cache
    await storage.putCacheFile("voice-map.json", Array.from(map.entries()), "7 days");
    cachedVoiceMap = map;
    return map;
}

// ============================================
// Core TTS
// ============================================

/**
 * Pure macOS TTS pass-through. Speaks `text` via the local provider with the
 * caller-supplied options. Profile / mute / app resolution live at the CLI layer
 * (`src/say/lib/speak.ts:speakWithProfile`); this primitive intentionally has no
 * `SayConfig` knowledge so it can be reused by non-CLI callers.
 *
 * Dynamic facade import avoids a load-time cycle: `AIMacOSTextToSpeechProvider`
 * imports `renderToBuffer` / `listVoicesStructured` from this file.
 */
export async function speak(text: string, options?: SpeakOptions): Promise<void> {
    const volume = options?.volume != null ? normalizeVolume(options.volume) : undefined;
    const { ai } = await import("@genesiscz/utils/ai/tasks/facade");
    await ai.speak(text, {
        provider: "local",
        voice: options?.voice,
        rate: options?.rate,
        volume,
        wait: options?.wait,
    });
}

export interface PlayAudioOptions {
    /** Playback volume 0.0-1.0 (passed to `afplay -v`). */
    volume?: number;
    /** Block until playback finishes. */
    wait?: boolean;
    /** Delete the file after playback. */
    cleanup?: boolean;
}

/**
 * Play an audio file via macOS `afplay`. Used by both the macOS TTS path
 * (volume-attenuated AIFF) and the xAI TTS path (mp3/wav from the API).
 */
export async function playAudioFile(path: string, options?: PlayAudioOptions): Promise<void> {
    const args = ["afplay"];

    if (options?.volume != null) {
        args.push("-v", String(options.volume));
    }

    args.push(path);

    const proc = Bun.spawn(args, { stdout: "ignore", stderr: "ignore" });

    const finalize = (): void => {
        if (options?.cleanup) {
            cleanupTmpFile(path);
        }
    };

    if (options?.wait) {
        await proc.exited;
        finalize();
    } else {
        proc.exited.then(finalize);
    }
}

/**
 * Render text to an audio buffer using macOS `say -o`. Returns AIFF bytes.
 * Used by AIMacosProvider.synthesize() so the macOS path goes through the
 * same AITextToSpeechProvider interface as cloud providers.
 */
export async function renderToBuffer(text: string, options?: { voice?: string; rate?: number }): Promise<Buffer> {
    const tmpFile = soundFile();
    const args = ["say"];

    let voiceName = options?.voice ?? null;

    if (!voiceName) {
        voiceName = await detectVoiceForText(text);
    }

    if (voiceName) {
        args.push("-v", voiceName);
    }

    if (options?.rate) {
        args.push("-r", String(options.rate));
    }

    args.push("-o", tmpFile, text);

    const proc = Bun.spawn(args, { stdout: "ignore", stderr: "ignore" });
    await proc.exited;

    if (!existsSync(tmpFile)) {
        throw new Error("macOS `say` failed to produce output file");
    }

    return takeSound(tmpFile, voiceName);
}

const soundFile = () =>
    join(tmpdir(), `genesis-say-render-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.aiff`);

async function takeSound(path: string, voice: string | null): Promise<Buffer> {
    try {
        // Its licence goes with its sound, into whatever file it is put later.
        await rememberVoice({ path, provider: "macos", model: "system", name: voice ?? "", scope: null }).catch(
            (error) => logger.warn({ error }, "macOS say: the sound of this voice could not be noted")
        );
        return Buffer.from(await Bun.file(path).arrayBuffer());
    } finally {
        cleanupTmpFile(path);
    }
}

const SPEAK_FILE_DEADLINE_MS = 60_000;
const spokenSchema = z.object({
    words: z.array(z.object({ word: z.string(), start: z.number(), end: z.number() })).min(1),
});

/**
 * The same sound as `renderToBuffer`, with the time of each word, from the face `--speak-file` of GenesisTools.app. Null
 * when the installed app cannot do it, and for a text with speech commands ("[[slnc 300]]"), which only `say` reads.
 */
export async function renderWithWords(
    text: string,
    { voice, face = speakFileFace() }: { voice?: string; face?: readonly string[] | null } = {}
): Promise<{ audio: Buffer; words: SpokenWord[] } | null> {
    const name = voice ?? (await detectVoiceForText(text));

    if (!face || !name || text.includes("[[")) {
        return null;
    }

    const path = soundFile();
    let said: string;
    let exitCode: number;

    try {
        const proc = Bun.spawn([...face, "--voice", name, "--text", text, "--into", path], {
            stdout: "pipe",
            stderr: "ignore",
            timeout: SPEAK_FILE_DEADLINE_MS,
        });
        said = await new Response(proc.stdout).text();
        exitCode = await proc.exited;
    } catch (error) {
        // A rebuild moves the installed app away for a moment. `say` still speaks, without the times.
        logger.warn({ error, voice: name }, "macOS voice: the app did not start, so there are no word times");
        cleanupTmpFile(path);
        return null;
    }

    const words = exitCode === 0 && existsSync(path) ? wordsIn(said) : null;

    if (!words) {
        logger.warn({ voice: name, exitCode, said: said.slice(0, 300) }, "macOS voice: no word times");
        cleanupTmpFile(path);
        return null;
    }

    return { audio: await takeSound(path, name), words };
}

function wordsIn(said: string): SpokenWord[] | null {
    try {
        return withOwnTimes(spokenSchema.parse(SafeJSON.parse(said, { strict: true })).words);
    } catch (error) {
        logger.debug({ error }, "macOS voice: the answer of the app holds no words");
        return null;
    }
}

function speakFileFace(): string[] | null {
    const launcher = genesisAppLauncherPath();
    return installedAppAccepts("speak-file") === true && existsSync(launcher) ? [launcher, "--speak-file"] : null;
}

async function detectVoiceForText(text: string): Promise<string | null> {
    try {
        const result = await detectLanguage(text);
        const voiceMap = await getVoiceMap();
        const voice = voiceMap.get(result.language);
        return voice?.name ?? null;
    } catch {
        return null;
    }
}

function cleanupTmpFile(path: string): void {
    try {
        if (existsSync(path)) {
            unlinkSync(path);
        }
    } catch {
        // Best-effort cleanup
    }
}

// ============================================
// List voices
// ============================================

/** List available voices on this system (raw lines from `say -v ?`) */
export async function listVoices(): Promise<string[]> {
    const proc = Bun.spawn(["say", "-v", "?"], { stdout: "pipe", stderr: "ignore" });
    const output = await new Response(proc.stdout).text();
    await proc.exited;
    return output.split("\n").filter(Boolean);
}

/** "Eddy (English (US)) en_US    # Hello!": a name can hold spaces, so the language is what ends it. */
export function voicesInList(lines: readonly string[]): VoiceInfo[] {
    const voices = lines.flatMap((line) => {
        const [, name, locale, sample] = line.match(/^(\S.*?)\s+([a-z]{2,3}_\w+)\s+#\s*(.*)$/) ?? [];
        return name && locale ? [{ name, locale, lang: locale.split("_")[0], sample: sample ?? "" }] : [];
    });
    // macOS lists some twice, and `say -v` takes only the name.
    return [...new Map(voices.map((voice) => [voice.name, voice])).values()];
}

/** Every voice that is installed. `getVoiceMap` has one for each language. */
export async function listVoicesStructured(): Promise<VoiceInfo[]> {
    return voicesInList(await listVoices());
}
