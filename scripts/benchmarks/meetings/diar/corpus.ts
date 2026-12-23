/**
 * The corpus table and the local data layout of the diarization benchmark. The root is BENCH,
 * `genesisToolsDir("benchmarks", "meetings")` unless a command passes `--bench <dir>`. Nothing under it is in the
 * repository: audio, references with real names and hypotheses stay on this Mac.
 *
 *   BENCH/corpora/<corpus>/audio/<item>.wav
 *   BENCH/corpora/<corpus>/reference/<split>/<item>.rttm
 *   BENCH/corpora/<corpus>/uem/<item>.uem
 *   BENCH/hypotheses/<diarizer or tool>/<corpus>/<split>/<item>.rttm (+ <item>.json, run.json)
 *   BENCH/own/<meeting id>/mic.wav, lines.json
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { freeDiskSpace } from "@genesiscz/utils/fs/disk-usage";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { amiSdm } from "./ami";
import { ownCorpus } from "./own";
import type { Corpus, CorpusSplit } from "./types";

let root: string | undefined;

/** Points BENCH at another folder, for a run whose GENESIS_TOOLS_HOME is a scratch copy. */
export function setBenchRoot(dir: string): void {
    root = dir;
}

export function benchRoot(): string {
    return root ?? genesisToolsDir("benchmarks", "meetings");
}

export function benchPath(...segments: string[]): string {
    return join(benchRoot(), ...segments);
}

export function hypothesisDir(input: { tool: string; corpus: string; split: CorpusSplit }): string {
    return benchPath("hypotheses", input.tool, input.corpus, input.split);
}

/** Bytes free for this user on the volume that holds BENCH. */
export function freeBytes(): number {
    mkdirSync(benchRoot(), { recursive: true, mode: 0o700 });
    return freeDiskSpace(benchRoot()).available;
}

/** The corpus table. A function, because the corpus modules import the path helpers above. */
export function corpora(): Readonly<Record<string, Corpus>> {
    return { "ami-sdm": amiSdm, own: ownCorpus };
}

export function corpusOf(id: string | undefined): Corpus {
    const table = corpora();
    const corpus = id && Object.hasOwn(table, id) ? table[id] : undefined;
    if (!corpus) {
        throw new Error(`--corpus must be one of: ${Object.keys(table).join(", ")}`);
    }

    return corpus;
}

/** The corpus of a DER. The own meetings hold only the lines somebody named, so silence there is no reference. */
export function derCorpusOf(id: string | undefined): Corpus {
    const corpus = corpusOf(id);
    if (corpus.id === ownCorpus.id) {
        throw new Error(
            "The own corpus has truth on single lines only, so it has no DER: score it with `run.ts lines`."
        );
    }

    return corpus;
}
