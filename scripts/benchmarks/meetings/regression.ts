// Private harness. Only the scorer opens archives. No manifest-supplied code,
// source path, names, credentials or user settings enter an inference child.
import assert from "node:assert/strict";
import { constants, cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import { removeRecursive } from "@genesiscz/utils/fs/remove";
import { createGit } from "@genesiscz/utils/git";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { CHILD_DEADLINE_WATCHDOG } from "@genesiscz/utils/process/child-deadline";
import { flushProfilerFile, profiler } from "@genesiscz/utils/profile";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { z } from "zod";
import {
    compareObservations,
    driverFor,
    exercise,
    phases,
    type Trace,
} from "../../../src/meetings/lib/testing/behavior-driver";
import { ordinary } from "../../../src/meetings/lib/testing/scenarios";
import {
    assertFreshReceipts,
    freezeInventory,
    guardInputs,
    inspectInventory,
    priorControl,
    readJson,
    writeReceipt,
    writeReceipts,
} from "./regression-inputs";
import { archiveComparison, mutationChecks, scoreSynthetic } from "./regression-score";

const root = resolve(import.meta.dir, "../../..");
const binding = z.enum(["legacy", "guarded", "automatic", "three-pass"]);
const arm = z.object({ name: z.string().min(1), binding }).strict();
const manifest = z
    .object({ version: z.literal(1), fixture: z.literal("ordinary-v1"), arms: z.array(arm).min(2).max(4) })
    .strict();
const base = {
    version: 1,
    fixture: "ordinary-v1",
    arms: [
        { name: "A", binding: "legacy" },
        { name: "B", binding: "legacy" },
    ],
};

async function executeFixture(mode: z.infer<typeof binding>) {
    const stages: number[] = [];
    const scope = profiler.scope("meetings-suggest");
    const total = scope.start("harness-total");
    let checkpoint = scope.start("harness-checkpoint");
    const trace = await exercise(
        {
            run: (scenario, sink) =>
                scope.measureAsync("harness", () =>
                    driverFor(mode).run(scenario, (phase, row) => {
                        stages.push(checkpoint());
                        checkpoint = scope.start("harness-checkpoint");
                        sink(phase, row);
                    })
                ),
        },
        ordinary
    );
    const elapsedMs = total();
    flushProfilerFile();
    const usage = process.resourceUsage();
    const stageMs = Object.fromEntries(phases.map((key, i) => [key, stages[i]]));
    return {
        trace,
        elapsedMs,
        stageMs,
        cpuMicros: usage.userCPUTime + usage.systemCPUTime,
        maxRSS: usage.maxRSS,
    };
}

/** Only installed, fixed local assets enter the sandbox. Never expose the user home or a package installer. */
async function stageModels(scratch: string) {
    const { EMBEDDING_MODEL, SEGMENTATION_MODEL, DIARIZE_MODEL_DIR } = await import(
        "@genesiscz/utils/ai/local/runtimes/sherpa/models"
    );
    const store = join(scratch, "store");
    for (const file of [EMBEDDING_MODEL.file, SEGMENTATION_MODEL.file]) {
        const target = genesisToolsDirIn(
            store,
            "transcribe",
            "models",
            "diarization",
            file.slice(DIARIZE_MODEL_DIR.length + 1)
        );
        assert.equal(realpathSync(file), file);
        cpSync(file, target, { mode: constants.COPYFILE_FICLONE });
        assert.equal(await sha256FileAsync(target), await sha256FileAsync(file));
    }
}

function policy(scratch: string, media?: string) {
    // macOS paths are canonicalized before they are handed to sandbox-exec.
    const quote = (s: string) => SafeJSON.stringify(realpathSync(s));
    const probe = media && Bun.which("ffprobe", { PATH: resolve(media, "..") });
    const reads = ["src", "scripts", "node_modules"].map((d) => `(subpath ${quote(join(root, d))})`).join(" ");
    return `(version 1)
 (allow default)
 (deny network*)
 (deny file-write*)
 (allow file-write* (subpath ${quote(scratch)}) (literal "/dev/null"))
 ${media ? `(deny process-exec) (allow process-exec (literal ${quote(CHILD_DEADLINE_WATCHDOG)}) (literal ${quote(process.execPath)}) (literal ${quote(media)}) ${probe ? `(literal ${quote(probe)})` : ""})` : "(deny process-fork)"}
 (deny file-write* (subpath ${SafeJSON.stringify(join(scratch, "store/.genesis-tools/rm"))})
                   (subpath ${SafeJSON.stringify(join(scratch, "store/.genesis-tools/metrics"))})
                   (subpath ${SafeJSON.stringify(join(scratch, "store/.genesis-tools/bin"))}))
 (deny file-read-data (subpath "/Users") (subpath "/Volumes") (subpath "/private/tmp") (subpath "/private/var/folders"))
 (allow file-read-data (vnode-type DIRECTORY) (subpath "/usr") (subpath "/System") (subpath "/Library") (subpath "/dev") (subpath "/private/etc"))
 (allow file-read-data (subpath ${quote(scratch)}) (literal ${quote(process.execPath)}) ${reads}
   (literal ${quote(join(root, "package.json"))}) (literal ${quote(join(root, "tsconfig.json"))}))`;
}

async function isolated<T>({
    timeout = 30000,
    checkMutations = false,
    acoustics = false,
    capture,
    variant,
    seatDrill,
    history,
    mode = "legacy",
    folder,
    read,
}: {
    folder?: string;
    acoustics?: boolean;
    capture?: string;
    variant?: string;
    seatDrill?: boolean;
    history?: string;
    read: (scratch: string, pin?: string) => T;
    timeout?: number;
    checkMutations?: boolean;
    mode?: z.infer<typeof binding>;
}) {
    if (process.platform !== "darwin") {
        throw new Error("unavailable: macOS isolation required");
    }
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "meeting-replay-")));
    try {
        let pin: string | undefined;
        let media: string | undefined;
        if (folder) {
            const { stageCase } = await import("./whole-meeting");
            pin = stageCase(folder, scratch, history);
            mkdirSync(join(scratch, "store"), { mode: 0o700 });
            if (acoustics || history) {
                await stageModels(scratch);
            }
            if (acoustics) {
                const { replayTurns } = await import("./replay-turns");
                await replayTurns(scratch, capture);
            }
            media = Bun.which("ffmpeg") ?? undefined;
            assert.ok(media, "A local media decoder is required");
        }
        const proc = Bun.spawn(
            [
                "/usr/bin/sandbox-exec",
                "-p",
                policy(scratch, media),
                process.execPath,
                "--no-env-file",
                import.meta.path,
                folder ? "whole-worker" : checkMutations ? "mutants" : "worker",
                mode,
                ...(seatDrill ? ["--seat-drill"] : []),
                ...(variant !== undefined ? ["--variant", variant] : []),
            ],
            {
                cwd: root,
                env: {
                    ...(media ? { PATH: resolve(media, "..") } : {}),
                    HOME: scratch,
                    TMPDIR: scratch,
                    GENESIS_TOOLS_HOME: join(scratch, "store"),
                    TZ: "UTC",
                    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
                    PROFILE: "meetings-suggest",
                },
                stdin: "ignore",
                stdout: "ignore",
                stderr: "pipe",
            }
        );
        let expired = false;
        const timer = setTimeout(() => {
            expired = true;
            proc.kill("SIGKILL");
        }, timeout);
        const err = new Response(proc.stderr).text();
        const exit = await proc.exited.finally(() => clearTimeout(timer));
        if (expired) {
            throw new Error("worker timed out");
        }
        if (exit !== 0) {
            if (folder) {
                const frames = (await err)
                    .split("\n")
                    .filter((line) => /\/whole-meeting\.ts:\d+:\d+\)?$/.test(line))
                    .map((line) => line.match(/whole-meeting\.ts:\d+:\d+/)?.[0]);
                throw new Error(`Isolated ${mode} replay failed (${exit}). ${frames.join(", ")}`);
            }
            throw new Error(`isolated worker failed (${exit}): ${(await err).slice(-1200)}`);
        }
        return read(scratch, pin);
    } finally {
        removeRecursive(scratch);
    }
}

