import { realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { env } from "@genesiscz/utils/env";
import { sha256File } from "@genesiscz/utils/fs/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { packageStoreDir } from "@genesiscz/utils/package-store";
import { z } from "zod";
import type { VerifiedPcm } from "../signal/VerifiedPcm";
import { type Detection, type Diarizer, detectLimitMs, type TurnRequest } from "./Diarizer";
import { globalLocalVoices, globalRule } from "./GlobalVoices";
import { NOT_HEARD } from "./KeptDetections";
import {
    answerLimits,
    frameModelDigest,
    groupingMethod,
    linksWindows,
    sampleLimit,
    segments,
    settings,
} from "./native-protocol";
import { recordingGrid } from "./RecordingTurns";
import { capturedTurns, type TurnResult } from "./turns";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const receipt = z.object({
    segments,
    grouping: groupingMethod,
    origin: z.number().int().nonnegative(),
    nativeDigest: digest,
    clipped: z.number().int().nonnegative().max(answerLimits.turns),
    frames: z
        .object({
            runtime: z.string().min(1),
            calls: z.number().int().nonnegative().optional(),
            encodedSamples: z.number().int().nonnegative().optional(),
            warnings: z
                .array(z.object({ fromSample: z.number().int().nonnegative(), toSample: z.number().int().positive() }))
                .max(answerLimits.warnings),
        })
        .optional(),
    voices: z
        .array(
            z.object({
                speaker: z.number().int().nonnegative(),
                vector: z.array(z.number()).min(1).max(4096),
                seconds: z.number().nonnegative(),
            })
        )
        .max(64)
        .optional(),
    version: z.string().min(1),
    embeddingDigest: digest,
    segmentationDigest: digest,
    pcmDigest: digest,
});
type NativeRequest = Omit<TurnRequest, "lines">;

export function nativeSegments(pcm: VerifiedPcm, raw: unknown): TurnResult {
    const parsed = segments.safeParse(raw);
    if (!parsed.success) {
        return { kind: "unavailable", reason: "invalid native turns" };
    }

    const { fromSample, sampleRate, pcmDigest } = pcm.address;
    if (!parsed.data.length) {
        return { kind: "empty", reason: "silence", pcmDigest, turns: [] };
    }

    const lines = parsed.data.map(({ start, end, speaker }) => ({
        fromSample: fromSample + Math.round(start * sampleRate),
        toSample: fromSample + Math.round(end * sampleRate),
        group: String(speaker),
    }));
    return capturedTurns({ pcm, lines });
}

function modelPath(file: string) {
    const actual = realpathSync(file);
    const stat = statSync(actual);
    if (!stat.isFile() || !actual.endsWith(".onnx") || !stat.size || stat.size > 128 * 1024 * 1024) {
        throw new Error("Unsupported model asset");
    }

    return actual;
}

function readOnlyPolicy(segmentation: string, embedding: string, frameCheck: boolean) {
    const root = resolve(import.meta.dir, "../../../../../");
    const quote = (file: string) => SafeJSON.stringify(realpathSync(file));
    const packages = frameCheck
        ? ["onnxruntime-common", "onnxruntime-node"]
              .map((pkg) => {
                  const dir = join(realpathSync(packageStoreDir()), "node_modules", pkg);
                  if (realpathSync(dir) !== dir) {
                      throw new Error("Unexpected runtime package location");
                  }
                  return `(subpath ${quote(dir)})`;
              })
              .join(" ")
        : "";
    return `(version 1)
        (allow default)
        (deny network*) (deny process-fork) (deny file-write*)
        (allow file-write* (literal "/dev/null"))
        (deny file-read-data)
        (allow file-read-data (vnode-type DIRECTORY)
            (subpath "/usr") (subpath "/System") (subpath "/Library") (subpath "/dev") (subpath "/private/etc")
            ${packages}
            (literal ${quote(process.execPath)}) (literal ${quote(segmentation)}) (literal ${quote(embedding)})
            (subpath ${quote(join(root, "src"))}) (subpath ${quote(join(root, "node_modules"))})
            (literal ${quote(join(root, "package.json"))}) (literal ${quote(join(root, "tsconfig.json"))}))`;
}

/** One bounded, independently decoded 16 kHz route per process. Never call the model provisioning helper. */
export class SherpaDiarizer implements Diarizer {
    readonly id: string = "sherpa";
    readonly needsProjection = true;
    protected readonly grouping: z.infer<typeof groupingMethod> = "native";

    async detect({
        pcm,
        models,
        signal,
        timeoutMs,
        capture,
        kept,
        heardOnly,
        seat,
        bounds,
    }: NativeRequest): Promise<Detection> {
        if (signal?.aborted) {
            return { kind: "cancelled", reason: "aborted" };
        }

        if (
            process.platform !== "darwin" ||
            pcm.address.sampleRate !== 16000 ||
            pcm.address.toSample - pcm.address.fromSample > sampleLimit(this.grouping) ||
            !Number.isSafeInteger(timeoutMs) ||
            timeoutMs <= 0 ||
            timeoutMs > Math.max(300_000, detectLimitMs(sampleLimit(this.grouping) / 16000))
        ) {
            return { kind: "unavailable", reason: "unsupported route, sandbox or budget" };
        }

        const deadline = performance.now() + timeoutMs;
        let stage = "missing local models";
        try {
            const segmentation = modelPath(models.segmentation);
            const embedding = modelPath(models.embedding);
            const expectedEmbedding = sha256File(embedding);
            const expectedSegmentation = sha256File(segmentation);
            const frameCheck = linksWindows(this.grouping);
            const maxVoices = this.grouping === "global" ? bounds?.maxVoices : undefined;
            if (frameCheck && expectedSegmentation !== frameModelDigest) {
                return { kind: "unavailable", reason: "incompatible frame model" };
            }
            const key = {
                address: pcm.address,
                backend: this.id,
                embeddingDigest: expectedEmbedding,
                segmentationDigest: expectedSegmentation,
                maxVoices,
                seat,
            };
            if (capture) {
                stage = "incompatible recording capture";
                return capture.lookup(key);
            }
            const known = await kept?.find(key);
            if (known) {
                return known;
            }

            if (heardOnly) {
                return { kind: "unavailable", reason: NOT_HEARD };
            }

            stage = frameCheck ? "frame runtime or native worker unavailable" : "native worker unavailable";
            const proc = Bun.spawn(
                [
                    "/usr/bin/sandbox-exec",
                    "-p",
                    readOnlyPolicy(segmentation, embedding, frameCheck),
                    process.execPath,
                    "--no-install",
                    "--no-env-file",
                    join(import.meta.dir, "sherpa-worker.ts"),
                    String(process.pid),
                    String(Math.max(1, Math.round(deadline - performance.now()))),
                    segmentation,
                    embedding,
                    this.grouping,
                    String(pcm.address.fromSample),
                    ...(maxVoices === undefined ? [] : [String(maxVoices)]),
                ],
                {
                    cwd: import.meta.dir,
                    env: {
                        HOME: "/var/empty",
                        ...(frameCheck ? { GENESIS_TOOLS_HOME: env.tools.getHome() } : {}),
                        TMPDIR: "/var/empty",
                        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
                        OMP_NUM_THREADS: "1",
                    },
                    stdin: pcm.copySamples(),
                    stdout: "pipe",
                    stderr: "ignore",
                }
            );
            const stop = () => proc.kill("SIGKILL");
            signal?.addEventListener("abort", stop, { once: true });
            const timer = setTimeout(stop, Math.max(1, deadline - performance.now()));
            try {
                const [exit, wire] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
                const usage = proc.resourceUsage();
                const child = {
                    pid: proc.pid,
                    exit,
                    cpuMicros: usage ? Number(usage.cpuTime.total) : undefined,
                    maxRSS: usage?.maxRSS,
                };
                if (signal?.aborted || performance.now() >= deadline) {
                    return { kind: "cancelled", reason: signal?.aborted ? "aborted" : "deadline", child };
                }

                if (exit !== 0 || !wire || wire.length > answerLimits.bytes) {
                    return { kind: "unavailable", reason: stage, child };
                }

                stage = "invalid worker response";
                const result = receipt.safeParse(SafeJSON.parse(wire, { strict: true }));
                if (
                    !result.success ||
                    result.data.pcmDigest !== pcm.address.pcmDigest ||
                    result.data.grouping !== this.grouping ||
                    result.data.origin !== pcm.address.fromSample ||
                    Boolean(result.data.frames) !== frameCheck ||
                    result.data.embeddingDigest !== expectedEmbedding ||
                    result.data.segmentationDigest !== expectedSegmentation
                ) {
                    return { kind: "unavailable", reason: stage, child };
                }

                const { segments, nativeDigest, version, embeddingDigest, segmentationDigest, frames, voices } =
                    result.data;
                const origin = pcm.address.fromSample;
                let end = 0;
                const overlapWarnings = frames?.warnings.map((span) => {
                    if (
                        span.fromSample < end ||
                        span.fromSample >= span.toSample ||
                        origin + span.toSample > pcm.address.toSample
                    ) {
                        throw new Error("Invalid frame clock");
                    }
                    end = span.toSample;
                    return Object.freeze({ fromSample: origin + span.fromSample, toSample: origin + span.toSample });
                });
                const found: Detection = {
                    ...nativeSegments(pcm, segments),
                    ...(result.data.clipped ? { clippedEnds: result.data.clipped } : {}),
                    ...(overlapWarnings ? { overlapWarnings: Object.freeze(overlapWarnings) } : {}),
                    ...(voices
                        ? {
                              voices: voices.map((voice) => ({
                                  group: String(voice.speaker),
                                  vector: voice.vector,
                                  seconds: voice.seconds,
                              })),
                          }
                        : {}),
                    runtime: {
                        backend: this.id,
                        nativeDigest,
                        version,
                        embeddingDigest,
                        segmentationDigest,
                        settings: {
                            ...(linksWindows(this.grouping)
                                ? {
                                      recordingGrid,
                                      globalRule,
                                      globalLocalVoices,
                                      maxVoices,
                                      origin,
                                      calls: frames?.calls,
                                      encodedSamples: frames?.encodedSamples,
                                  }
                                : settings),
                            ...(frames ? { frameRuntime: frames.runtime } : {}),
                        },
                    },
                    child,
                };
                await kept?.keep(key, found);
                return found;
            } finally {
                clearTimeout(timer);
                signal?.removeEventListener("abort", stop);
                if (proc.exitCode === null && proc.signalCode === null) {
                    stop();
                    await proc.exited;
                }
            }
        } catch (error) {
            return { kind: "unavailable", reason: error instanceof Error ? `${stage} (${error.name})` : stage };
        }
    }
}

export function sherpaTurns(request: NativeRequest) {
    return new SherpaDiarizer().detect(request);
}
