/**
 * The names a whole `automatic` finish gives to the truth ledger's lines, once per diarizer arm.
 *
 *   GENESIS_TOOLS_HOME=<scratch home> bun scripts/benchmarks/meetings/diar/finish.ts run --scratch <dir>
 *       --arm <diarizer> --bench <BENCH> [--meeting <id,id>] [--library cold|as-is] [--label <name>] [--jobs 1]
 *       [--ledger <ledger.json>] [--record blind|bare|as-is] [--sample <sampler>] [--keep-replay]
 *       [--evidence other-app|own-channels|own-readings|both|both-own-first] [--kept-voices]
 *   GENESIS_TOOLS_HOME=<scratch home> bun scripts/benchmarks/meetings/diar/finish.ts score --bench <BENCH>
 *       --labels <a,b> [--ledger <ledger.json>] [--gate] [--out <report.json>]
 *   GENESIS_TOOLS_HOME=<scratch home> bun scripts/benchmarks/meetings/diar/finish.ts rehearsal --bench <BENCH>
 *       --labels <label> [--ledger <ledger.json>] [--out <report.json>]
 *
 * `run` stages one replay per meeting in `<scratch>/meeting-replay-<label>-<n>`: an APFS clone of the store in which the
 * scored meeting holds a blind copy of its record (no items, no label mappings, no assignments, no context or history;
 * the seats, the participants, the attendance and the measured channels stay, because a finish has them in production)
 * and only its audio, source copy, screen and energy caches (no journal, questions or clips). `--library cold`
 * (the default) removes every sample of the scored recording (same meeting, same root meeting or same audio digest).
 * One child per meeting runs the real `runFinishIntent` with `substitute(modes.automatic, diarize: <arm>)` and writes
 * the shown name and disposition of every transcript line to BENCH/finish/<label>/<meeting>.json. `--sample` runs another
 * registered voice sampler in place of the mode's own. The child also writes the sampler's view of every heard line to
 * BENCH/finish/<label>/hearings/<meeting>.json, which `windows.ts` reads. The replay copy is removed (`tools rm`) when
 * its result is saved; a failed run keeps it and prints its path, and `--keep-replay` keeps every one. One label is one
 * run: a label whose result folder already holds files is refused.
 *
 * `--record bare` is the blind record of a recording that nobody described: it also has no project, seats, participants,
 * attendance, calendar and platform, and the source copy has no roster, no call display and no speaker names. Only the
 * user's own name stays, where the source knows it.
 *
 * `--evidence` (a blind run only) leaves in the replay what one arm of `../own/arms.ts` knows: the other app alone, our own
 * recording alone, or both. It needs the meeting's own side, which `../own/compare.ts` prepares in the scratch store.
 * `--kept-voices` gives the engine the detections that an earlier run saved for the same sound, so nothing listens again,
 * and saves new ones of our tracks for the next arm. It works with and without `--evidence`. The voices of single lines
 * and turns are kept in BENCH/line-voices/<meeting>.json for the next label. Without it a replay always listens itself.
 *
 * `--record as-is` (a rehearsal) keeps the scored meeting as it is today instead: the whole folder is cloned (items, human
 * answers, assignments, history, journal), its record and echo cache follow the audio into the replay store, and the
 * library default becomes `as-is` (an explicit `--library cold` still drops the meeting's own samples). The child then
 * observes the meeting before the finish with the same reader it uses after it, and writes both sides.
 *
 * `score` counts per meeting, for the ledger's lines (persons `several` and `someone-else` and conflicting lines left
 * out): named right, named wrong, no name, and the guesses (shown as a guess, never as a name) right and wrong. A line
 * keeps the provider's label when the engine names nothing; that label counts as a name only when it is a person of
 * the record's roster or of the ledger. A line that shows in pieces is wrong when any piece shows a wrong name. Ear truth (a line a person heard on a listening page) and record truth (a
 * decision of the meeting record, where one answer can name many lines) are two blocks, never one sum, and the record's
 * answers that name one line are a third. The first label is the baseline: each other label passes the gate when it adds
 * no wrong name and loses no right one on ear truth. A replay that failed, that heard no recording, or that only one of
 * the two labels has refuses the label too, and so do two stores that differ much: stage every replay from a clone of
 * the whole meetings store, because the voice samples and the words of a person come from the other meetings. Labels
 * without one line of ear truth are refused as well, and the verdict names the meetings that have none: a wrong name
 * there changes nothing in the gate. With `--gate` a refused label exits 1, and one label alone is an error.
 *
 * `rehearsal` reads an `--record as-is` label and prints per meeting and in total, before -> after: the open questions
 * (all, about a speaker, and after the finish by rule set), the transcript lines by disposition, the ledger's truth,
 * and `changed`, the lines a person confirmed that show another name after the finish, in any piece (must be 0). A
 * meeting whose finish failed or reported "Recording analysis unavailable" is INVALID. The command exits 1 when a
 * meeting is invalid or a confirmed line changed.
 *
 * Nothing is read from or written to the user's own store: GENESIS_TOOLS_HOME must be a scratch home, and the replay stores
 * live under `--scratch`. A blind run saves no voice sample, because it starts with no human answer; a rehearsal may
 * learn into the replay store's library, never into the user's.
 */
