/**
 * The names a whole `automatic` finish gives to the truth ledger's lines, once per diarizer arm.
 *
 *   GENESIS_TOOLS_HOME=<scratch home> bun scripts/benchmarks/meetings/diar/finish.ts run --scratch <dir>
 *       --arm <diarizer> --bench <BENCH> [--meeting <id,id>] [--library cold|as-is] [--label <name>] [--jobs 1]
 *       [--ledger <ledger.json>]
 *   GENESIS_TOOLS_HOME=<scratch home> bun scripts/benchmarks/meetings/diar/finish.ts score --bench <BENCH>
 *       --labels <a,b> [--ledger <ledger.json>] [--out <report.json>]
 *
 * `run` stages one replay per meeting in `<scratch>/meeting-replay-<label>-<n>`: an APFS clone of the store in which the
 * scored meeting holds a blind copy of its record (no items, no label mappings, no assignments, no context or history;
 * the seats, the participants, the attendance and the measured channels stay, because a finish has them in production)
 * and only its audio, source copy, screen and energy caches (no journal, questions or clips). `--library cold`
 * (the default) removes every sample of the scored recording (same meeting, same root meeting or same audio digest).
 * One child per meeting runs the real `runFinishIntent` with `substitute(modes.automatic, diarize: <arm>)` and writes
 * the shown name and disposition of every transcript line to BENCH/finish/<label>/<meeting>.json.
 *
 * `score` counts per meeting, for the ledger's lines (persons `several` and `someone-else` and conflicting lines left
 * out): named right, named wrong, no name, and the guesses (shown as a guess, never as a name) right and wrong. A line
 * keeps the provider's label when the engine names nothing; that label counts as a name only when it is a person of
 * the record's roster or of the ledger.
 *
 * Nothing is read from or written to the user's own store: GENESIS_TOOLS_HOME must be a scratch home, and the replay stores
 * live under `--scratch`. No voice sample is saved, because the run starts with no human answer.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { type MeetingRecord, MeetingStore, meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import { voiceLibrarySchema } from "@genesiscz/utils/meetings/voice-library";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { diarizers } from "../../../../src/meetings/lib/engine/diarization/registry";
import type { RecordingReport } from "../../../../src/meetings/lib/engine/input/RecordingInputs";
import { modes, substitute } from "../../../../src/meetings/lib/engine/modes";
import { runFinishIntent } from "../../../../src/meetings/lib/finish-intent";
import { OpenedMeeting } from "../../../../src/meetings/lib/opened-meeting";
import { localCompletionSource } from "../../../../src/meetings/lib/sources";
import { observeCall } from "../../../../src/meetings/lib/testing/behavior-driver";
import { benchPath, benchRoot, setBenchRoot } from "./corpus";
import { canonicalNames, SEVERAL, SOMEONE_ELSE } from "./ledger";
import { requireScratchHome } from "./own";
import type { TruthLedger } from "./types";

const CHILD_TIMEOUT_MS = 20 * 60_000;
/** A ledger meeting with fewer truth lines than this says nothing on its own. */
const MIN_LEDGER_LINES = 6;
/** Files of a meeting folder a finish reads. Journals, clips and earlier voice caches stay behind. */
const MEETING_FILES = ["source-audio", "source-copy", "frames.jsonl", "ocr.jsonl", "ocr-settings.json", "audio.jsonl"];
const EVIDENCE_FILES = ["energy.bin", "echo.json", "levels.jsonl", "sound-clock.json"];
const RUNTIME_PACKAGES = ["onnxruntime-common", "onnxruntime-node"];

const [command, ...rest] = process.argv.slice(2);
const { values: args } = parseArgs({
    args: rest,
    options: {
        scratch: { type: "string" },
        arm: { type: "string" },
        meeting: { type: "string" },
        library: { type: "string", default: "cold" },
        label: { type: "string" },
        labels: { type: "string" },
        jobs: { type: "string", default: "1" },
        bench: { type: "string" },
        out: { type: "string" },
        ledger: { type: "string" },
    },
});

