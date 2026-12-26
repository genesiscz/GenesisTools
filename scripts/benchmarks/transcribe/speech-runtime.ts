/**
 * What it costs to write speech down with the local Whisper model, by how its ONNX session is started. One fresh
 * process per arm and per run, in turns, through the provider that the app uses. The text of each clip is the check
 * value: an arm that changes one word is reported, never averaged away.
 *
 *     bun scripts/benchmarks/transcribe/speech-runtime.ts --sound <file> [--from 600] [--clips 6] [--runs 3]
 *         [--language cs] [--arms default,app,threads-4] [--out <folder>]
 *
 * CPU is the whole child: load and clips. `default` is ONNX Runtime's own choice on the CPU, `app` is what the app does
 * today: the GPU on a Mac with Apple silicon.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { TransformersJsRuntime } from "@genesiscz/utils/ai/local/runtimes/transformers-js";
import { AILocalProvider } from "@genesiscz/utils/ai/providers/AILocalProvider";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { importStorePackage } from "@genesiscz/utils/package-store";

const NO_SPIN = { "session.intra_op.allow_spinning": "0", "session.inter_op.allow_spinning": "0" };

interface Arm {
    device?: string;
    /** `keep` leaves the options and the device of the app alone. */
    session?: Record<string, unknown> | "keep";
}

const ARMS: Readonly<Record<string, Arm>> = {
    default: {},
    app: { session: "keep" },
    "no-spin": { session: { extra: NO_SPIN } },
    ...Object.fromEntries(
        [2, 4, 6, 8, 10, 12].flatMap((threads) => [
            [`threads-${threads}`, { session: { intraOpNumThreads: threads, extra: NO_SPIN } }],
            [`spin-${threads}`, { session: { intraOpNumThreads: threads } }],
        ])
    ),
    webgpu: { device: "webgpu", session: { extra: NO_SPIN } },
    coreml: { device: "coreml", session: { extra: NO_SPIN } },
};

const MODEL = "onnx-community/whisper-large-v3-turbo";
const CLIP_SEC = 28;

interface Measured {
    arm: string;
    cpuSec: number;
    loadCpuSec: number;
    wallSec: number;
    texts: string[];
}

async function child(name: string, folder: string, clips: number, language: string): Promise<void> {
    const arm = ARMS[name]!;
    const { pipeline } =
        await importStorePackage<typeof import("@huggingface/transformers")>("@huggingface/transformers");
    const runtime = new TransformersJsRuntime({
        localFilesOnly: true,
        loader: async (task, model, options) => {
            const { session_options: app, ...rest } = options as { session_options?: Record<string, unknown> };
            const { extra: _extra, intraOpNumThreads: _threads, ...needed } = app ?? {};
            const session_options = arm.session === "keep" ? app : { ...needed, ...arm.session };
            const pipe = await pipeline(task as "automatic-speech-recognition", model, {
                ...rest,
                ...(arm.session === "keep" ? {} : { device: (arm.device ?? "cpu") as "cpu" }),
                session_options,
            });
            return pipe as unknown as Awaited<ReturnType<TransformersJsRuntime["getPipeline"]>>;
        },
    });
    const provider = new AILocalProvider({ runtime });
    const begun = performance.now();
    const texts: string[] = [];
    let loadCpuSec = 0;

    for (let clip = 0; clip < clips; clip++) {
        const sound = Buffer.from(await Bun.file(join(folder, `clip-${clip}.wav`)).arrayBuffer());
        const { text } = await provider.transcribe(sound, { language, model: MODEL });
        texts.push(text.trim());

        if (clip === 0) {
            const { user, system } = process.cpuUsage();
            loadCpuSec = (user + system) / 1e6;
        }
    }

    const { user, system } = process.cpuUsage();
    const measured: Measured = {
        arm: name,
        cpuSec: (user + system) / 1e6,
        loadCpuSec,
        wallSec: (performance.now() - begun) / 1000,
        texts,
    };
    writeFileSync(join(folder, `answer-${process.pid}.json`), SafeJSON.stringify(measured, { strict: true }));
    process.exit(0);
}

const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const words = (text: string) =>
    text
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean);