import assert from "node:assert/strict";
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parsePositiveInt } from "@genesiscz/utils/cli/parse";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import {
    type MeetingItem,
    type MeetingRecord,
    MeetingStore,
    meetingRecordSchema,
} from "@genesiscz/utils/meetings/record";
import { voiceLibrarySchema } from "@genesiscz/utils/meetings/voice-library";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { z } from "zod";
import { KEPT_DETECTIONS_FILE } from "../../../../src/meetings/lib/engine/diarization/KeptDetections";
import { diarizers } from "../../../../src/meetings/lib/engine/diarization/registry";
import { KEPT_LINE_VOICES_FILE } from "../../../../src/meetings/lib/engine/embedding/KeptLineVoices";
import type { RecordingReport } from "../../../../src/meetings/lib/engine/input/RecordingInputs";
import { modes, substitute } from "../../../../src/meetings/lib/engine/modes";
import { type SamplerId, samplers } from "../../../../src/meetings/lib/engine/sampling/registry";
import { runFinishIntent } from "../../../../src/meetings/lib/finish-intent";
import { OpenedMeeting } from "../../../../src/meetings/lib/opened-meeting";
import { AUDIO_FOLDER, AUDIO_INDEX } from "../../../../src/meetings/lib/sound";
import { readSourceCopy, type SourceCopyRef, saveSourceCopy } from "../../../../src/meetings/lib/source-copy";
import { localCompletionSource } from "../../../../src/meetings/lib/sources";
import { observeCall } from "../../../../src/meetings/lib/testing/behavior-driver";
import { EVIDENCE_ARM_IDS, EVIDENCE_ARMS, type EvidenceArm } from "../own/arms";
import { joinOwnPeople, keepOwnVoices, stageArm } from "../own/stage";
import { audioDigests, taughtBy } from "./cold";
import { benchPath, benchRoot, setBenchRoot } from "./corpus";
import { finishedRunFiles } from "./finished";
import {
    canonicalNames,
    conflictTruth,
    SEVERAL,
    SOMEONE_ELSE,
    TRUTH_PARTS,
    type TruthPart,
    truthOf,
    truthPart,
} from "./ledger";
import { requireScratchHome } from "./own";
import {
    type AskedQuestion,
    alignToSource,
    analysisMisses,
    askedOf,
    changedLines,
    countBy,
    earGate,
    emptyTally,
    incomparable,
    invalidity,
    type LineResult,
    piecesOf,
    rehearsalFails,
    rulesKey,
    scoreMeeting,
    type Tally,
    unguarded,
} from "./rehearsal";
import {
    bareRecord,
    bareSource,
    replayName,
    requireFreshLabel,
    settleReplayCopy,
    stopReplayMetrics,
} from "./replay-copy";
import type { TruthLedger } from "./types";
import { dumpHearings } from "./windows";

/** A meeting of two hours takes about 10 minutes on a free Mac, and more than 20 beside other work. */
const CHILD_TIMEOUT_MS = 60 * 60_000;
/** A ledger meeting with fewer truth lines than this says nothing on its own. */
const MIN_LEDGER_LINES = 6;
/** Files of a meeting folder a finish reads. Journals, clips and earlier voice caches stay behind. */
const MEETING_FILES = ["source-audio", "source-copy", "frames.jsonl", "ocr.jsonl", "ocr-settings.json", "audio.jsonl"];
const EVIDENCE_FILES = ["energy.bin", "echo.json", "levels.jsonl", "sound-clock.json"];
/** Media of the other meetings. The library proves a sample against their records and journals, never their audio. */
const OTHER_MEDIA = new Set(["frames", "audio", "source-audio", "clips"]);
const RUNTIME_PACKAGES = ["onnxruntime-common", "onnxruntime-node"];

const [command, ...rest] = process.argv.slice(2);
const { values: args } = parseArgs({
    args: rest,
    options: {
        scratch: { type: "string" },
        arm: { type: "string" },
        meeting: { type: "string" },
        library: { type: "string" },
        record: { type: "string", default: "blind" },
        label: { type: "string" },
        labels: { type: "string" },
        jobs: { type: "string", default: "1" },
        bench: { type: "string" },
        out: { type: "string" },
        ledger: { type: "string" },
        sample: { type: "string" },
        gate: { type: "boolean", default: false },
        evidence: { type: "string" },
        "kept-voices": { type: "boolean", default: false },
        "keep-replay": { type: "boolean", default: false },
    },
});

if (args.bench) {
    setBenchRoot(args.bench);
}

/** Open questions by `about` and group (`speaker/spot-check`), the lines they decide, and each one's shape. */
interface QuestionSummary {
    readonly total: number;
    readonly by: Readonly<Record<string, number>>;
    readonly decides: number;
    /** Absent in runs written before it was kept. */
    readonly asked?: readonly AskedQuestion[];
}

interface Observation {
    readonly questions: QuestionSummary;
    /** One row per raw transcript line (the ledger's index), read from the corrected line that shows it. */
    readonly lines: readonly LineResult[];
    /** Raw lines no corrected line could be aligned to; they show the provider's label. Absent in older runs. */
    readonly unaligned?: number;
}