if (args.bench) {
    setBenchRoot(args.bench);
}

interface LineResult {
    readonly line: number;
    readonly from: number | null;
    readonly to: number | null;
    readonly name: string | null;
    readonly disposition: string;
    readonly shown: string | null;
}

interface MeetingRun {
    readonly meeting: string;
    readonly arm: string;
    readonly library: string;
    readonly librarySamples: number;
    readonly droppedSamples: number;
    readonly parts: Readonly<Record<string, string>>;
    readonly commit: string;
    readonly status: string;
    readonly reasons: number;
    readonly wallMs: number;
    readonly recording?: Omit<RecordingReport, "hearings">;
    /** Open questions after the finish, by `about` and group (`speaker/spot-check`), and the lines they decide. */
    readonly questions?: {
        readonly total: number;
        readonly by: Readonly<Record<string, number>>;
        readonly decides: number;
    };
    readonly lines: readonly LineResult[];
    readonly failed?: string;
}

function required(name: "scratch" | "arm" | "meeting" | "labels"): string {
    const value = args[name];
    if (!value) {
        throw new Error(`--${name} is required`);
    }

    return value;
}

function readJson<T>(file: string): T {
    return SafeJSON.parse(readFileSync(file, "utf8")) as T;
}

function writeJson(file: string, value: unknown): void {
    writeFileSync(file, SafeJSON.stringify(value, null, 1), { mode: 0o600 });
}

function commit(): string {
    const git = (argv: string[]) =>
        Bun.spawnSync(["git", ...argv], { stderr: "pipe" })
            .stdout.toString()
            .trim();
    const head = git(["rev-parse", "--short=10", "HEAD"]);
    return git(["status", "--porcelain", "--untracked-files=no"]) ? `${head}+dirty` : head;
}

function arm(): (typeof diarizers.ids)[number] {
    const id = required("arm");
    const known: readonly string[] = diarizers.ids;
    if (!known.includes(id)) {
        throw new Error(`--arm must be one of: ${known.join(", ")}`);
    }

    return id as (typeof diarizers.ids)[number];
}

/** The scratch home's meeting store (GENESIS_TOOLS_HOME), refused when it is the user's own. */
function sourceStore(): MeetingStore {
    const store = new MeetingStore();
    assert.equal(store.root, genesisToolsDirIn(requireScratchHome(), "meetings"));
    return store;
}

/** The truth ledger: `--ledger <file>` (a saved snapshot, so two arms are scored under one truth), else BENCH's. */
function ledger(): TruthLedger {
    return readJson<TruthLedger>(args.ledger ? resolve(args.ledger) : benchPath("truth", "ledger.json"));
}

/** Ledger meetings with enough person lines, in a stable order. */
function ledgerMeetings(truth: TruthLedger): string[] {
    const counts = new Map<string, number>();
    for (const row of truth.lines) {
        if (row.person !== SEVERAL && row.person !== SOMEONE_ELSE) {
            counts.set(row.meeting, (counts.get(row.meeting) ?? 0) + 1);
        }
    }

    return [...counts]
        .filter(([, n]) => n >= MIN_LEDGER_LINES)
        .map(([id]) => id)
        .sort();
}

function cloneInto(from: string, to: string): void {
    const result = Bun.spawnSync(["cp", "-cRp", from, to], { stderr: "pipe" });
    if (result.exitCode !== 0) {
        throw new Error(`cp -cRp ${from}: ${result.stderr.toString().trim()}`);
    }
}

/** The record as a finish meets it before anyone answered: measured and provided facts only. */
function blindRecord(original: MeetingRecord, fromRoot: string, toRoot: string): MeetingRecord {
    const moved = SafeJSON.parse(
        SafeJSON.stringify(original).replaceAll(`${fromRoot}/`, `${toRoot}/`)
    ) as MeetingRecord;
    const { voice: _voice, ...evidence } = moved.evidence ?? {};
    return meetingRecordSchema.parse({
        ...moved,
        mode: undefined,
        items: [],
        context: [],
        history: [],
        assign: undefined,
        dictionary: undefined,
        speakers: { labels: {} },
        evidence: Object.keys(evidence).length ? evidence : undefined,
    });
}

