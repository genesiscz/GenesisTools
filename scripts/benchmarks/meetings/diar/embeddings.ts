/**
 * How well speaker-embedding models keep the room people of the own meetings apart, without the diarizer: one vector
 * per room truth line of `--min-sec` or more, from the microphone channel decoded exactly as `run.ts diarize` decodes
 * it, then the separation of `separation.ts` per meeting and pooled over the meetings (pairs never cross a meeting).
 *
 *   bun scripts/benchmarks/meetings/diar/embeddings.ts --model <onnx> [--model <onnx> ...] --out <report.json>
 *       [--min-sec 1.5] [--threads 1] [--meeting <id>] [--bench <dir>] [--pieces <hypothesis>] [--rounds 200]
 *       [--truth ear|record|one-line]
 *
 * One run scores one part of the truth. The default is ear truth, which decides; a pair never mixes an ear line with
 * a record line.
 *
 * `--pieces <hypothesis>` embeds, instead of the whole line, every stretch of the line that a turn of that own-corpus
 * hypothesis covers (`run.ts diarize --corpus own --label <hypothesis>`), each of `--min-sec` or more: the speech the
 * segmentation found, cut as the grouping cuts it. Two pieces of one line never form a pair.
 *
 * The first `--model` is the control. In each of `--rounds` subsamples a meeting keeps about 80 % of its lines (a
 * line stays when the SHA-256 of the round and its number falls under 80 %), and every model's AUC on the kept lines
 * is compared with the control's, on the clips that every model could embed (`sharedClips`): the report gives the share of rounds a model wins and the 5th and 95th percentile of
 * the difference, so a difference smaller than the choice of lines shows as such.
 *
 * Every model embeds the same clip before the next clip starts, so a load from other processes falls on all models
 * alike. The first clip of each model is timed apart as its load. A model is named by its file's SHA-256 in the report.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { createSpeakerEmbedder, type SpeakerEmbedder } from "@genesiscz/utils/ai/local/runtimes/sherpa";
import { parseNonNegativeInt, parseNonNegativeNumber, parsePositiveInt } from "@genesiscz/utils/cli/parse";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { decodeTrack } from "../../../../src/meetings/lib/engine/input/RecordingInputs";
import { hypothesisDir, setBenchRoot } from "./corpus";
import { requireSameRun } from "./hypotheses";
import { TRUTH_PARTS } from "./ledger";
import { ownCorpus, ownLinesByTruth } from "./own";
import { parseRttm } from "./rttm";
import { aucOf, eerOf, type PersonVector, pairScores, roundAucs, type Separation, separationOf } from "./separation";

const RATE = 16000;

const { values: args } = parseArgs({
    args: process.argv.slice(2),
    options: {
        model: { type: "string", multiple: true },
        out: { type: "string" },
        "min-sec": { type: "string", default: "1.5" },
        threads: { type: "string", default: "1" },
        meeting: { type: "string", multiple: true },
        bench: { type: "string" },
        pieces: { type: "string" },
        rounds: { type: "string", default: "200" },
        truth: { type: "string", default: "ear" },
    },
});

if (args.bench) {
    setBenchRoot(args.bench);
}

interface ModelRun {
    readonly name: string;
    readonly file: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly embedder: SpeakerEmbedder;
    dim: number;
    loadMs: number;
    embedMs: number;
    audioSec: number;
    unavailable: number;
    readonly meetings: Array<{ id: string; separation: Separation; sharedClips: number; against?: Against }>;
    readonly pooled: { same: number[]; different: number[] };
}

/** A model's AUC against the control's over the subsample rounds of one meeting. */
interface Against {
    readonly rounds: number;
    readonly wins: number;
    readonly meanDiff: number;
    readonly p05: number;
    readonly p95: number;
}

function quantile(sorted: readonly number[], q: number): number {
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))]!;
}

function kept(round: number, line: number): boolean {
    return createHash("sha256").update(`${round}:${line}`).digest()[0]! < 0.8 * 256;
}

