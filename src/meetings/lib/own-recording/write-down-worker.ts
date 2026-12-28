import { ModelManager } from "@genesiscz/utils/ai/ModelManager";
import { AILocalProvider } from "@genesiscz/utils/ai/providers/AILocalProvider";
import { Transcriber } from "@genesiscz/utils/ai/tasks/Transcriber";
import { taskModelDefault } from "@genesiscz/utils/ai/tasks/task-models";
import { pcm16, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { splitLines } from "@genesiscz/utils/fs/read-lines";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { TRANSPORT_ERROR_CODES } from "@genesiscz/utils/net/transport-codes";
import type { z } from "zod";
import type { LanguageShares } from "./language";
import { SPEECH_RATE } from "./listen";
import { ASKS_LANGUAGES, LOCAL_PROVIDER, type Said, type writeAnswerSchema } from "./write-down";

/**
 * The model of `write-down.ts` in its own process: `tools transcribe`'s own facade, one clip per line of stdin (its
 * language, then the float samples as base64), one line of JSON per answer. It ends with its stdin.
 */

function answer(value: z.input<typeof writeAnswerSchema>): void {
    process.stdout.write(`${SafeJSON.stringify(value, { strict: true })}\n`);
}

const { log } = logger.scoped("meetings-own-words");

type LocalEar = Pick<AILocalProvider, "languages" | "dispose">;

/** Hears languages with the model that writes; for a provider on a server, with the local one when this Mac has it. */
export class LanguageEar {
    private local?: LocalEar;

    constructor(
        private readonly provider: string,
        private readonly model: string,
        private readonly openLocal: () => LocalEar = () => new AILocalProvider()
    ) {}

    /** Empty when this Mac cannot tell: the words are written down also without it. */
    async languages(samples: Float32Array): Promise<LanguageShares> {
        try {
            const model = this.provider === LOCAL_PROVIDER ? this.model : await installedModel();

            if (!model) {
                return {};
            }

            this.local ??= this.openLocal();
            const shares = await this.local.languages(samples, model);
            return Object.fromEntries(shares.slice(0, 5).map(({ language, confidence }) => [language, confidence]));
        } catch (error) {
            log.warn({ error }, "the language of the sound is not known");
            return {};
        }
    }

    /** Frees its model before the writer loads its own. */
    close(): void {
        this.local?.dispose();
        this.local = undefined;
    }
}

async function installedModel(): Promise<string | undefined> {
    const model = taskModelDefault(LOCAL_PROVIDER, "transcribe");
    const models = new ModelManager();
    await models.resolveTransformersCache();
    return model && models.isDownloaded(model) ? model : undefined;
}

/** The request got no answer. The code can be on a cause: the libraries wrap what `fetch` throws. */
function isOffline(error: unknown): boolean {
    for (let at = error; at instanceof Error; at = at.cause) {
        if ("code" in at && typeof at.code === "string" && TRANSPORT_ERROR_CODES.has(at.code)) {
            return true;
        }
    }

    return false;
}

async function main(provider: string, model: string): Promise<void> {
    // The model itself prints its warnings to stdout in places; the reader skips what is no answer.
    const transcriber = await Transcriber.create({ provider, model });
    const ear = new LanguageEar(provider, model);

    try {
        for await (const line of splitLines(Bun.stdin.stream())) {
            const [language = "", sound = ""] = line.split(" ");
            const bytes = Buffer.from(sound, "base64");
            const samples = new Float32Array(new Uint8Array(bytes).buffer);

            if (language === ASKS_LANGUAGES) {
                answer({ languages: await ear.languages(samples) });
                continue;
            }

            ear.close();
            const seconds = samples.length / SPEECH_RATE;
            const { text, segments } = await transcriber.transcribe(wavOfPcm16(pcm16([samples]), SPEECH_RATE), {
                ...(language === "auto" ? {} : { language }),
            });
            // A model leaves the end of its last segment open, and a provider without segments gives one text.
            const said = segments?.length ? segments : [{ text, start: 0, end: seconds }];
            answer({
                said: said.map(
                    ({ text: words, start, end }): Said => ({
                        text: words.trim(),
                        fromSec: Math.min(start ?? 0, seconds),
                        toSec: Math.min(end ?? seconds, seconds),
                    })
                ),
            });
        }
    } finally {
        ear.close();
        transcriber.dispose();
    }
}

if (import.meta.main) {
    try {
        const [provider = "", model = ""] = process.argv.slice(2);
        await main(provider, model);
        process.exit(0);
    } catch (error) {
        answer({ error: error instanceof Error ? error.message : String(error), offline: isOffline(error) });
        process.exit(1);
    }
}