/** The folder of the source store that holds a record's audio, read from the record's own audio path. */
function recordedRoot(record: MeetingRecord): string {
    const audio = Object.values(record.audio?.sources ?? {})[0];
    const marker = `/${record.id}/source-audio/`;
    const at = audio?.path.indexOf(marker) ?? -1;
    if (!audio || at < 0) {
        throw new Error(`${record.id}: no saved source audio inside its own folder`);
    }

    return audio.path.slice(0, at);
}

function audioDigests(record: MeetingRecord): Set<string> {
    const digests = new Set<string>();
    for (const audio of Object.values(record.audio?.sources ?? {})) {
        digests.add(audio.sha256);
        for (const piece of audio.pieces ?? []) {
            digests.add(piece.sha256);
        }
    }

    return digests;
}

function stage(input: { source: MeetingStore; meeting: string; replay: string }): { kept: number; dropped: number } {
    const { source, meeting, replay } = input;
    const sourceRoot = source.root;
    const original = source.read(meeting);
    if (!original) {
        throw new Error(`${meeting}: not in the source store`);
    }

    const storeHome = join(replay, "store");
    const root = genesisToolsDirIn(storeHome, "meetings");
    const folder = join(root, meeting);
    mkdirSync(join(folder, "evidence"), { recursive: true, mode: 0o700 });
    mkdirSync(join(replay, "tmp"), { mode: 0o700 });
    cloneInto(join(sourceRoot, "..", "transcribe"), genesisToolsDirIn(storeHome));
    // The frame check of the recording detectors loads ONNX Runtime from the package store of its home.
    const runtime = genesisToolsDirIn(storeHome, "packages", "store", "node_modules");
    mkdirSync(runtime, { recursive: true, mode: 0o700 });
    for (const pkg of RUNTIME_PACKAGES) {
        cloneInto(join(sourceRoot, "..", "packages", "store", "node_modules", pkg), join(runtime, pkg));
    }

    // The rest of the store as it is: the verified library proves a sample against the journal of the meeting it
    // came from. The scored meeting and the library are written below.
    const others = readdirSync(sourceRoot)
        .filter((name) => !name.startsWith(".") && name !== meeting && name !== "voice-library")
        .map((name) => join(sourceRoot, name));
    const copied = Bun.spawnSync(["cp", "-cRp", ...others, `${root}/`], { stderr: "pipe" });
    if (copied.exitCode !== 0) {
        throw new Error(`cp -cRp of the store: ${copied.stderr.toString().trim()}`);
    }

    for (const file of MEETING_FILES) {
        if (existsSync(join(sourceRoot, meeting, file))) {
            cloneInto(join(sourceRoot, meeting, file), join(folder, file));
        }
    }

    const fromRoot = recordedRoot(original);
    for (const file of EVIDENCE_FILES) {
        const from = join(sourceRoot, meeting, "evidence", file);
        if (!existsSync(from)) {
            continue;
        }

        cloneInto(from, join(folder, "evidence", file));
        if (file === "echo.json") {
            // The echo cache names its source file; it follows the audio into the replay store.
            const text = readFileSync(from, "utf8");
            writeFileSync(join(folder, "evidence", file), text.replaceAll(`${fromRoot}/`, `${root}/`), {
                mode: 0o600,
            });
        }
    }

    writeJson(join(folder, "meeting.json"), blindRecord(original, fromRoot, root));
    const config = readJson<{ sources?: { wisprflow?: { autoRecord?: { enabled?: boolean } } } }>(
        join(root, "config.json")
    );
    assert.notEqual(config.sources?.wisprflow?.autoRecord?.enabled, true, "The scratch config records by itself");

    const libraryFile = join(sourceRoot, "voice-library", "library.json");
    if (!existsSync(libraryFile)) {
        return { kept: 0, dropped: 0 };
    }

    const bank = voiceLibrarySchema.parse(readJson(libraryFile));
    const digests = audioDigests(original);
    const own = (sample: (typeof bank.samples)[number]) =>
        args.library === "cold" &&
        (sample.meeting === meeting || sample.source.rootMeeting === meeting || digests.has(sample.sourceSha));
    const dropped = new Set(bank.samples.filter(own).map((sample) => sample.id));
    const library = voiceLibrarySchema.parse({
        ...bank,
        samples: bank.samples.filter((sample) => !dropped.has(sample.id)),
        receipts: bank.receipts.filter((row) => !(row.kind === "learn" && dropped.has(row.id))),
    });
    mkdirSync(join(root, "voice-library"), { mode: 0o700 });
    writeJson(join(root, "voice-library", "library.json"), library);
    return { kept: library.samples.length, dropped: dropped.size };
}

