import { Transcriber } from "@genesiscz/utils/ai/tasks/Transcriber";
import { pcm16, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { splitLines } from "@genesiscz/utils/fs/read-lines";
import { SafeJSON } from "@genesiscz/utils/json";
import type { z } from "zod";
import { SPEECH_RATE } from "./listen";
import type { Said, writeAnswerSchema } from "./write-down";

/**
 * The model of `write-down.ts` in its own process: `tools transcribe`'s own facade, one clip per line of stdin (base64
 * of float samples), one line of JSON per answer. It ends with its stdin.
 */

function answer(value: z.input<typeof writeAnswerSchema>): void {
    process.stdout.write(`${SafeJSON.stringify(value, { strict: true })}\n`);
}

async function main(provider: string, model: string, language: string): Promise<void> {
    // The model itself prints its warnings to stdout in places; the reader skips what is no answer.
    const transcriber = await Transcriber.create({ provider, model });

    try {
        for await (const line of splitLines(Bun.stdin.stream())) {
            const bytes = Buffer.from(line, "base64");
            const samples = new Float32Array(new Uint8Array(bytes).buffer);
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
        transcriber.dispose();
    }
}

if (import.meta.main) {
    try {
        const [provider = "", model = "", language = "auto"] = process.argv.slice(2);
        await main(provider, model, language);
        process.exit(0);
    } catch (error) {
        answer({ error: error instanceof Error ? error.message : String(error) });
        process.exit(1);
    }
}