function child(options: { timeout?: number; checkMutations?: boolean; mode?: z.infer<typeof binding> } = {}) {
    return isolated({
        ...options,
        read(scratch) {
            const files = readdirSync(scratch, { recursive: true, encoding: "utf8" }).sort();
            const allowed =
                /^store\/\.genesis-tools\/(?:behavior-[a-f0-9-]+(?:\/[\w-]+(?:\/(?:decisions\.ndjson|meeting\.json|source-copy(?:\/(?:clock|meeting|evidence)\.json)?))?)?|logs(?:\/[.\w-]+)?|rm(?:\/disk-reserve\.bin(?:\.\d+\.tmp)?)?)$/;
            const unexpected = files.filter(
                (f) => !allowed.test(f) && !["store", "store/.genesis-tools", "result.json"].includes(f)
            );
            if (unexpected.length) {
                throw new Error(`unexpected worker write: ${unexpected.slice(0, 8).join(",")}`);
            }
            const result = readJson(join(scratch, "result.json"));
            const metrics = z
                .object({
                    trace: z.record(z.string(), z.unknown()),
                    elapsedMs: z.number(),
                    stageMs: z.record(z.string(), z.number()),
                    cpuMicros: z.number(),
                    maxRSS: z.number(),
                    mutations: z.string().array().optional(),
                })
                .parse(result);
            for (const phase of phases) {
                const row = z
                    .object({
                        lines: z.array(z.object({ key: z.object({ line: z.number() }) })),
                        samples: z.array(z.unknown()),
                        receipts: z.array(z.unknown()),
                    })
                    .parse(metrics.trace[phase]);
                assert.equal(row.lines.length, 2);
            }
            return { ...metrics, trace: metrics.trace as Trace, files };
        },
    });
}