async function run(): Promise<void> {
    const source = sourceStore();
    const scratch = realpathSync(required("scratch"));
    if (!scratch.startsWith("/private/")) {
        throw new Error("--scratch must resolve under /private/ (a trial refuses any other home)");
    }

    const id = arm();
    const label = args.label ?? id;
    const meetings = args.meeting ? args.meeting.split(",") : ledgerMeetings(ledger());
    const dir = benchPath("finish", label);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const head = commit();
    const queue = meetings.map((meeting, index) => ({ meeting, index }));
    const started = performance.now();
    const worker = async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
            const replay = join(scratch, `meeting-replay-${label}-${next.index}`);
            if (existsSync(replay)) {
                throw new Error(`${replay} exists; give another --label or move it away`);
            }

            mkdirSync(replay, { mode: 0o700 });
            const library = stage({ source, meeting: next.meeting, replay });
            const proc = Bun.spawn(
                [
                    process.execPath,
                    "--no-env-file",
                    import.meta.path,
                    "one",
                    "--arm",
                    id,
                    "--meeting",
                    next.meeting,
                    "--label",
                    label,
                    "--library",
                    args.library ?? "cold",
                    "--bench",
                    benchRoot(),
                ],
                {
                    env: {
                        PATH: env.get("PATH") ?? "/usr/bin:/bin",
                        HOME: replay,
                        TMPDIR: join(replay, "tmp"),
                        GENESIS_TOOLS_HOME: join(replay, "store"),
                        LIBRARY_SAMPLES: String(library.kept),
                        LIBRARY_DROPPED: String(library.dropped),
                    },
                    stdout: "inherit",
                    stderr: "inherit",
                    signal: AbortSignal.timeout(CHILD_TIMEOUT_MS),
                }
            );
            const code = await proc.exited;
            const file = join(dir, `${next.meeting}.json`);
            if (code !== 0 || !existsSync(file)) {
                const failed: MeetingRun = {
                    meeting: next.meeting,
                    arm: id,
                    library: args.library ?? "cold",
                    librarySamples: library.kept,
                    droppedSamples: library.dropped,
                    parts: {},
                    commit: head,
                    status: "failed",
                    reasons: 0,
                    wallMs: 0,
                    lines: [],
                    failed: `child exited ${code}`,
                };
                writeJson(file, failed);
            }

            out.log.info(`${label} ${next.meeting}: exit ${code}`);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Number(args.jobs)) }, worker));
    writeJson(join(dir, "run.json"), {
        arm: id,
        label,
        library: args.library,
        commit: head,
        ranAt: new Date().toISOString(),
        wallMs: Math.round(performance.now() - started),
        meetings,
    });
}