/** The pieces of each line that a hypothesis turn covers, each of `minSec` or more. */
function piecesOf(
    { id, audio }: { id: string; audio: string },
    label: string,
    lines: ReadonlyArray<{ line: number; fromSec: number; toSec: number }>
): Map<number, Array<{ fromSec: number; toSec: number }>> {
    const dir = hypothesisDir({ tool: label, corpus: ownCorpus.id, split: "test" });
    const file = join(dir, `${id}.rttm`);
    if (!existsSync(file)) {
        throw new Error(`No hypothesis ${file}`);
    }

    requireSameRun({ dir, item: id, audio });

    const turns = parseRttm(readFileSync(file, "utf8")).get(id) ?? [];
    return new Map(
        lines.map((line) => [
            line.line,
            turns
                .map((turn) => ({ fromSec: Math.max(turn.start, line.fromSec), toSec: Math.min(turn.end, line.toSec) }))
                .filter((piece) => piece.toSec - piece.fromSec >= minSec),
        ])
    );
}

function commit(): string {
    const git = (argv: string[]) =>
        Bun.spawnSync(["git", ...argv], { stderr: "pipe" })
            .stdout.toString()
            .trim();
    const head = git(["rev-parse", "--short=10", "HEAD"]);
    return git(["status", "--porcelain", "--untracked-files=no"]) ? `${head}+dirty` : head;
}

const files = args.model ?? [];
if (!files.length || !args.out) {
    throw new Error("Usage: embeddings.ts --model <onnx> [--model <onnx> ...] --out <report.json>");
}

const truthPart = TRUTH_PARTS.find((part) => part === args.truth);
if (!truthPart) {
    throw new Error(`--truth must be one of: ${TRUTH_PARTS.join(", ")}`);
}

const minSec = parseNonNegativeNumber(args["min-sec"], "--min-sec");
const threads = parsePositiveInt("--threads")(args.threads);
const rounds = parseNonNegativeInt(args.rounds, "--rounds");
const models: ModelRun[] = [];
for (const file of files) {
    models.push({
        name: basename(file, ".onnx"),
        file,
        sha256: await sha256FileAsync(file),
        bytes: statSync(file).size,
        embedder: createSpeakerEmbedder({ modelFile: file, threads }),
        dim: 0,
        loadMs: 0,
        embedMs: 0,
        audioSec: 0,
        unavailable: 0,
        meetings: [],
        pooled: { same: [], different: [] },
    });
}

