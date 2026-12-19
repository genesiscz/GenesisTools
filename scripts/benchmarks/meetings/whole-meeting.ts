import assert from "node:assert/strict";
import {
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { env } from "@genesiscz/utils/env";
import { sha256File } from "@genesiscz/utils/fs/hash";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { readEchoCache } from "@genesiscz/utils/meetings/echo";

import { MeetingStore, meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";

import { z } from "zod";
import { RecordingCapture } from "../../../src/meetings/lib/engine/diarization/RecordingCapture";
import type { RecordingReport } from "../../../src/meetings/lib/engine/input/RecordingInputs";
import type { ModeName } from "../../../src/meetings/lib/engine/modes";
import { channels } from "../../../src/meetings/lib/engine/signal/ChannelEvidence";
import { type FinishContext, type FinishResult, finishMeeting } from "../../../src/meetings/lib/finish";
import { runFinishIntent } from "../../../src/meetings/lib/finish-intent";
import { OpenedMeeting } from "../../../src/meetings/lib/opened-meeting";
import { readSourceCopy } from "../../../src/meetings/lib/source-copy";
import { localCompletionSource, sourceRefOf } from "../../../src/meetings/lib/sources";
import { applySuggestionChanges, SUGGEST_RULES } from "../../../src/meetings/lib/suggest";
import { previewSuggestions } from "../../../src/meetings/lib/suggest-run";
import { observeCall } from "../../../src/meetings/lib/testing/behavior-driver";
import { MICROPHONE_QUESTION } from "../../../src/meetings/lib/voice-readiness";
import { readJson, writeReceipt } from "./regression-inputs";
import { blindSourceRecord, priorHistory, replayLayout } from "./replay-source";
import { observeSpeakers, publishedActions } from "./whole-observations";
import { trialMode } from "./whole-variants";

const requiredFiles = [
    "meeting.json",
    "source-copy/meeting.json",
    "source-copy/evidence.json",
    "source-copy/clock.json",
    "recording.ogg",
] as const;
const screen = ["frames.jsonl", "ocr.jsonl"] as const;
const allFiles = [
    "meeting.json",
    "source-copy/meeting.json",
    "source-copy/evidence.json",
    "source-copy/clock.json",
    "recording.ogg",
    ...screen,
    "energy.bin",
    "echo.json",
] as const;
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const filesSchema = z.record(z.enum(allFiles), sha);
const manifest = z.discriminatedUnion("version", [
    z.strictObject({ version: z.literal(1), role: z.literal("unreviewed-copy"), files: filesSchema }),
    z.strictObject({
        version: z.literal(2),
        role: z.enum(["source-only", "declared-seats"]),
        files: z.partialRecord(z.enum(allFiles), sha),
        history: sha.optional(),
    }),
]);

function included(pin: z.infer<typeof manifest>) {
    if (
        requiredFiles.some((file) => !pin.files[file]) ||
        (!pin.files["energy.bin"] && (pin.version !== 2 || Boolean(pin.files["echo.json"]))) ||
        Boolean(pin.files["frames.jsonl"]) !== Boolean(pin.files["ocr.jsonl"])
    ) {
        throw new Error("Missing required evidence or unpaired capture indexes");
    }
    return allFiles.filter((file) => pin.files[file] !== undefined);
}

function verify({ folder, file, digest }: { folder: string; file: string; digest: string }) {
    const target = join(folder, file);
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.nlink !== 1 || realpathSync(target) !== target || sha256File(target) !== digest) {
        throw new Error("Missing, shared, linked or altered replay input");
    }
}

/** Copy a closed allowlist into a new private home. No files discovered by a source record path are opened. */
export function stageCase(folder: string, scratch: string, history?: string) {
    const pin = manifest.parse(readJson(join(folder, "manifest.json")));
    if ((history && pin.version !== 2) || (pin.version === 2 && pin.history)) {
        throw new Error("The history comparison requires a blank historical case");
    }
    const data = join(scratch, "case");
    mkdirSync(join(data, "source-copy"), { recursive: true, mode: 0o700 });
    for (const file of included(pin)) {
        verify({ folder, file, digest: pin.files[file]! });
        if (pin.version === 2 && file === "meeting.json") {
            continue;
        }
        copyFileSync(join(folder, file), join(data, file));
        verify({ folder: data, file, digest: pin.files[file]! });
    }
    if (pin.version === 2) {
        const original = meetingRecordSchema.parse(readJson(join(folder, "meeting.json")));
        const ref = sourceRefOf(original);
        const copy = ref && readSourceCopy(data, "meeting", ref);
        assert.ok(copy && copy.sha256 === sha256Json(copy.value), "Invalid historical transcript");
        const blank = blindSourceRecord({ original, source: copy.value, withSeats: pin.role === "declared-seats" });
        if (!pin.files["energy.bin"]) {
            delete blank.evidence;
        }
        if (history) {
            const file = realpathSync(history);
            const stat = lstatSync(history);
            assert.ok(
                file === resolve(history) && stat.isFile() && stat.nlink === 1,
                "Historical library needs an isolated copy"
            );
            const digest = sha256File(file);
            const subset = priorHistory(
                readJson(file),
                { ...original, start: copy.value.start },
                pin.files["recording.ogg"]!
            );
            assert.equal(sha256File(file), digest, "Voice archive changed during capture");
            writeReceipt(join(data, "prior.json"), subset);
            pin.history = sha256File(join(data, "prior.json"));
            blank.project = original.project;
        }
        writeReceipt(join(data, "meeting.json"), blank);
        verify({ folder, file: "meeting.json", digest: pin.files["meeting.json"]! });
        pin.files["meeting.json"] = sha256File(join(data, "meeting.json"));
    }
    writeReceipt(join(data, "manifest.json"), pin);
    return sha256Json(pin);
}

/** Real packet lifecycle on a disposable case. A scripted abstention tests recovery,
 * never the accuracy of an independent listener. No answer key enters this process. */
async function exerciseContinuation(store: MeetingStore, meeting: string, packet: NonNullable<FinishResult["packet"]>) {
    const original = store.read(meeting)!;
    const review = {
        sourceRevision: packet.sourceRevision,
        packetId: packet.packetId,
        observations: packet.targets.map(({ targetId }) => ({ targetId, answer: { kind: "unclear" as const } })),
    };
    const submission = { mode: "three-pass" as const, ref: meeting, intent: crypto.randomUUID(), review };
    const invalid = await finishMeeting(
        { ...submission, intent: crypto.randomUUID(), review: { ...review, packetId: "changed" } },
        { store }
    );
    assert.ok(invalid.status === "conflict" && !invalid.committed);
    assert.deepEqual(store.read(meeting), original);
    const start = performance.now();
    const result = await finishMeeting(submission, {
        store,
        onRecording() {
            throw new Error("Resume repeated the detector");
        },
    });
    assert.ok(
        result.status === "partial" && result.committed && result.document,
        "An abstention requires an explicit partial publication"
    );
    assert.equal(result.document.digest, sha256File(result.document.path));
    const remaining = result.reasons.filter((reason) => reason.startsWith("Independent review unresolved")).length;
    assert.equal(remaining, review.observations.length);
    const saved = store.read(meeting)!;
    assert.equal(saved.items.filter((item) => item.status === "confirmed").length, 0);
    assert.deepEqual(await finishMeeting(submission, { store }), result);
    assert.deepEqual(store.read(meeting), saved);
    return {
        observations: remaining,
        submitted: "unclear",
        status: result.status,
        retryMatched: true,
        wrongPacketRefused: true,
        elapsedMs: performance.now() - start,
    };
}

export async function replayWhole(scratch: string, mode: ModeName, seatDrill = false, variant?: string) {
    const trial = trialMode({
        scratch,
        mode,
        variant,
        captured: !seatDrill && existsSync(join(scratch, "turns.json")),
    });
    const data = join(scratch, "case");
    const pin = manifest.parse(readJson(join(data, "manifest.json")));
    const input = sha256Json(pin);
    for (const file of included(pin)) {
        verify({ folder: data, file, digest: pin.files[file]! });
    }
    const history = pin.version === 2 ? pin.history : undefined;
    const original = meetingRecordSchema.parse(readJson(join(data, "meeting.json")));
    const ref = sourceRefOf(original);
    const audio = ref && original.audio?.sources[ref.sourceId];
    if (
        !ref ||
        !audio ||
        audio.pieces ||
        original.join ||
        original.items.length ||
        original.dictionary ||
        (pin.version === 2 && (original.attendance || original.sections)) ||
        original.evidence?.voice ||
        original.voiceRootMeeting ||
        (pin.role === "source-only" && original.seats) ||
        Boolean(original.project) !== Boolean(history) ||
        Object.keys(original.speakers.labels).length ||
        original.speakers.assignments?.length ||
        audio.sourceMeetingId !== ref.sourceMeetingId ||
        audio.sha256 !== pin.files["recording.ogg"]
    ) {
        throw new Error("Expected one unscored recording without enrollment, answers or prior assignments");
    }
    for (const part of ["meeting", "evidence", "clock"] as const) {
        const saved = readSourceCopy(data, part, ref);
        assert.ok(saved?.value && saved.sha256 === sha256Json(saved.value), "Source copy mismatch");
    }
    const store = new MeetingStore();
    assert.equal(realpathSync(env.tools.getHome()), join(scratch, "store"));
    assert.equal(store.root, genesisToolsDirIn(join(scratch, "store"), "meetings"));
    if (history) {
        verify({ folder: data, file: "prior.json", digest: history });
        const bank = join(store.root, "voice-library");
        mkdirSync(bank, { mode: 0o700, recursive: true });
        copyFileSync(join(data, "prior.json"), join(bank, "library.json"));
        verify({ folder: bank, file: "library.json", digest: history });
    }
    const id = "unreviewed";
    const dir = store.folder(id);
    mkdirSync(join(dir, "source-copy"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, "evidence"), { mode: 0o700 });
    for (const file of [
        "source-copy/meeting.json",
        "source-copy/evidence.json",
        "source-copy/clock.json",
        "frames.jsonl",
        "ocr.jsonl",
    ]) {
        if (!screen.some((key) => key === file) || pin.files["frames.jsonl"]) {
            copyFileSync(join(data, file), join(dir, file));
        }
    }
    const path = join(data, "recording.ogg");
    const stat = statSync(path);
    assert.equal(stat.size, audio.bytes);
    const record = meetingRecordSchema.parse({
        ...original,
        id,
        context: [],
        history: [],
        assign: undefined,
        recording: original.recording && { ...original.recording, framesDir: undefined, audio: undefined },
        audio: { sources: { [ref.sourceId]: { ...audio, path } } },
    });
    writeFileSync(store.path(id), SafeJSON.stringify(record), { mode: 0o600, flag: "wx" });
    const cold = !pin.files["energy.bin"];
    if (!cold) {
        copyFileSync(join(data, "energy.bin"), join(dir, "evidence", "energy.bin"));
    }
    const layout = record.evidence?.channels?.layout ?? "unknown";
    assert.ok(cold || record.evidence?.channels);
    if (pin.files["echo.json"]) {
        // The exported cache must identify the original media, including its original file stamp.
        const echo = z
            .object({ source: z.string() })
            .passthrough()
            .parse(readJson(join(data, "echo.json")));
        const [originalPath, bytes, originalStamp] = z
            .tuple([z.string(), z.number(), z.number()])
            .parse(SafeJSON.parse(echo.source, { strict: true }));
        assert.equal(originalPath, audio.path);
        assert.equal(bytes, stat.size);
        assert.ok(originalStamp > 0);
        const cachePath = join(dir, "evidence", "echo.json");
        writeReceipt(cachePath, { ...echo, source: SafeJSON.stringify([path, stat.size, stat.mtimeMs]) });
        assert.ok(layout !== "unknown" && (await readEchoCache({ cachePath, audioPath: path, layout })));
    }
    const start = performance.now();
    const before = store.read(id)!;
    const linked = await localCompletionSource(before, store);
    const opened = OpenedMeeting.of(store, before, linked);
    const source = await opened.meeting();
    const seconds = (Date.parse(source.end ?? "") - Date.parse(source.start)) / 1000;
    assert.ok(seconds > 0 && source.transcript.length);
    const measured = cold
        ? "unknown"
        : replayLayout(
              pin.version,
              layout,
              (await opened.energy()).calibration?.layout,
              Boolean(pin.files["echo.json"])
          );
    const initial = await observeCall({ store, record: before, linked });
    assert.ok(
        !initial.receipts.length && Boolean(initial.samples.length) === Boolean(history) && !initial.questions.length
    );
    let status: string = "planned";
    let packet: number | undefined;
    let pending: FinishResult["packet"];
    let originalDocument: FinishResult["document"];
    let documentBytes: number | undefined;
    let actions: ReturnType<typeof publishedActions> | undefined;
    let warnings: readonly string[];
    let hearings: RecordingReport["hearings"] = [];
    let acoustic:
        | (Omit<RecordingReport, "hearings"> & {
              counts: Record<string, number>;
              selections: string;
              sourceRows: number;
              selectedSamples: number;
          })
        | undefined;
    if (mode === "automatic" || mode === "three-pass") {
        const params = { ref: id, mode, intent: crypto.randomUUID() };
        const finish = (context: FinishContext) =>
            trial ? runFinishIntent({ ...params, mode: "automatic" }, context, trial) : finishMeeting(params, context);
        const result = await finish({
            store,
            capture: existsSync(join(scratch, "turns.json"))
                ? RecordingCapture.read(readJson(join(scratch, "turns.json")))
                : undefined,
            onRecording: ({ hearings: measuredRows, ...report }) => {
                hearings = measuredRows;
                const counts: Record<string, number> = {};
                for (const row of hearings) {
                    counts[row.kind] = (counts[row.kind] ?? 0) + 1;
                }
                acoustic = {
                    ...report,
                    counts,
                    sourceRows: hearings.length,
                    selections: sha256Json(hearings.map((row) => [row.index, row.digest])),
                    selectedSamples: hearings.reduce((n, row) => n + (row.selectedSamples ?? row.samples), 0),
                };
            },
        });
        status = result.status;
        warnings = result.reasons;
        if (result.status === "review") {
            assert.ok(mode === "three-pass" && result.packet && !result.committed);
            packet = result.packet.targets.length;
            pending = result.packet;
            assert.deepEqual(store.read(id), before);
        } else {
            assert.ok(result.document && result.committed, "No local publication");
            assert.equal(sha256File(result.document.path), result.document.digest);
            originalDocument = result.document;
            documentBytes = statSync(result.document.path).size;
            actions = publishedActions(readFileSync(result.document.path, "utf8"));
            // This run starts with no human corrections. A raw provider name or
            // automatic prediction must never make that person own a commitment.
            assert.equal(actions.count, actions.unassigned, "Unconfirmed action owner");
            assert.equal(actions.headings, source.transcript.length, "Published transcript lost a line");
        }
        assert.deepEqual(await finish({ store }), result);
        if (trial) {
            assert.equal(acoustic?.sampler, trial.parts.sample, "Trial did not reach the recording sampler");
            assert.equal(
                (await finishMeeting(params, { store })).status,
                "conflict",
                "A trial must not reuse a standard receipt"
            );
        }
    } else {
        const result = await previewSuggestions({
            store,
            record: before,
            opened,
            mode,
            rules: [...SUGGEST_RULES],
            wordCheck: "off",
        });
        warnings = result.warnings;
        assert.deepEqual(store.read(id), before);
        await store.update(id, { command: "suggest", change: "Isolated replay" }, (draft) =>
            applySuggestionChanges(draft, result.changes)
        );
    }
    const reopened = new MeetingStore();
    const saved = reopened.read(id)!;
    if (cold) {
        for (const name of ["energy.bin", "echo.json"]) {
            assert.equal(existsSync(join(dir, "evidence", name)), false, "A cold preview wrote to the meeting");
        }
    }
    const observed = await observeCall({ store: reopened, record: saved, linked });
    assert.equal(initial.library, observed.library);
    if (history) {
        verify({ folder: join(store.root, "voice-library"), file: "library.json", digest: history });
    }
    assert.deepEqual(observed.receipts, []);
    // Suggested spellings can legitimately change the preview. Neither these suggestions nor
    // blocked speaker decisions can rewrite a source word in the confirmed-only document reader.
    const committed = await observeCall({ store: reopened, record: saved, linked, withSuggested: false });
    assert.equal(
        sha256Json(initial.lines.map((l) => l.text)),
        sha256Json(committed.lines.map((l) => l.text)),
        "Published source words changed"
    );
    assert.equal(initial.lines.length, observed.lines.length);
    for (const file of ["source-copy/meeting.json", "source-copy/evidence.json", "source-copy/clock.json"] as const) {
        verify({ folder: dir, file, digest: pin.files[file]! });
    }
    const proposedEdits = observed.lines.filter((l, i) => l.text !== initial.lines[i]?.text).length;
    assert.equal(sha256File(path), audio.sha256);
    const open = observed.questions.filter((q) => q.state === "suggested");
    const occupancyQuestions = warnings.filter((w) => w.startsWith(MICROPHONE_QUESTION)).length;
    const count = (kind: string) => observed.lines.filter((l) => l.disposition === kind).length;
    if (cold && packet === undefined && acoustic?.layout && acoustic.layout !== "unknown") {
        // Reconstruct independently only after the engine has committed and proven that it wrote no caches.
        await opened.previewChannels(channels.create("measured"));
        assert.equal((await opened.energy()).calibration?.layout, acoustic.layout);
    }
    const audit =
        packet === undefined ? await observeSpeakers({ opened, record, saved, observed, hearings }) : undefined;
    const observations = audit?.observations ?? [];
    const usage = process.resourceUsage();
    const elapsedMs = performance.now() - start;
    const drill = pending && (await exerciseContinuation(reopened, id, pending));
    async function checkOccupancy() {
        assert.ok(mode === "automatic" && !history && !before.seats && occupancyQuestions === 1 && originalDocument);
        const users = before.participants.filter((p) => p.self);
        assert.equal(users.length, 1);
        const { DecisionJournal } = await import("../../../src/meetings/lib/decision-journal");
        const journal = new DecisionJournal({ store: reopened, ledger: () => {} });
        const actor = { kind: "cli" as const };
        const { entry } = await journal.apply({
            meeting: id,
            actor,
            action: { kind: "set", seatsIfAbsent: true, seats: { room: [users[0]!.name], remote: [] } },
        });
        assert.ok(entry);
        const again = async (reverted: boolean) => {
            const next = await finishMeeting(
                { ref: id, intent: crypto.randomUUID(), mode },
                {
                    store: reopened,
                    capture: RecordingCapture.read(readJson(join(scratch, "turns.json"))),
                }
            );
            assert.ok(next.document && next.committed);
            assert.equal(sha256File(originalDocument!.path), originalDocument!.digest);
            const view = await observeCall({ store: reopened, record: reopened.read(id)!, linked });
            assert.equal(view.library, initial.library);
            assert.deepEqual(
                view.receipts.map(({ action, undo, items }) => [action, undo, items]),
                reverted
                    ? [
                          ["set", null, []],
                          ["revert", 0, []],
                      ]
                    : [["set", null, []]]
            );
            const claims = publishedActions(readFileSync(next.document.path, "utf8"));
            assert.equal(claims.count, claims.unassigned);
            return {
                supported: view.lines.filter((l) => l.disposition === "supported").length,
                questions: view.questions.filter((q) => q.state === "suggested").length,
                setup: next.reasons.filter((r) => r.startsWith(MICROPHONE_QUESTION)).length,
                projection: sha256Json(view.lines.map((l) => [l.disposition, l.name])),
            };
        };
        const solo = await again(false);
        assert.equal(solo.setup, 0);
        await journal.revert({ meeting: id, actor, token: entry.token });
        assert.equal(reopened.read(id)?.seats, undefined);
        const undone = await again(true);
        assert.equal(undone.setup, 1);
        const original = sha256Json(observed.lines.map((l) => [l.disposition, l.name]));
        assert.equal(undone.projection, original, "Undo changed labels after planning");
        assert.equal(undone.questions, open.length, "Undo changed the number of open questions");
        assert.equal(sha256File(path), pin.files["recording.ogg"]);
        return { solo, undone, original };
    }
    const seatRehearsal = seatDrill ? await checkOccupancy() : undefined;
    if (drill) {
        const after = await observeCall({ store: reopened, record: reopened.read(id)!, linked });
        assert.equal(after.library, initial.library);
        assert.deepEqual(after.receipts, []);
        assert.equal(sha256File(path), audio.sha256);
    }
    return {
        ...(drill ? { drill } : {}),
        ...(seatRehearsal ? { seatRehearsal } : {}),
        version: 1,
        observations,
        rosterSize: record.participants.length,
        scope: pin.role,
        ...(trial ? { variant, parts: trial.parts } : {}),
        ...(history ? { history: { digest: history, samples: initial.samples.length } } : {}),
        cold,
        channels: acoustic?.layout ?? measured,
        storedChannels: layout,
        actions,
        acoustic,
        ...audit?.summary,
        echoAvailable: Boolean(pin.files["echo.json"]),
        screenAvailable: Boolean(pin.files["frames.jsonl"]),
        input,
        mode,
        seconds,
        sourceLines: source.transcript.length,
        status,
        packet,
        documentBytes,
        published: Boolean(documentBytes),
        unchangedAudio: true,
        proposedEdits,
        learned: 0,
        correctness: "unscored",
        ...(packet === undefined
            ? {
                  openQuestions: open.length,
                  occupancyQuestions,
                  perHour: ((open.length + occupancyQuestions) * 3600) / seconds,
                  targets: new Set(open.flatMap((q) => q.targets)).size,
                  supported: count("supported"),
                  confirmed: count("confirmed"),
                  guessed: count("guess"),
                  mixed: count("mixed"),
                  unresolved: count("unknown"),
                  source: count("source"),
                  terms: observed.terms.length,
              }
            : {}),
        warnings: warnings.length,
        missingPitch: warnings.some((w) => w.includes("Voice change points unavailable")),
        elapsedMs,
        cpuMicros: usage.userCPUTime + usage.systemCPUTime,
        maxRSS: usage.maxRSS,
    };
}
