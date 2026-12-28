import { existsSync } from "node:fs";
import { isInteractive } from "@genesiscz/utils/cli";
import { execToolInteractive } from "@genesiscz/utils/cli/tools";
import { formatDuration } from "@genesiscz/utils/format";
import { SafeJSON } from "@genesiscz/utils/json";
import { heavyTurn } from "@genesiscz/utils/process/heavy-turn";
import * as p from "@genesiscz/utils/prompts/p";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import type { CaptionTranscript } from "./captions";
import { cleanTranscript } from "./heard-words";
import { transcriptPathFor } from "./paths";

export type WordsState = "present" | "captions" | "transcribed" | "skipped";

export interface WordsResult {
    state: WordsState;
    path: string | null;
    /** The command that would make the words, when they are missing. */
    command: string | null;
}

export function transcribeArgs(
    movie: string,
    language: string | null,
    load?: { maxLoad: number; threads: number }
): string[] {
    return [
        "transcribe",
        movie,
        "--local",
        "--format",
        "json",
        "--output",
        transcriptPathFor(movie),
        ...(language ? ["--lang", language] : []),
        ...(load ? ["--max-load", String(load.maxLoad), "--threads", String(load.threads)] : []),
    ];
}

/** A line of the log: a mark of its frame, a field of a message ("traceId: …"), or a step that went well. */
const LOG_LINE = /^[\s│◇●|]*$|^\s*[\w.]+: |^\s*(?:Transcription failed|Migration complete)\b/u;

/** Why no words came out. The program writes its log before the reason, so the last sentence is the one that counts. */
export function transcriptionFailed(printed: string): Error {
    const said = printed.split("\n").filter((line) => !LOG_LINE.test(line));
    const reason = said
        .at(-1)
        ?.replace(/^[^\p{L}\p{N}"']+/u, "")
        .trim();
    return new Error(`The transcription failed${reason ? `: ${reason}` : ""}`, { cause: printed.slice(-600) });
}

function commandText(args: readonly string[]): string {
    return ["tools", ...args.map((arg) => (/^[\w./:-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`))].join(
        " "
    );
}

/**
 * The words of a cut movie. Captions of the source are used as they are; a transcription of the sound runs only when
 * the person asked for it (`--transcribe`) or says yes in a terminal.
 */
export async function ensureWords({
    movie,
    durationSec,
    language,
    captions,
    transcribe,
    interactive = isInteractive(),
}: {
    movie: string;
    durationSec: number;
    language: string | null;
    captions: CaptionTranscript | null;
    transcribe: boolean;
    interactive?: boolean;
}): Promise<WordsResult> {
    const path = transcriptPathFor(movie);

    if (existsSync(path)) {
        return { state: "present", path, command: null };
    }

    if (captions && captions.segments.length > 0) {
        atomicWriteFileSync(path, `${SafeJSON.stringify(captions, null, 2)}\n`);
        return { state: "captions", path, command: null };
    }

    const args = transcribeArgs(movie, language);
    const missing: WordsResult = { state: "skipped", path: null, command: commandText(args) };
    let run = transcribe;

    if (!run && interactive) {
        run = await p.confirm({
            message: `No captions. Transcribe ${formatDuration(durationSec, "s", "hms")} of sound on this Mac?`,
            initialValue: false,
        });
    }

    if (!run) {
        return missing;
    }

    const result = await heavyTurn("Clips writes down the words of a clip", () => execToolInteractive(args));

    if (!result.success || !existsSync(path)) {
        throw new Error(`The transcription failed; run it again: ${missing.command}`);
    }

    cleanTranscript(movie, durationSec);
    return { state: "transcribed", path, command: null };
}