let warmed = false;
const items = (await ownCorpus.items("test")).filter((item) => !args.meeting || args.meeting.includes(item.id));
for (const item of items) {
    const sha256 = await sha256FileAsync(item.audio);
    const { pcm, sampleCount } = await decodeTrack({
        piece: { sha256, sourceMeetingId: item.id, path: item.audio, offsetMs: 0 },
        seat: "mic",
        channel: 0,
    });
    const lines = ownLinesByTruth(item.id)[truthPart].filter((line) => line.toSec - line.fromSec >= minSec);
    const pieces = args.pieces ? piecesOf(item, args.pieces, lines) : undefined;
    const clips = lines.flatMap((line) =>
        (pieces?.get(line.line) ?? [line]).map((span) => ({
            person: line.person,
            line: line.line,
            samples: pcm.copySamples({
                fromSample: Math.max(0, Math.round(span.fromSec * RATE)),
                toSample: Math.min(sampleCount, Math.round(span.toSec * RATE)),
            }),
        }))
    );
    if (!warmed && clips[0]) {
        for (const model of models) {
            const started = performance.now();
            model.embedder.embed(clips[0].samples);
            model.loadMs = Math.round(performance.now() - started);
        }

        warmed = true;
    }

    const vectors = new Map<ModelRun, PersonVector[]>(models.map((model) => [model, []]));
    for (const [number, clip] of clips.entries()) {
        for (const model of models) {
            const started = performance.now();
            const result = model.embedder.embed(clip.samples);
            model.embedMs += performance.now() - started;
            model.audioSec += clip.samples.length / RATE;
            if ("unavailable" in result) {
                model.unavailable++;
                continue;
            }

            model.dim = result.embedding.length;
            vectors.get(model)!.push({ person: clip.person, line: clip.line, clip: number, vector: result.embedding });
        }
    }

    const compared = roundAucs({ vectors: models.map((model) => vectors.get(model)!), rounds, keeps: kept });
    const control = compared.aucs[0]!;
    for (const [n, model] of models.entries()) {
        const held = vectors.get(model)!;
        const separation = separationOf(held);
        const scores = pairScores(held);
        model.pooled.same.push(...scores.same);
        model.pooled.different.push(...scores.different);
        const diffs = compared.aucs[n]!.flatMap((auc, round) =>
            auc === null || control[round] === null ? [] : [auc - control[round]!]
        ).sort((a, b) => a - b);
        const against: Against | undefined = diffs.length
            ? {
                  rounds: diffs.length,
                  wins: diffs.filter((diff) => diff > 0).length,
                  meanDiff: diffs.reduce((sum, diff) => sum + diff, 0) / diffs.length,
                  p05: quantile(diffs, 0.05),
                  p95: quantile(diffs, 0.95),
              }
            : undefined;
        model.meetings.push({ id: item.id, separation, sharedClips: compared.clips, ...(against ? { against } : {}) });
        const fixed = (value: number | null) => (value === null ? "-" : value.toFixed(3));
        out.log.info(
            `${item.id} ${model.name}: AUC ${fixed(separation.auc)}, EER ${fixed(separation.eer)}, against control ${against ? `wins ${against.wins}/${against.rounds} diff ${against.meanDiff.toFixed(3)} [${against.p05.toFixed(3)}, ${against.p95.toFixed(3)}]` : "-"} on ${compared.clips} shared clips, vectors ${SafeJSON.stringify(separation.vectors)}, within ${Object.entries(
                separation.within
            )
                .map(([person, value]) => `${person} ${fixed(value)}`)
                .join(" ")}, between ${Object.entries(separation.between)
                .map(([pair, value]) => `${pair} ${fixed(value)}`)
                .join(" ")}`
        );
    }
}

const report = {
    commit: commit(),
    ranAt: new Date().toISOString(),
    truth: truthPart,
    minSec,
    threads,
    pieces: args.pieces ?? null,
    rounds,
    control: models[0]?.name,
    rule: "one vector per room truth line (with pieces: per stretch of it a hypothesis turn covers; two vectors of one line never pair); AUC = share of (same-person pair, different-person pair) comparisons with the same-person cosine higher, ties half; pairs only inside one meeting",
    models: models.map((model) => ({
        name: model.name,
        sha256: model.sha256,
        bytes: model.bytes,
        dim: model.dim,
        loadMs: model.loadMs,
        embedMs: Math.round(model.embedMs),
        audioSec: Math.round(model.audioSec * 10) / 10,
        msPerAudioSec: model.audioSec ? model.embedMs / model.audioSec : null,
        unavailable: model.unavailable,
        pooled: {
            samePairs: model.pooled.same.length,
            differentPairs: model.pooled.different.length,
            auc: aucOf(model.pooled.same, model.pooled.different),
            eer: eerOf(model.pooled.same, model.pooled.different),
        },
        meetings: model.meetings,
    })),
};
await Bun.write(args.out, SafeJSON.stringify(report, null, 1));
for (const model of report.models) {
    out.log.info(
        `${model.name}: dim ${model.dim}, ${(model.bytes / 2 ** 20).toFixed(1)} MiB, load ${model.loadMs} ms, ${model.msPerAudioSec?.toFixed(2)} ms per audio s, pooled AUC ${model.pooled.auc?.toFixed(3)} EER ${model.pooled.eer?.toFixed(3)}`
    );
}