/** One meeting in its replay home: the real finish with the arm's diarizer, then the shown name of every line. */
async function one(): Promise<void> {
    const replay = homedir();
    assert.ok(replay.startsWith("/private/") && basename(replay).startsWith("meeting-replay-"));
    const id = arm();
    const meeting = required("meeting");
    const store = new MeetingStore();
    assert.equal(store.root, genesisToolsDirIn(join(replay, "store"), "meetings"));
    const trial = substitute(modes.automatic, { operation: "diarize", adapter: id });
    let recording: MeetingRun["recording"];
    const started = performance.now();
    const result = await runFinishIntent(
        { ref: meeting, intent: crypto.randomUUID(), mode: "automatic" },
        {
            store,
            onRecording: ({ hearings: _hearings, ...report }) => {
                recording = report;
            },
        },
        trial
    );
    const wallMs = Math.round(performance.now() - started);
    const record = store.read(meeting);
    assert.ok(record);
    const asked = record.items.filter((item) => item.kind === "question" && item.status === "suggested");
    const questions = {
        total: asked.length,
        by: Object.fromEntries(
            [
                ...Map.groupBy(asked, (item) =>
                    item.kind === "question" ? `${item.about}/${item.group ?? "none"}` : ""
                ),
            ].map(([key, rows]) => [key, rows.length])
        ),
        decides: asked.reduce((sum, item) => sum + (item.kind === "question" ? item.decides.length : 0), 0),
    };
    const linked = await localCompletionSource(record, store);
    const observed = await observeCall({ store, record, linked });
    // A line the engine leaves alone shows the provider's label.
    const transcript = (await OpenedMeeting.of(store, record, linked).meeting()).transcript;
    assert.equal(transcript.length, observed.lines.length);
    const lines = observed.lines.map(
        (line, index): LineResult => ({
            line: index,
            from: line.from ?? null,
            to: line.to ?? null,
            name: line.name,
            disposition: line.disposition,
            shown: line.name ?? (line.disposition === "source" ? (transcript[index]?.speaker ?? null) : null),
        })
    );
    const run: MeetingRun = {
        meeting,
        arm: id,
        library: args.library ?? "cold",
        librarySamples: Number(env.get("LIBRARY_SAMPLES") ?? 0),
        droppedSamples: Number(env.get("LIBRARY_DROPPED") ?? 0),
        parts: { ...trial.parts },
        commit: commit(),
        status: result.status,
        reasons: result.reasons.length,
        wallMs,
        recording,
        questions,
        lines,
    };
    writeJson(benchPath("finish", args.label ?? id, `${meeting}.json`), run);
}

interface Tally {
    lines: number;
    right: number;
    wrong: number;
    none: number;
    guessRight: number;
    guessWrong: number;
    questions: number;
}

function emptyTally(): Tally {
    return { lines: 0, right: 0, wrong: 0, none: 0, guessRight: 0, guessWrong: 0, questions: 0 };
}

function add(into: Tally, from: Tally): void {
    for (const key of Object.keys(into) as Array<keyof Tally>) {
        into[key] += from[key];
    }
}

/** Ledger lines of one meeting: one person per line, conflicts and non-persons left out. */
function truthOf(truth: TruthLedger, meeting: string): Map<number, string> {
    const conflicts = new Set(truth.conflicts.filter((c) => c.meeting === meeting).map((c) => c.line));
    const lines = new Map<number, string>();
    for (const row of truth.lines) {
        if (
            row.meeting !== meeting ||
            conflicts.has(row.line) ||
            row.person === SEVERAL ||
            row.person === SOMEONE_ELSE ||
            lines.has(row.line)
        ) {
            continue;
        }

        lines.set(row.line, row.person);
    }

    return lines;
}