interface MeetingRun {
    readonly meeting: string;
    readonly arm: string;
    readonly library: string;
    readonly librarySamples: number;
    readonly droppedSamples: number;
    /** The meetings of the store besides this one. The words of a person are learnt from them. */
    readonly otherMeetings?: number;
    readonly parts: Readonly<Record<string, string>>;
    readonly commit: string;
    readonly status: string;
    readonly reasons: number;
    /** The finish's reason texts (the run file lives under BENCH, outside the repository). */
    readonly reasonTexts?: readonly string[];
    readonly wallMs: number;
    readonly recording?: Omit<RecordingReport, "hearings">;
    /** `--record as-is`: the meeting as the finish met it, read like the after side. */
    readonly before?: Observation;
    /** Open questions after the finish. */
    readonly questions?: QuestionSummary;
    readonly lines: readonly LineResult[];
    readonly unaligned?: number;
    readonly failed?: string;
}

function required(name: "scratch" | "arm" | "meeting" | "labels"): string {
    const value = args[name];
    if (!value) {
        throw new Error(`--${name} is required`);
    }

    return value;
}

function recordMode(): "blind" | "bare" | "as-is" {
    const mode = args.record;
    if (mode !== "blind" && mode !== "bare" && mode !== "as-is") {
        throw new Error("--record must be blind, bare or as-is");
    }

    return mode;
}