// The ordinary-v1 control has two sole occupants and no measured energy.
// E4 permits only candidate names on those lines. The first direct decision
// still wins. Everything except these exact changes is compared to the pin.
function guardedControl(control: Trace) {
    const expected = structuredClone(control);
    for (const phase of phases) {
        if (phase === "before") {
            continue;
        }
        const row = expected[phase];
        assert.deepEqual(
            row.lines.map((l) => l.name),
            ["Alex Elm", "Robin Vale"]
        );
        assert.equal(row.questions.length, 0);
        for (const [i, name] of ["Alex Elm", "Robin Vale"].entries()) {
            const line = row.lines[i]!;
            assert.equal(line.key.line, i);
            assert.equal(line.reviewOnly, false);
            assert.deepEqual(line.choices, []);
            line.choices = [name];
            line.reviewOnly = true;
            if (phase !== "decided" || i !== 0) {
                assert.equal(line.disposition, "supported");
                line.name = `[${name}]`;
                line.disposition = "guess";
                line.polishName = null;
            }
            const id = `i${3 + i}`;
            row.questions.push({ id, choices: [name], targets: [`i${i + 1}`], state: "suggested" });
            row.items.push({ id, kind: "question", state: "suggested", token: null });
        }
    }
    return expected;
}

async function compare(input: unknown, prior?: string) {
    const { fixture, arms } = manifest.parse(input);
    if (new Set(arms.map((a) => a.name)).size !== arms.length) {
        throw new Error("duplicate arm");
    }
    if (arms[0]?.binding !== "legacy") {
        throw new Error("first arm must be legacy");
    }
    const revision = await createGit({ cwd: root }).getSha("HEAD");
    const hash = async (p: string) => sha256FileAsync(join(root, p));
    const sources = () =>
        Promise.all(
            ["suggest-run", "suggest", "testing/behavior-driver", "testing/scenarios"].map((name) =>
                hash(`src/meetings/lib/${name}.ts`)
            )
        );
    const pin = {
        revision,
        bun: Bun.version,
        executable: await sha256FileAsync(process.execPath),
        dependencies: await hash("bun.lock"),
        sources: await sources(),
        models: "none",
        fixture,
        input: sha256Json(ordinary),
        library: "empty",
        history: guardInputs({ target: { family: fixture, sha256: sha256Json(ordinary), cutoff: 0 }, history: [] }),
    };
    let control: Trace | undefined;
    if (prior) {
        const frozen = priorControl.parse(readJson(prior));
        for (const [field, value] of Object.entries(frozen.pin)) {
            assert.equal(Reflect.get(pin, field), value, `incompatible ${field}`);
        }
        assert.ok(
            frozen.runs.every((r) => !r.differences.length && r.semanticHash === sha256Json(frozen.control)),
            "invalid control"
        );
        control = frozen.control as Trace;
    }
    const runs = [];
    for (const a of [...arms, ...arms.toReversed()]) {
        const { trace, ...measurements } = await child({ mode: a.binding });
        control ??= trace;
        const baseline = control;
        assert.deepEqual(
            baseline.reopened.lines.map((l) => l.name),
            ["Alex Elm", "Robin Vale"]
        );
        assert.deepEqual(
            baseline.decided.lines.map((l) => l.disposition),
            ["confirmed", "supported"]
        );
        const observed = phases.flatMap((phase) =>
            compareObservations({ before: baseline[phase], after: trace[phase], phase })
        );
        const expected = a.binding === "legacy" ? baseline : guardedControl(baseline);
        const differences = phases.flatMap((phase) =>
            compareObservations({ before: expected[phase], after: trace[phase], phase })
        );
        const pre = scoreSynthetic(trace.reopened);
        const post = scoreSynthetic(trace.decided);
        assert.equal(pre.denominator, scoreSynthetic(control.reopened).denominator);
        assert.equal(post.denominator, pre.denominator);
        assert.deepEqual(trace.preview.samples, trace.before.samples);
        assert.deepEqual(trace.undone.lines, trace.saved.lines);
        runs.push({ arm: a, ...measurements, pre, post, observed, differences, semanticHash: sha256Json(trace) });
    }
    // Every child loads the live checkout, so an edit between two launches would go unmeasured.
    assert.deepEqual(await sources(), pin.sources, "a pinned source changed during the runs");
    return { pin, control, changedBinding: [...new Set(arms.map((a) => a.binding))], runs };
}
async function main() {
    const { positionals, values } = parseArgs({
        allowPositionals: true,
        options: {
            inventory: { type: "string" },
            journal: { type: "string" },
            answers: { type: "string" },
            audit: { type: "string" },
            arm: { type: "string", multiple: true },
            acoustics: { type: "boolean" },
            "seat-drill": { type: "boolean" },
            variant: { type: "string" },
            capture: { type: "string" },
            history: { type: "string" },
            baseline: { type: "string" },
            out: { type: "string" },
            case: { type: "string" },
            manifest: { type: "string" },
        },
    });
    const need = (name: Exclude<keyof typeof values, "arm" | "acoustics" | "seat-drill">) => {
        const arg = values[name];
        if (!arg) {
            throw new Error(`missing --${name}`);
        }
        return arg;
    };
    if (values.variant !== undefined && !["whole", "whole-worker"].includes(positionals[0] ?? "")) {
        throw new Error("A variant requires a whole recording");
    }
    switch (positionals[0]) {
        case "whole": {
            const runs = [];
            const folder = realpathSync(need("case"));
            const output = need("out");
            // A replay takes minutes, and a taken path must not fail it at the end.
            assertFreshReceipts(values.audit ? [values.audit, output] : [output]);
            const { auditArm, scoreAudit } = await import("./whole-score");
            const audit: z.infer<typeof auditArm>[] = [];
            const modes = values.arm ? binding.array().min(1).max(4).parse(values.arm) : binding.options;
            if (new Set(modes).size !== modes.length || (values.answers && modes.length !== 4)) {
                throw new Error("Use unique arms and all four controls for adjudication");
            }
            if ((values.acoustics || values.capture) && !modes.some((m) => m === "automatic" || m === "three-pass")) {
                throw new Error("Acoustics and a capture need the automatic or three-pass arm");
            }
            if (
                values["seat-drill"] &&
                (modes.length !== 1 || modes[0] !== "automatic" || !values.capture || values.answers || values.history)
            ) {
                throw new Error("Seat rehearsal requires one unscored automatic arm and a pinned recording capture");
            }
            if (
                values.variant !== undefined &&
                (modes.length !== 1 ||
                    modes[0] !== "automatic" ||
                    !values.capture ||
                    values.answers ||
                    values["seat-drill"])
            ) {
                throw new Error("A variant needs one unscored automatic replay with --capture");
            }
            for (const mode of modes) {
                const report = await isolated({
                    folder,
                    mode,
                    timeout: values.acoustics ? 720000 : 240000,
                    acoustics:
                        (values.acoustics || !!values.capture) && (mode === "automatic" || mode === "three-pass"),
                    capture: values.capture,
                    variant: values.variant,
                    seatDrill: values["seat-drill"],
                    history: values.history,
                    read(scratch, pin) {
                        const row = z
                            .object({
                                input: z.literal(pin!),
                                mode: z.literal(mode),
                                sourceLines: z.number().int().positive(),
                                seconds: z.number().positive(),
                                missingPitch: z.boolean(),
                            })
                            .passthrough()
                            .parse(readJson(join(scratch, "result.json")));
                        assert.ok(!row.missingPitch, "Pitch unavailable on copied media");
                        if ((values.acoustics || values.capture) && (mode === "automatic" || mode === "three-pass")) {
                            const proof = z
                                .object({
                                    tracks: z.array(z.unknown()).min(1),
                                    unavailable: z.array(z.string()).length(0),
                                    sourceRows: z.number().int().positive(),
                                    selections: z.string().length(64),
                                })
                                .safeParse(row.acoustic);
                            assert.ok(proof.success, "Missing or incomplete recording evidence in an acoustic trial");
                        }
                        const { observations, ...summary } = row;
                        audit.push(auditArm.parse({ mode, input: pin, observations, rosterSize: row.rosterSize }));
                        return summary;
                    },
                });
                runs.push(report);
            }
            assert.equal(new Set(runs.map((r) => r.input)).size, 1);
            const summary = {
                version: 1,
                runs,
                ...(values.answers ? { adjudication: scoreAudit(audit, readJson(values.answers)) } : {}),
            };
            writeReceipts([
                ...(values.audit ? [{ file: values.audit, report: audit }] : []),
                { file: output, report: summary },
            ]);
            return summary;
        }
        case "references": {
            const { historicalReferences } = await import("./whole-references");
            const grades = historicalReferences({
                folder: realpathSync(need("case")),
                journalFile: resolve(need("journal")),
                // `stageCase` refuses a path that is not its own real path, a symlink included, so only resolve it.
                history: values.history === undefined ? undefined : resolve(values.history),
            });
            writeReceipt(need("out"), grades);
            return {
                input: grades.input,
                listen: grades.listen.length,
                window: grades.window.length,
                grouped: grades.grouped.length,
                excluded: grades.excluded,
                unmapped: grades.unmapped,
            };
        }
        case "adjudicate": {
            const { scoreAudit } = await import("./whole-score");
            const summary = scoreAudit(readJson(need("audit")), readJson(need("answers")));
            writeReceipt(need("out"), summary);
            return summary;
        }
        case "whole-worker": {
            const scratch = homedir();
            assert.ok(scratch.startsWith("/private/") && scratch.split("/").at(-1)?.startsWith("meeting-replay-"));
            const { replayWhole } = await import("./whole-meeting");
            writeReceipt(
                join(scratch, "result.json"),
                await replayWhole(scratch, binding.parse(positionals[1]), values["seat-drill"], values.variant)
            );
            return;
        }
        case "placement": {
            const { comparePlacement } = await import("./placement");
            const report = await comparePlacement(readJson(need("manifest")));
            writeReceipt(need("out"), report);
            return report;
        }
        case "probe": {
            const { compareAcoustics } = await import("./regression-probe");
            const { DIARIZE_MODEL_DIR, EMBEDDING_MODEL, SEGMENTATION_MODEL } = await import(
                "@genesiscz/utils/ai/local/runtimes/sherpa/models"
            );
            const report = await compareAcoustics({
                embedding: EMBEDDING_MODEL.file,
                segmentation: SEGMENTATION_MODEL.file,
                wespeaker: join(DIARIZE_MODEL_DIR, "wespeaker_en_voxceleb_resnet34_LM.onnx"),
            });
            writeReceipt(need("out"), report);
            assert.ok(report.repeatable, "unstable acoustic control");
            return report.arms.map(({ name, kind, keptSamples, contaminatedSamples }) => ({
                name,
                kind,
                keptSamples,
                contaminatedSamples,
            }));
        }
        case "inspect": {
            const { files, ...summary } = await inspectInventory(need("inventory"));
            return { ...summary, total: files.length, unique: new Set(files.map((x) => x.sha256)).size };
        }
        case "freeze":
            return freezeInventory({ input: need("inventory"), family: need("case"), destination: need("out") });
        case "archive": {
            const result = await archiveComparison(need("manifest"), values.answers);
            if (values.out) {
                writeReceipt(values.out, result);
            }
            return result;
        }
        case "mutants":
        case "worker": {
            if (!homedir().startsWith("/private/") || !homedir().split("/").at(-1)?.startsWith("meeting-replay-")) {
                throw new Error("worker needs a private home");
            }
            const mutations = positionals[0] === "mutants" ? await mutationChecks() : undefined;
            writeReceipt(join(homedir(), "result.json"), {
                ...(await executeFixture(binding.parse(positionals[1]))),
                mutations,
            });
            return;
        }
        case "self-test": {
            assert.throws(() => manifest.parse({ ...base, arms: [base.arms[0], { name: "B", binding: "missing" }] }));
            await assert.rejects(child({ timeout: 1 }), /timed out/);
            const { mutations } = await child({ checkMutations: true });
            assert.equal(mutations?.length, 7);
            const report = await compare(base);
            assert.ok(report.runs.every((r) => !r.differences.length));
            return {
                mutations,
                order: report.runs.map((r) => r.arm.name),
                missingBackend: "refused",
                timeout: "refused",
            };
        }
        case "compare": {
            const report = await compare(readJson(need("manifest")), values.baseline);
            writeReceipt(need("out"), report);
            if (report.runs.some((run) => run.differences.length)) {
                throw new Error("unexpected differences");
            }
            return { repeats: report.runs.length, hash: report.runs[0]?.semanticHash };
        }
        default:
            throw new Error("use inspect, freeze, archive, whole, adjudicate, placement, probe, compare or self-test");
    }
}
const result = await main();
if (result) {
    out.print(`${SafeJSON.stringify(result, null, 2)}\n`);
}