function scoreMeeting(input: {
    run: MeetingRun;
    truth: Map<number, string>;
    roster: readonly string[];
    canonical: (name: string) => string;
}): Tally {
    const { run, truth, roster, canonical } = input;
    const tally = emptyTally();
    const isPerson = (name: string) => roster.some((person) => sameName(canonical(person), canonical(name)));
    for (const [index, person] of truth) {
        tally.lines += 1;
        const line = run.lines[index];
        const shown = line?.shown ?? null;
        if (!line || !shown) {
            tally.none += 1;
            continue;
        }

        const right = sameName(canonical(shown), canonical(person));
        if (line.disposition === "guess") {
            tally.none += 1;
            tally[right ? "guessRight" : "guessWrong"] += 1;
            continue;
        }

        if (line.disposition === "source" && !isPerson(shown)) {
            tally.none += 1;
            continue;
        }

        tally[right ? "right" : "wrong"] += 1;
    }

    return tally;
}

type MeetingScore = Tally & {
    status: string;
    questionsBy?: Readonly<Record<string, number>>;
    evidence: ReturnType<typeof evidenceOf>;
};

/** The voice evidence a replay had: library samples by exclusion reason, the sampler's seconds and lines by reason. */
function evidenceOf(run: MeetingRun) {
    const seconds = (row: Readonly<Record<string, number>> = {}) =>
        Object.fromEntries(Object.entries(row).map(([reason, value]) => [reason, Math.round(value)]));
    const recording = run.recording;
    return {
        eligible: recording?.profiles?.eligible ?? 0,
        excludedBy: recording?.profiles?.excludedBy ?? {},
        cleanWindows: recording?.profiles?.cleanWindows ?? 0,
        voiceLabels: recording?.profiles?.voiceLabels ?? 0,
        lines: recording?.sampling?.lines ?? {},
        intervalSeconds: seconds(recording?.sampling?.intervals),
        excludedSeconds: seconds(recording?.sampling?.excluded),
        unavailable: [...new Set(recording?.unavailable ?? [])],
    };
}

function score(): void {
    const source = sourceStore();
    const canonical = canonicalNames(source.root);
    const truth = ledger();
    const report: Record<string, { meetings: Record<string, MeetingScore>; total: Tally }> = {};
    for (const label of required("labels").split(",")) {
        const dir = benchPath("finish", label);
        const total = emptyTally();
        const meetings: Record<string, MeetingScore> = {};
        for (const file of readdirSync(dir)
            .filter((name) => name.endsWith(".json") && name !== "run.json")
            .sort()) {
            const run = readJson<MeetingRun>(join(dir, file));
            const lines = truthOf(truth, run.meeting);
            const record = source.read(run.meeting);
            const roster = [...(record?.participants.map((p) => p.name) ?? []), ...new Set(lines.values())];
            const tally = {
                ...scoreMeeting({ run, truth: lines, roster, canonical }),
                questions: run.questions?.total ?? 0,
            };
            const evidence = evidenceOf(run);
            meetings[run.meeting] = {
                ...tally,
                status: run.failed ?? run.status,
                questionsBy: run.questions?.by,
                evidence,
            };
            add(total, tally);
            out.log.info(
                `${label} ${run.meeting}: ${tally.lines} lines, right ${tally.right}, wrong ${tally.wrong}, ` +
                    `no name ${tally.none} (guesses right ${tally.guessRight}, wrong ${tally.guessWrong}), ` +
                    `questions ${run.questions ? tally.questions : "not recorded"}, ${run.failed ?? run.status}`
            );
            out.log.info(`  evidence ${SafeJSON.stringify(evidence)}`);
        }

        report[label] = { meetings, total };
        out.log.info(
            `${label} total: ${total.lines} lines, right ${total.right}, wrong ${total.wrong}, no name ${total.none} ` +
                `(guesses right ${total.guessRight}, wrong ${total.guessWrong}), questions ${total.questions}`
        );
    }

    if (args.out) {
        writeJson(resolve(args.out), { scoredAt: new Date().toISOString(), commit: commit(), report });
    }
}

switch (command) {
    case "run":
        await run();
        break;
    case "one":
        await one();
        break;
    case "score":
        score();
        break;
    default:
        throw new Error("usage: finish.ts run|score (see the header of this file)");
}