/** `--library`, else `as-is` for a rehearsal (the whole library) and `cold` for a blind or bare run. */
function libraryMode(): "cold" | "as-is" {
    const mode = args.library ?? (recordMode() === "as-is" ? "as-is" : "cold");
    if (mode !== "cold" && mode !== "as-is") {
        throw new Error("--library must be cold or as-is");
    }

    return mode;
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

/** `--sample`: a registered voice sampler in place of the automatic mode's own. */
function sample(): SamplerId | undefined {
    if (args.sample === undefined) {
        return undefined;
    }

    const known = samplers.ids.find((id) => id === args.sample);
    if (!known) {
        throw new Error(`--sample must be one of: ${samplers.ids.join(", ")}`);
    }

    return known;
}

/** `--evidence`: what the meeting knows in this run. Absent: the store as it is. */
function evidenceArm(): EvidenceArm | undefined {
    if (args.evidence === undefined) {
        return undefined;
    }

    const known = EVIDENCE_ARM_IDS.find((id) => id === args.evidence);
    if (!known || recordMode() !== "blind") {
        throw new Error(`--evidence must be one of: ${EVIDENCE_ARM_IDS.join(", ")}, with --record blind`);
    }

    return EVIDENCE_ARMS[known];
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

function cloneInto(from: string | readonly string[], to: string): void {
    const sources = typeof from === "string" ? [from] : from;
    const result = Bun.spawnSync(["cp", "-cRp", ...sources, to], { stderr: "pipe" });
    if (result.exitCode !== 0) {
        throw new Error(`cp -cRp ${sources[0]}: ${result.stderr.toString().trim()}`);
    }
}

/** The record with every absolute path of the source store pointing into the replay store, every field kept. */
function movedRecord(original: MeetingRecord, fromRoot: string, toRoot: string): MeetingRecord {
    return meetingRecordSchema.parse(
        SafeJSON.parse(SafeJSON.stringify(original).replaceAll(`${fromRoot}/`, `${toRoot}/`))
    );
}

/** The record as a finish meets it before anyone answered: measured and provided facts only. */
function blindRecord(original: MeetingRecord, fromRoot: string, toRoot: string): MeetingRecord {
    const moved = movedRecord(original, fromRoot, toRoot);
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

/** Takes the names out of the replay's own source copies (`--record bare`): a joined meeting has one per recording. */
function stripSourceCopies(folder: string): void {
    const parts = join(folder, "source-copy", "recordings");
    const recordings = existsSync(parts) ? readdirSync(parts).map((name) => join(parts, name)) : [];
    for (const owner of [folder, ...recordings]) {
        const ref = readJson<SourceCopyRef>(join(owner, "source-copy", "meeting.json"));
        const meeting = readSourceCopy(owner, "meeting", ref)?.value;
        if (!meeting) {
            throw new Error(`${owner}: no source copy to strip`);
        }

        const { sourceId, sourceMeetingId } = ref;
        const bare = bareSource({ meeting, evidence: readSourceCopy(owner, "evidence", ref)?.value });
        saveSourceCopy(owner, "meeting", { sourceId, sourceMeetingId }, bare.meeting);
        if (bare.evidence) {
            saveSourceCopy(owner, "evidence", { sourceId, sourceMeetingId }, bare.evidence);
        }
    }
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

function stage(input: { source: MeetingStore; meeting: string; replay: string }): { kept: number; dropped: number } {
    const { source, meeting, replay } = input;
    const sourceRoot = source.root;
    const original = source.read(meeting);
    if (!original) {
        throw new Error(`${meeting}: not in the source store`);
    }

    const asIs = recordMode() === "as-is";
    const known = evidenceArm();
    const storeHome = join(replay, "store");
    const root = genesisToolsDirIn(storeHome, "meetings");
    const folder = join(root, meeting);
    if (asIs) {
        mkdirSync(root, { recursive: true, mode: 0o700 });
        cloneInto(join(sourceRoot, meeting), folder);
        // The voices an earlier run found: a replay measures the grouping of this code, so it must listen itself.
        const kept = join(folder, "evidence", KEPT_DETECTIONS_FILE);
        if (existsSync(kept)) {
            unlinkSync(kept);
        }
    } else {
        mkdirSync(join(folder, "evidence"), { recursive: true, mode: 0o700 });
    }

    mkdirSync(join(replay, "tmp"), { mode: 0o700 });
    cloneInto(join(sourceRoot, "..", "transcribe"), genesisToolsDirIn(storeHome));
    // The frame check of the recording detectors loads ONNX Runtime from the package store of its home.
    const runtime = genesisToolsDirIn(storeHome, "packages", "store", "node_modules");
    mkdirSync(runtime, { recursive: true, mode: 0o700 });
    for (const pkg of RUNTIME_PACKAGES) {
        cloneInto(join(sourceRoot, "..", "packages", "store", "node_modules", pkg), join(runtime, pkg));
    }

    // The rest of the store without its media: the verified library proves a sample against the journal of the
    // meeting it came from. The scored meeting and the library are written below.
    for (const other of readdirSync(sourceRoot, { withFileTypes: true })) {
        if (other.name.startsWith(".") || other.name === meeting || other.name === "voice-library") {
            continue;
        }

        const from = join(sourceRoot, other.name);
        const to = join(root, other.name);
        if (!other.isDirectory()) {
            cloneInto(from, to);
            continue;
        }

        mkdirSync(to, { mode: 0o700 });
        const kept = readdirSync(from).filter((name) => !OTHER_MEDIA.has(name));
        if (kept.length) {
            cloneInto(
                kept.map((name) => join(from, name)),
                `${to}/`
            );
        }
    }

    // Without our recording the replay has no track of ours, and a recording of ours alone has no file of the other app.
    const left = new Set(
        known?.alone
            ? ["source-audio", "source-copy", "energy.bin", "echo.json"]
            : known && !known.channels
              ? [AUDIO_INDEX]
              : []
    );
    for (const file of asIs ? [] : [...MEETING_FILES, ...(known?.channels ? [AUDIO_FOLDER] : [])]) {
        if (!left.has(file) && existsSync(join(sourceRoot, meeting, file))) {
            cloneInto(join(sourceRoot, meeting, file), join(folder, file));
        }
    }

    const fromRoot = recordedRoot(original);
    for (const file of EVIDENCE_FILES) {
        const from = join(sourceRoot, meeting, "evidence", file);
        if (left.has(file) || !existsSync(from)) {
            continue;
        }

        if (!asIs) {
            cloneInto(from, join(folder, "evidence", file));
        }

        if (file === "echo.json") {
            // The echo cache names its source file; it follows the audio into the replay store.
            const text = readFileSync(from, "utf8");
            writeFileSync(join(folder, "evidence", file), text.replaceAll(`${fromRoot}/`, `${root}/`), {
                mode: 0o600,
            });
        }
    }

    const moved = asIs ? movedRecord(original, fromRoot, root) : blindRecord(original, fromRoot, root);
    const blind = known
        ? stageArm({
              arm: known,
              record: moved,
              from: join(sourceRoot, meeting),
              to: folder,
              keptVoices: args["kept-voices"],
              clone: cloneInto,
          })
        : moved;
    const heard = join("evidence", KEPT_DETECTIONS_FILE);
    if (!known && !asIs && args["kept-voices"] && existsSync(join(sourceRoot, meeting, heard))) {
        cloneInto(join(sourceRoot, meeting, heard), join(folder, heard));
        const lines = keptLineVoices(meeting);
        if (existsSync(lines)) {
            cloneInto(lines, join(folder, "evidence", KEPT_LINE_VOICES_FILE));
        }
    }

    const bare = recordMode() === "bare";
    writeJson(join(folder, "meeting.json"), bare ? meetingRecordSchema.parse(bareRecord(blind)) : blind);
    if (bare) {
        stripSourceCopies(folder);
    }

    const config = readJson<{ sources?: { wisprflow?: { autoRecord?: { enabled?: boolean } } } }>(
        join(root, "config.json")
    );
    assert.notEqual(config.sources?.wisprflow?.autoRecord?.enabled, true, "The scratch config records by itself");

    const libraryFile = join(sourceRoot, "voice-library", "library.json");
    if (!existsSync(libraryFile)) {
        return { kept: 0, dropped: 0 };
    }

    const bank = voiceLibrarySchema.parse(readJson(libraryFile));
    const scored = { meeting, digests: audioDigests(original) };
    const own = libraryMode() === "cold" ? bank.samples.filter((sample) => taughtBy(sample, scored)) : [];
    const dropped = new Set(own.map((sample) => sample.id));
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
    const jobs = parsePositiveInt("--jobs")(args.jobs);
    const dir = benchPath("finish", label);
    requireFreshLabel(dir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const head = commit();
    const queue = meetings.map((meeting, index) => ({ meeting, index }));
    const started = performance.now();
    const worker = async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
            const replay = join(scratch, replayName(label, next.index));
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
                    libraryMode(),
                    "--record",
                    recordMode(),
                    ...(args.sample ? ["--sample", args.sample] : []),
                    ...(args.evidence ? ["--evidence", args.evidence] : []),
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
                    library: libraryMode(),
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
            if (args["kept-voices"] && evidenceArm()?.alone) {
                keepOwnVoices({
                    from: genesisToolsDirIn(join(replay, "store"), "meetings", next.meeting),
                    to: join(source.root, next.meeting),
                    clone: cloneInto,
                });
            }

            out.log.info(`${label} ${next.meeting}: ${await stopReplayMetrics(replay)}`);
            const settled = await settleReplayCopy({
                replay,
                saved: !readJson<MeetingRun>(file).failed,
                keep: args["keep-replay"],
            });
            out.log.info(`${label} ${next.meeting}: ${settled.text}`);
        }
    };
    await Promise.all(Array.from({ length: jobs }, worker));
    writeJson(join(dir, "run.json"), {
        arm: id,
        label,
        library: libraryMode(),
        record: recordMode(),
        ...(sample() ? { sample: sample() } : {}),
        ...(args.evidence ? { evidence: args.evidence } : {}),
        commit: head,
        ranAt: new Date().toISOString(),
        wallMs: Math.round(performance.now() - started),
        meetings,
    });
}

/** Open questions and the shown name of every transcript line, read the same way before and after a finish. */
async function observe(store: MeetingStore, meeting: string): Promise<Observation> {
    const record = store.read(meeting);
    assert.ok(record);
    const asked = askedOf(record.items);
    const questions: QuestionSummary = {
        total: asked.length,
        by: countBy(asked, (question) => `${question.about}/${question.group ?? "none"}`),
        decides: asked.reduce((sum, question) => sum + question.decides, 0),
        asked,
    };
    const linked = await localCompletionSource(record, store);
    const observed = await observeCall({ store, record, linked });
    // A line the engine leaves alone shows the provider's label.
    const transcript = (await OpenedMeeting.of(store, record, linked).meeting()).transcript;
    const aligned = alignToSource({ raw: transcript, observed: observed.lines });
    if (recordMode() !== "as-is") {
        // A fresh record shows each line once, or as the pieces of a line cut at its voice turns, from the line's start.
        const exact = transcript.filter((raw, index) => {
            const at = aligned[index];
            return at !== undefined && observed.lines[at]?.from === raw.startSec;
        });
        assert.equal(exact.length, transcript.length);
    }

    const why = reasonsOf(record.items);
    const lines = transcript.map((raw, index): LineResult => {
        const at = aligned[index];
        const line = at === undefined ? undefined : observed.lines[at];
        if (!line) {
            return {
                line: index,
                from: raw.startSec ?? null,
                to: raw.endSec ?? null,
                name: null,
                disposition: "source",
                shown: raw.speaker,
            };
        }

        const pieces = piecesOf(aligned, index, observed.lines.length);
        return {
            line: index,
            from: line.from ?? null,
            to: line.to ?? null,
            name: line.name,
            disposition: line.disposition,
            authority: line.authority,
            shown: line.name ?? (line.disposition === "source" ? raw.speaker : null),
            ...(why.has(index) ? { why: why.get(index) } : {}),
            ...(pieces ? { segments: observed.lines.slice(...pieces).map((piece) => piece.name) } : {}),
        };
    });
    return { questions, lines, unaligned: aligned.filter((at) => at === undefined).length };
}

/** The voices of a meeting's lines and turns that the runs of this benchmark measured (`--kept-voices`). */
function keptLineVoices(meeting: string): string {
    return benchPath("line-voices", `${meeting}.json`);
}

/** What the engine wrote of the sound behind a line's name, for the reader of a wrong one. Anonymous. */
function reasonsOf(items: readonly MeetingItem[]): ReadonlyMap<number, LineResult["why"]> {
    return new Map(
        items.flatMap((item) => {
            const { evidence: e = {} } = item;
            const line = e.transcriptLine;
            return item.kind === "speaker-range" && item.status !== "rejected" && typeof line === "number"
                ? [
                      [
                          line,
                          Object.fromEntries(
                              ["score", "voiceConfidence", "mainVoice", "ownSound", "chosenBy", "groupBasis", "reason"]
                                  .map((key) => [key, e[key]])
                                  .concat([["voices", witnessState(e.witnesses)]])
                                  .filter(([, value]) => value !== undefined)
                          ),
                      ] as const,
                  ]
                : [];
        })
    );
}

function witnessState(witnesses: unknown): string | undefined {
    const found = z
        .object({ state: z.string(), sound: z.object({ basis: z.string().optional() }).optional() })
        .safeParse(witnesses);
    return found.success ? [found.data.state, found.data.sound?.basis].filter(Boolean).join("/") : undefined;
}

/** One meeting in its replay home: the real finish with the arm's diarizer, then the shown name of every line. */
async function one(): Promise<void> {
    const replay = homedir();
    assert.ok(replay.startsWith("/private/") && basename(replay).startsWith("meeting-replay-"));
    const id = arm();
    const meeting = required("meeting");
    const store = new MeetingStore();
    assert.equal(store.root, genesisToolsDirIn(join(replay, "store"), "meetings"));
    const before = recordMode() === "as-is" ? await observe(store, meeting) : undefined;
    if (evidenceArm()?.alone) {
        await joinOwnPeople(store, meeting);
    }

    const sampler = sample();
    const diarized = substitute(modes.automatic, { operation: "diarize", adapter: id });
    const trial = sampler ? substitute(diarized, { operation: "sample", adapter: sampler }) : diarized;
    let recording: MeetingRun["recording"];
    let hearings: RecordingReport["hearings"] = [];
    const started = performance.now();
    const result = await runFinishIntent(
        { ref: meeting, intent: crypto.randomUUID(), mode: "automatic" },
        {
            store,
            onRecording: ({ hearings: heard, ...report }) => {
                recording = report;
                hearings = heard;
            },
        },
        trial
    );
    const wallMs = Math.round(performance.now() - started);
    const after = await observe(store, meeting);
    const run: MeetingRun = {
        meeting,
        arm: id,
        library: libraryMode(),
        librarySamples: Number(env.get("LIBRARY_SAMPLES") ?? 0),
        droppedSamples: Number(env.get("LIBRARY_DROPPED") ?? 0),
        otherMeetings: store.list().filter((other) => other.id !== meeting).length,
        parts: { ...trial.parts },
        commit: commit(),
        status: result.status,
        reasons: result.reasons.length,
        reasonTexts: result.reasons,
        wallMs,
        recording,
        before,
        questions: after.questions,
        lines: after.lines,
        unaligned: after.unaligned,
    };
    writeJson(benchPath("finish", args.label ?? id, `${meeting}.json`), run);
    const measured = join(store.folder(meeting), "evidence", KEPT_LINE_VOICES_FILE);
    if (existsSync(measured)) {
        mkdirSync(dirname(keptLineVoices(meeting)), { recursive: true, mode: 0o700 });
        copyFileSync(measured, keptLineVoices(meeting));
    }

    if (recording) {
        mkdirSync(benchPath("finish", args.label ?? id, "hearings"), { recursive: true, mode: 0o700 });
        writeJson(
            benchPath("finish", args.label ?? id, "hearings", `${meeting}.json`),
            dumpHearings({ meeting, sampler: recording.sampler, hearings })
        );
    }
}

function add(into: Tally, from: Tally): void {
    for (const key of Object.keys(into) as Array<keyof Tally>) {
        into[key] += from[key];
    }
}

/** One tally per part of the truth. The parts are never summed: ear truth and record truth are two numbers. */
type ByTruth<T> = Record<TruthPart, T>;

function byTruth<T>(make: (part: TruthPart) => T): ByTruth<T> {
    return { ear: make("ear"), record: make("record"), "one-line": make("one-line") };
}

const PART_TEXT: ByTruth<string> = {
    ear: "ear truth",
    record: "record truth",
    "one-line": "record truth, answers that name one line",
};

/** How the replay's lines read against each part of the meeting's truth. */
function scoreByTruth(input: {
    lines: readonly LineResult[];
    truth: ReturnType<typeof truthOf>;
    participants: readonly string[];
    canonical: (name: string) => string;
}): ByTruth<Tally> {
    const { truth, participants, ...rest } = input;
    const roster = [...participants, ...new Set([...truth.values()].map((row) => row.person))];
    return byTruth((part) => scoreMeeting({ ...rest, truth: truthPart(truth, part), roster }));
}

function tallyText(tally: Omit<Tally, "questions">): string {
    return (
        `${tally.lines} lines, right ${tally.right}, wrong ${tally.wrong}, no name ${tally.none} ` +
        `(guesses right ${tally.guessRight}, wrong ${tally.guessWrong}); named in any way: right ` +
        `${tally.right + tally.guessRight}, wrong ${tally.wrong + tally.guessWrong}, ` +
        `blank ${tally.none - tally.guessRight - tally.guessWrong}`
    );
}

interface MeetingScore {
    truth: ByTruth<Tally>;
    /** The lines that two ear answers name differently, scored by the first one. They are in no part of `truth`. */
    conflicts: Tally;
    questions: number;
    status: string;
    failed?: string;
    otherMeetings?: number;
    questionsBy?: Readonly<Record<string, number>>;
    evidence: ReturnType<typeof evidenceOf>;
}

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
    const labels = [...new Set(required("labels").split(","))];
    if (args.gate && labels.length < 2) {
        throw new Error("--gate compares labels: give the baseline and at least one other label.");
    }

    // Every label is checked before the first number is printed.
    const files = new Map(labels.map((label) => [label, finishedRunFiles(benchPath("finish", label))]));
    // A Map keeps the order of --labels; an object would put a numeric label first and change the baseline.
    const report = new Map<
        string,
        { meetings: Record<string, MeetingScore>; total: ByTruth<Tally>; conflicts: Tally; questions: number }
    >();
    for (const label of labels) {
        const dir = benchPath("finish", label);
        const total = byTruth(emptyTally);
        const conflicts = emptyTally();
        let questions = 0;
        const meetings: Record<string, MeetingScore> = {};
        for (const file of files.get(label)!) {
            const run = readJson<MeetingRun>(join(dir, file));
            const read = {
                lines: run.lines,
                participants: source.read(run.meeting)?.participants.map((p) => p.name) ?? [],
                canonical,
            };
            const tallies = scoreByTruth({ ...read, truth: truthOf(truth, run.meeting) });
            const disputed = scoreByTruth({ ...read, truth: conflictTruth(truth, run.meeting) }).ear;
            add(conflicts, disputed);
            const evidence = evidenceOf(run);
            meetings[run.meeting] = {
                truth: tallies,
                conflicts: disputed,
                questions: run.questions?.total ?? 0,
                status: run.failed ?? run.status,
                ...(run.failed ? { failed: run.failed } : {}),
                otherMeetings: run.otherMeetings,
                questionsBy: run.questions?.by,
                evidence,
            };
            questions += run.questions?.total ?? 0;
            out.log.info(
                `${label} ${run.meeting}: questions ${run.questions ? run.questions.total : "not recorded"}, ` +
                    `${run.failed ?? run.status}`
            );
            for (const part of TRUTH_PARTS) {
                add(total[part], tallies[part]);
                out.log.info(`  ${PART_TEXT[part]}: ${tallyText(tallies[part])}`);
            }

            out.log.info(`  evidence ${SafeJSON.stringify(evidence)}`);
        }

        report.set(label, { meetings, total, conflicts, questions });
        out.log.info(`${label} total: questions ${questions}`);
        for (const part of TRUTH_PARTS) {
            out.log.info(`  ${PART_TEXT[part]}: ${tallyText(total[part])}`);
        }

        const first = { ...total.ear };
        add(first, conflicts);
        out.log.info(`  conflict: ${conflicts.lines} lines that two ear answers name differently, in no count above`);
        out.log.info(`  ear truth if the first answer of a conflict counted (the rule before): ${tallyText(first)}`);
    }

    // The first label is the baseline of the others. Record truth never fails a change: it is printed above.
    const [baseline, ...others] = [...report];
    const health = (meetings: Record<string, MeetingScore>) =>
        Object.fromEntries(
            Object.entries(meetings).map(([meeting, { failed, evidence, otherMeetings }]) => [
                meeting,
                {
                    failed,
                    unavailable: evidence.unavailable,
                    homeless: evidence.excludedBy["source-meeting-missing"],
                    otherMeetings,
                },
            ])
        );
    for (const [label, { total, meetings }] of others) {
        const refused = [
            ...incomparable({ before: health(baseline![1].meetings), after: health(meetings) }),
            ...earGate({ before: baseline![1].total.ear, after: total.ear }),
        ];
        out.log.info(
            `gate on ear truth, ${label} against ${baseline![0]}: ${refused.length ? refused.join("; ") : "holds"}`
        );
        const open = unguarded(
            Object.fromEntries(Object.entries(meetings).map(([meeting, one]) => [meeting, one.truth.ear]))
        );
        if (open.length) {
            out.log.warn(`no ear truth guards ${open.length} of its meetings: ${open.join(", ")}`);
        }

        if (refused.length && args.gate) {
            process.exitCode = 1;
        }
    }

    if (args.out) {
        writeJson(resolve(args.out), {
            scoredAt: new Date().toISOString(),
            commit: commit(),
            labels,
            report: Object.fromEntries(report),
        });
    }
}

type Truth = Omit<Tally, "questions">;

function withoutQuestions({ questions: _questions, ...rest }: Tally): Truth {
    return rest;
}

interface Side {
    questions: number;
    speakerQuestions: number;
    dispositions: Record<string, number>;
    truth: ByTruth<Truth>;
}

interface MeetingRehearsal {
    status: string;
    wallSeconds: number;
    analysis: number;
    invalid?: string;
    before?: Side;
    after: Side;
    afterByRules: Record<string, number>;
    changed: number[];
    library: { samples: number; dropped: number; mode: string };
    recording?: {
        detector: string;
        sampler: string;
        profiles?: NonNullable<MeetingRun["recording"]>["profiles"];
        groupVoices?: number;
        unavailable: string[];
    };
}

function sideOf(input: { questions?: QuestionSummary; lines: readonly LineResult[]; truth: ByTruth<Tally> }): Side {
    const asked = input.questions?.asked ?? [];
    return {
        questions: input.questions?.total ?? 0,
        speakerQuestions: asked.filter((question) => question.about === "speaker").length,
        dispositions: countBy(input.lines, (line) => line.disposition),
        truth: byTruth((part) => withoutQuestions(input.truth[part])),
    };
}

function addCounts<K extends string>(into: Record<K, number>, from: Readonly<Record<K, number>>): void {
    for (const key of Object.keys(from) as K[]) {
        into[key] = (into[key] ?? 0) + from[key];
    }
}

function emptySide(): Side {
    return {
        questions: 0,
        speakerQuestions: 0,
        dispositions: {},
        truth: byTruth(() => withoutQuestions(emptyTally())),
    };
}

function addSide(into: Side, from: Side): void {
    into.questions += from.questions;
    into.speakerQuestions += from.speakerQuestions;
    addCounts(into.dispositions, from.dispositions);
    for (const part of TRUTH_PARTS) {
        addCounts(into.truth[part], from.truth[part]);
    }
}

/** `key a -> b` per key of either side, keys sorted; a missing before side prints `?`. */
function delta(before: Readonly<Record<string, number>> | undefined, after: Readonly<Record<string, number>>): string {
    const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after)])].sort();
    return keys.map((key) => `${key} ${before ? (before[key] ?? 0) : "?"} -> ${after[key] ?? 0}`).join(", ");
}