/** Words of `a` and `b` that differ, by the longest common subsequence. */
function changedWords(a: string[], b: string[]): number {
    let row = new Array<number>(b.length + 1).fill(0);

    for (const word of a) {
        const next = [0];
        for (const [index, other] of b.entries()) {
            next.push(word === other ? row[index]! + 1 : Math.max(row[index + 1]!, next[index]!));
        }

        row = next;
    }

    return Math.max(a.length, b.length) - row[b.length]!;
}

async function main(): Promise<void> {
    const { values } = parseArgs({
        options: {
            sound: { type: "string" },
            from: { type: "string", default: "600" },
            clips: { type: "string", default: "6" },
            runs: { type: "string", default: "3" },
            language: { type: "string", default: "cs" },
            arms: { type: "string", default: "default,app" },
            out: { type: "string" },
            child: { type: "string" },
        },
    });
    const clips = Number(values.clips);

    if (!values.out) {
        throw new Error("give --out <folder>: it holds the clips and the texts, so choose a private one");
    }

    if (values.child) {
        return child(values.child, values.out, clips, values.language);
    }

    const { sound } = values;
    if (!sound) {
        throw new Error("give --sound <file>");
    }

    const names = values.arms.split(",");
    const unknown = names.find((name) => !ARMS[name]);
    if (unknown) {
        throw new Error(`no arm "${unknown}"; the arms are ${Object.keys(ARMS).join(", ")}`);
    }

    mkdirSync(values.out, { recursive: true, mode: 0o700 });
    for (let clip = 0; clip < clips; clip++) {
        const at = Number(values.from) + clip * CLIP_SEC * 4;
        const cut = ["-ss", String(at), "-t", String(CLIP_SEC), "-i", sound, "-ac", "1", "-ar", "16000"];
        const done = Bun.spawnSync(["ffmpeg", "-y", "-v", "error", ...cut, join(values.out, `clip-${clip}.wav`)]);
        if (!done.success) {
            throw new Error(done.stderr.toString());
        }
    }

    const measured: Measured[] = [];
    for (let run = 0; run < Number(values.runs); run++) {
        for (const name of run % 2 ? names.toReversed() : names) {
            const args = [
                "--child",
                name,
                "--out",
                values.out,
                "--clips",
                String(clips),
                "--language",
                values.language,
            ];
            const proc = Bun.spawn([process.execPath, import.meta.path, ...args], {
                env: env.getProcessEnv(),
                stdout: "ignore",
                stderr: "pipe",
            });
            const [code, problems] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
            const answer = Bun.file(join(values.out, `answer-${proc.pid}.json`));
            if (code !== 0 || !(await answer.exists())) {
                out.println(`${name}: failed (exit ${code}) ${problems.trim().slice(-300)}`);
                continue;
            }

            measured.push(SafeJSON.parse(await answer.text(), { strict: true }) as Measured);
        }
    }

    const reference = measured.find((one) => one.arm === names[0])?.texts ?? [];
    const rows = names.flatMap((name) => {
        const own = measured.filter((one) => one.arm === name);
        const changed = own.map((one) =>
            one.texts.reduce((sum, text, clip) => sum + changedWords(words(reference[clip] ?? ""), words(text)), 0)
        );
        return own.length === 0
            ? []
            : [
                  {
                      arm: name,
                      runs: own.length,
                      cpuSec: median(own.map((one) => one.cpuSec)),
                      clipCpuSec: median(own.map((one) => (one.cpuSec - one.loadCpuSec) / Math.max(1, clips - 1))),
                      wallSec: median(own.map((one) => one.wallSec)),
                      changedWords: Math.max(...changed),
                      sameText: own.every((one) => one.texts.every((text, clip) => text === reference[clip])),
                  },
              ];
    });
    const spoken = reference.reduce((sum, text) => sum + words(text).length, 0);
    out.println(
        `${clips} clips of ${CLIP_SEC} s, ${spoken} words, ${cpus().length} cores, load ${loadavg()[0]?.toFixed(0)}`
    );
    for (const row of rows) {
        out.println(
            `${row.arm.padEnd(12)} cpu ${row.cpuSec.toFixed(1)} s, per clip ${row.clipCpuSec.toFixed(1)} s, wall ${row.wallSec.toFixed(1)} s, ` +
                `${row.sameText ? "same text" : `${row.changedWords} words differ from ${names[0]}`} (${row.runs} runs)`
        );
    }

    out.result(SafeJSON.stringify({ clips, words: spoken, load: loadavg(), rows }));
}

if (import.meta.main) {
    await main();
}