function counts(row: Readonly<Record<string, number>>): string {
    const keys = Object.keys(row).sort();
    return keys.length ? keys.map((key) => `${key} ${row[key]}`).join(", ") : "none";
}

function printSides(input: {
    before?: Side;
    after: Side;
    afterByRules: Readonly<Record<string, number>>;
    changed: string;
}): void {
    const { before, after } = input;
    out.log.info(
        `  open questions ${before?.questions ?? "?"} -> ${after.questions}, about speaker ` +
            `${before?.speakerQuestions ?? "?"} -> ${after.speakerQuestions}`
    );
    out.log.info(`  open after the finish by rules: ${counts(input.afterByRules)}`);
    out.log.info(`  lines by disposition: ${delta(before?.dispositions, after.dispositions)}`);
    for (const part of TRUTH_PARTS) {
        out.log.info(`  ${PART_TEXT[part]}: ${delta(before?.truth[part], after.truth[part])}`);
    }

    out.log.info(`  changed person-confirmed lines: ${input.changed}`);
}

/** Before -> after of an `--record as-is` label: is a finish safe on the meetings as they are? */
function rehearsal(): void {
    const source = sourceStore();
    const canonical = canonicalNames(source.root);
    const truth = ledger();
    const label = required("labels");
    const dir = benchPath("finish", label);
    const meetings: Record<string, MeetingRehearsal> = {};
    const total = {
        meetings: 0,
        invalid: 0,
        analysis: 0,
        wallSeconds: 0,
        before: emptySide(),
        after: emptySide(),
        changed: 0,
    };
    const totalByRules: Record<string, number> = {};
    for (const file of finishedRunFiles(dir)) {
        const run = readJson<MeetingRun>(join(dir, file));
        const lines = truthOf(truth, run.meeting);
        const participants = source.read(run.meeting)?.participants.map((p) => p.name) ?? [];
        const tally = (rows: readonly LineResult[]) =>
            scoreByTruth({ lines: rows, truth: lines, participants, canonical });
        const analysis = analysisMisses(run.reasonTexts ?? []);
        const invalid = invalidity({ failed: run.failed, analysis, observedBefore: run.before !== undefined });
        const before = run.before
            ? sideOf({ questions: run.before.questions, lines: run.before.lines, truth: tally(run.before.lines) })
            : undefined;
        const after = sideOf({ questions: run.questions, lines: run.lines, truth: tally(run.lines) });
        const afterByRules = countBy(run.questions?.asked ?? [], rulesKey);
        const changed = run.before ? changedLines({ before: run.before.lines, after: run.lines }) : [];
        const recording = run.recording;
        const row: MeetingRehearsal = {
            status: run.failed ?? run.status,
            wallSeconds: Math.round(run.wallMs / 1000),
            analysis,
            ...(invalid ? { invalid } : {}),
            before,
            after,
            afterByRules,
            changed,
            library: { samples: run.librarySamples, dropped: run.droppedSamples, mode: run.library },
            recording: recording
                ? {
                      detector: recording.detector,
                      sampler: recording.sampler,
                      profiles: recording.profiles,
                      groupVoices: recording.groupVoices,
                      unavailable: [...new Set(recording.unavailable)],
                  }
                : undefined,
        };
        meetings[run.meeting] = row;
        total.meetings += 1;
        total.invalid += invalid ? 1 : 0;
        total.analysis += analysis;
        total.wallSeconds += row.wallSeconds;
        total.changed += changed.length;
        if (!invalid && before) {
            addSide(total.before, before);
            addSide(total.after, after);
            addCounts(totalByRules, afterByRules);
        }

        out.log.info(
            `${label} ${run.meeting}: status ${row.status}, ${row.wallSeconds} s, analysis unavailable ${analysis}, ` +
                `library ${row.library.mode} (${row.library.samples} samples, ${row.library.dropped} dropped), ` +
                `unaligned lines ${run.before?.unaligned ?? "?"} -> ${run.unaligned ?? "?"}`
        );
        if (invalid) {
            out.log.info(`  INVALID: ${invalid}`);
        }

        printSides({
            before,
            after,
            afterByRules,
            changed: changed.length ? `${changed.length} (lines ${changed.join(", ")})` : "0",
        });
        out.log.info(
            `  recording ${
                row.recording
                    ? SafeJSON.stringify({
                          detector: row.recording.detector,
                          sampler: row.recording.sampler,
                          profiles: row.recording.profiles,
                          groupVoices: row.recording.groupVoices,
                          unavailable: row.recording.unavailable,
                      })
                    : "not reported"
            }`
        );
    }

    out.log.info(
        `${label} total: ${total.meetings} meetings, ${total.invalid} invalid (left out of the sums below), ` +
            `analysis unavailable ${total.analysis}, ${total.wallSeconds} s`
    );
    if (total.invalid) {
        out.log.info(`  INVALID: ${total.invalid} of ${total.meetings} meetings`);
    }

    printSides({
        before: total.before,
        after: total.after,
        afterByRules: totalByRules,
        changed: String(total.changed),
    });
    if (args.out) {
        writeJson(resolve(args.out), {
            scoredAt: new Date().toISOString(),
            commit: commit(),
            label,
            meetings,
            total: { ...total, afterByRules: totalByRules },
        });
    }

    if (rehearsalFails(total)) {
        process.exitCode = 1;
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
    case "rehearsal":
        rehearsal();
        break;
    default:
        throw new Error("usage: finish.ts run|one|score|rehearsal (see the header of this file)");
}
