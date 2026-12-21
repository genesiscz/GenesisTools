import { isDeepStrictEqual } from "node:util";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { MeetingsConfigStore, projectNameSchema, type VoiceGuessSource } from "@genesiscz/utils/meetings/config";
import {
    type MeetingRecord,
    missingMeetingText,
    type SpeakerAssignment,
    voiceRootMeeting,
} from "@genesiscz/utils/meetings/record";
import { meetingVoiceOwner, readVoiceLibrary, sourceForVoicePrint } from "@genesiscz/utils/meetings/voice-library";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { DecisionJournal } from "./decision-journal";
import { admitsGuess, voiceGuessSource } from "./engine/learning/guess-sources";
import { resolveMode } from "./engine/modes/resolve";
import { recordPeople } from "./listen-answers";
import { OpenedMeeting } from "./opened-meeting";
import { errorText } from "./shared";
import { overriddenSince } from "./speaker-assign";
import {
    answeredVoiceTargets,
    assignedVoiceTargets,
    type HeardLine,
    journalVoices,
    prepareVoicePrints,
    type VoicePrintChange,
    type VoiceSourceChecks,
    type VoiceTarget,
    voiceLineVersions,
    voiceOrigin,
} from "./voice-samples";
import type { VoicesAccess } from "./voices";

export interface BackfillRow {
    meeting: string;
    person: string | null;
    added: number;
    present: number;
    skipped: Record<string, number>;
}

interface BackfillDecision extends VoiceTarget {
    changes: VoicePrintChange[];
    skipped?: string;
    missing?: number;
    refusals?: Map<string, number>;
}

/** Words a name abbreviates with a period (`Dr. Ada Example`), lower case. A single letter is an initial. */
const NAME_ABBREVIATIONS = new Set(["mr", "mrs", "ms", "mx", "dr", "prof", "st", "jr", "sr"]);
/** A suffix a name sets off with a comma: `Bob Example, Jr.`. */
const NAME_SUFFIX = /^\s+(?:jr|sr|ii|iii|iv)\.?(?:\s|$)/i;

/**
 * Answers saved before free text was parsed into people (I6) can hold a whole sentence as the speaker, and the record
 * then lists that sentence as a confirmed speaker, so the record's own speakers cannot veto it. A name that an
 * independent source lists (`known`: the participants and the attendance) is one person. Otherwise a name has at most
 * six words, and its punctuation before a space is a period after an initial or a title (`J. R. Example`,
 * `Dr. Example`) or a comma before a suffix (`Bob Example, Jr.`); any other is a sentence's.
 */
export function looksLikeOnePerson(name: string, known: readonly string[] = []): boolean {
    if (known.some((person) => sameName(person, name))) {
        return true;
    }

    if (name.trim().split(/\s+/).length > 6) {
        return false;
    }

    for (const match of name.matchAll(/([^\s.?!,;:]*)([.?!,;:])(?=\s)/g)) {
        const [, word = "", mark] = match;
        const rest = name.slice(match.index + match[0].length);
        const initial = mark === "." && (word.length === 1 || NAME_ABBREVIATIONS.has(word.toLowerCase()));
        if (!initial && !(mark === "," && NAME_SUFFIX.test(rest))) {
            return false;
        }
    }

    return true;
}

/** Whether an assignment still stands as the entry gave it: not undone, not given to another person, not overridden. */
function assignmentStands(record: MeetingRecord, entry: BackfillDecision["entry"], id: string): boolean {
    const after = entry.assignments?.find((row) => row.id === id)?.after;
    const now: readonly SpeakerAssignment[] = record.speakers.assignments ?? [];
    return !!after && now.some((row) => isDeepStrictEqual(row, after)) && !overriddenSince(now, after);
}

/**
 * The sampler's clean window of each line (by transcript index) of a meeting: the finish run's recording stage, as a
 * preview that writes nothing. A line the sampler did not hear as one whole voice has no key.
 */
async function finishCleanWindows(
    access: VoicesAccess,
    record: MeetingRecord,
    signal?: AbortSignal
): Promise<ReadonlyMap<number, HeardLine>> {
    // The finish engine is loaded only for a backfill of ear-named lines.
    const [{ previewForFinish }, { MeetingEngine }] = await Promise.all([
        import("./suggest-run"),
        import("./engine/MeetingEngine"),
    ]);
    const config = await (access.config?.() ?? new MeetingsConfigStore(access.store.storage).read());
    const mode = resolveMode({ command: "finish", record, config });
    const opened = OpenedMeeting.of(access.store, record, access.linkedSource?.(record), config);
    const result = await previewForFinish({
        store: access.store,
        record,
        opened,
        rules: ["speakers"],
        engine: MeetingEngine.named(mode.mode),
        signal,
    });
    return new Map(
        (result.recording?.hearings ?? []).flatMap((row) =>
            row.cleanWindow
                ? [
                      [
                          row.index,
                          { seat: row.side, fromSec: row.fromSec, toSec: row.toSec, earNamed: row.earNamed },
                      ] as const,
                  ]
                : []
        )
    );
}

async function prepareDecisions(
    access: VoicesAccess,
    journal: DecisionJournal,
    record: MeetingRecord,
    dryRun: boolean,
    job: LearningRun,
    checks: VoiceSourceChecks
) {
    const owners = new Map(
        record.items.filter((item) => item.status === "confirmed").map((item) => [item.id, item.decision?.token])
    );
    const people = recordPeople(record);
    const sourceChanged = job.sourceAtEnqueue && !sameRecording(job.sourceAtEnqueue, record);
    // Only sources independent of the answers: a confirmed speaker may be the very sentence being checked.
    const listed = [
        ...record.participants.map((one) => one.name),
        ...(record.attendance?.people.map((one) => one.name) ?? []),
    ];
    const decisions: BackfillDecision[] = [];
    for (const entry of journal.read(record.id).reverse()) {
        if (job.tokens && !job.tokens.has(entry.token)) {
            continue;
        }
        if (entry.meeting !== record.id) {
            throw new Error(`Decision ${entry.token} belongs to ${entry.meeting}, not ${record.id}.`);
        }
        const assigned = job.guessFrom && admitsGuess(job.guessFrom, "assign") ? assignedVoiceTargets(entry) : [];
        for (const target of [...answeredVoiceTargets(entry, people), ...assigned]) {
            if (!looksLikeOnePerson(target.voice.person, listed)) {
                decisions.push({ ...target, changes: [], skipped: "the answer is a sentence, not one person" });
                continue;
            }
            const stands =
                entry.action.kind === "assign"
                    ? assignmentStands(record, entry, target.voice.item)
                    : owners.get(target.voice.item) === entry.token;
            if (!stands) {
                decisions.push({ ...target, changes: [], skipped: "confirmation undone or replaced" });
                continue;
            }
            if (sourceChanged) {
                decisions.push({ ...target, changes: [], skipped: "recording or source line changed" });
                continue;
            }
            const saved = journalVoices(entry, target.voice.item, record.project);
            decisions.push({ ...target, saved, changes: [...(saved ?? [])] });
        }
    }
    const active = decisions.filter((decision) => !decision.skipped);
    if (active.length) {
        const opened = OpenedMeeting.of(access.store, record, access.linkedSource?.(record), await access.config?.());
        try {
            // A line named by ear has no measured window of its own: the sampler of a finish run decides it.
            const byEar = active.filter((decision) => decision.entry.action.kind === "assign");
            if (byEar.some((decision) => !decision.saved?.length)) {
                const windows = await (job.cleanWindows ?? ((one) => finishCleanWindows(access, one, job.signal)))(
                    record
                );
                for (const decision of byEar) {
                    decision.cleanWindows = windows;
                }
            }

            for (const prepared of await prepareVoicePrints(opened, active, {
                dryRun,
                signal: job.signal,
                checks,
                planned: (count) =>
                    job.progress?.({
                        done: 0,
                        total: count + decisions.length - active.length,
                        added: 0,
                        skipped: 0,
                        step: "Extracting confirmed lines",
                    }),
            })) {
                const { target, changes } = prepared;
                target.missing = prepared.missing;
                target.refusals = prepared.refusals;
                target.changes.push(...changes);
                if (!changes.length && !target.saved?.length && !target.refusals.size) {
                    target.skipped = "no complete line with usable channel and voice evidence";
                }
            }
        } catch (error) {
            job.signal?.throwIfAborted();
            for (const target of active) {
                if (target.saved?.length) {
                    continue;
                }
                target.skipped = `voice extraction unavailable: ${errorText(error)}`;
            }
        }
    }

    return decisions;
}

export interface LearningRun {
    sourceAtEnqueue?: MeetingRecord;
    tokens?: ReadonlySet<string>;
    signal?: AbortSignal;
    acquiredBy?: "live" | "backfill";
    /**
     * What the guess tier may learn besides answers (`meetings.voices.guessFrom`). `assignments` adds the lines a person
     * named by ear; an explicit backfill reads it from the config when the caller gives none.
     */
    guessFrom?: VoiceGuessSource;
    /** The sampler's clean windows of the meeting's lines (default: a finish preview). Tests give their own. */
    cleanWindows?: (record: MeetingRecord) => Promise<ReadonlyMap<number, HeardLine>>;
    progress?: (progress: { done: number; total: number; added: number; skipped: number; step: string }) => void;
    publishWhenFree?: (publish: () => Promise<BackfillRow[]>) => Promise<BackfillRow[]>;
}

function sameRecording(a: MeetingRecord, b: MeetingRecord): boolean {
    return (
        a.start === b.start &&
        a.voiceRootMeeting === b.voiceRootMeeting &&
        isDeepStrictEqual(a.sources, b.sources) &&
        isDeepStrictEqual(a.recording, b.recording) &&
        isDeepStrictEqual(a.audio, b.audio) &&
        isDeepStrictEqual(a.evidence?.channels, b.evidence?.channels) &&
        isDeepStrictEqual(a.seats, b.seats)
    );
}

/** The project and tokens come from the enqueue-time record. Nothing computed outside the lock grants publication rights. */
export async function learnMeetingVoices(options: {
    access: VoicesAccess;
    record: MeetingRecord;
    project: string;
    dryRun: boolean;
    job?: LearningRun;
}): Promise<BackfillRow[]> {
    const { access, record, project, dryRun } = options;
    const job: LearningRun = { ...options.job };
    if (job.acquiredBy !== "live" && !job.guessFrom) {
        job.guessFrom = voiceGuessSource(
            await (access.config?.() ?? new MeetingsConfigStore(access.store.storage).read())
        );
    }
    const journal = new DecisionJournal({ store: access.store });
    job.signal?.throwIfAborted();
    const checks: VoiceSourceChecks = new Map();
    const decisions = await prepareDecisions(access, journal, record, dryRun, job, checks);
    const units = (decision: BackfillDecision) =>
        Math.max(
            1,
            decision.changes.length +
                (decision.missing ?? 0) +
                [...(decision.refusals?.values() ?? [])].reduce((sum, n) => sum + n, 0)
        );
    const total = decisions.reduce((sum, d) => sum + units(d), 0);
    const finish = async (current: MeetingRecord) => {
        let done = 0,
            added = 0,
            skipped = 0;
        job.progress?.({ done, total, added, skipped, step: "Checking confirmed lines" });
        job.signal?.throwIfAborted();
        if (!dryRun) {
            journal.repairVoiceReceipts(record.id);
        }
        const root = voiceRootMeeting(access.store, current);
        const view = readVoiceLibrary();
        const items = new Map(current.items.map((item) => [item.id, item]));
        const sameSource = sameRecording(job.sourceAtEnqueue ?? record, current);
        const versions =
            checks.size && sameSource && current.project === project
                ? await OpenedMeeting.of(access.store, current, access.linkedSource?.(current))
                      .meeting()
                      .then((m) => voiceLineVersions(m))
                : undefined;
        job.signal?.throwIfAborted();
        const changes: VoicePrintChange[] = [];
        const rows = new Map<string, BackfillRow>();
        function skip(row: BackfillRow, reason: string, count = 1) {
            row.skipped[reason] = (row.skipped[reason] ?? 0) + count;
            skipped += count;
            done += count;
            job.progress?.({ done, total, added, skipped, step: reason });
        }
        for (const decision of decisions) {
            const { entry, voice } = decision;
            const row = rows.get(voice.person) ?? {
                meeting: record.id,
                person: voice.person,
                added: 0,
                present: 0,
                skipped: {},
            };
            rows.set(voice.person, row);
            const item = items.get(voice.item);
            const original = entry.changes.find((change) => change.id === voice.item)?.after;
            let reason = decision.skipped;
            if (!reason && current.project !== project) {
                reason = "meeting project changed";
            }
            const stands =
                entry.action.kind === "assign"
                    ? assignmentStands(current, entry, voice.item)
                    : item?.status === "confirmed" &&
                      item.decision?.token === entry.token &&
                      isDeepStrictEqual(item, original);
            if (!reason && !stands) {
                reason = "confirmation undone or replaced";
            }
            if (!reason && !sameSource) {
                reason = "recording or source line changed";
            }
            if (reason) {
                skip(row, reason, units(decision));
                continue;
            }
            for (const [reason, count] of decision.refusals ?? []) {
                skip(row, reason, count);
            }
            if (decision.missing) {
                skip(
                    row,
                    decision.cleanWindows
                        ? "no clean window of one voice, or no usable channel"
                        : "no complete line with usable channel and voice evidence",
                    decision.missing
                );
            }
            for (const change of decision.changes) {
                const check = checks.get(change);
                if (check && (!versions || !check(versions))) {
                    skip(row, "recording or source line changed");
                    continue;
                }
                if (change.owner && !isDeepStrictEqual(meetingVoiceOwner(current, voice.person), change.owner)) {
                    skip(row, "confirmed person's identity changed");
                    continue;
                }
                // One model per batch: a library with prints keeps its model, and an empty one takes the model of the
                // first accepted change, so a second model is skipped here instead of failing the whole batch.
                const pinned = view.library.samples.length > 0 ? view.library.model : changes[0]?.model;
                if (pinned && pinned !== change.model) {
                    skip(row, "sample uses a different voice model from the project");
                    continue;
                }
                changes.push({
                    ...change,
                    project,
                    item: voice.item,
                    origin: voiceOrigin(entry),
                    acquiredBy: job.acquiredBy ?? "backfill",
                    token: entry.token,
                    source: change.source ?? sourceForVoicePrint(change.after, root),
                });
            }
        }
        job.signal?.throwIfAborted();
        const receipts = journal.publishBackfilledVoices(record.id, changes, dryRun);
        for (const [index, receipt] of receipts.entries()) {
            const row = rows.get(changes[index]!.person)!;
            if (receipt.status === "added") {
                row.added++;
                added++;
            } else if (receipt.status === "already-present") {
                row.present++;
                skipped++;
            } else {
                skip(row, receipt.status === "refused" ? receipt.reason : "attachment conflict");
                continue;
            }
            job.progress?.({ done: ++done, total, added, skipped, step: receipt.status });
        }
        return rows.size
            ? [...rows.values()]
            : [
                  {
                      meeting: record.id,
                      person: null,
                      added: 0,
                      present: 0,
                      skipped: { "no human speaker decisions": 1 },
                  },
              ];
    };
    if (dryRun) {
        return finish(record);
    }
    // Keep the prepared prints and their source checks. Each publication attempt rereads the meeting under its lock.
    const publish = () =>
        access.store.withRecords({ ids: [record.id], fn: (current) => finish(current.get(record.id)!) });
    return job.publishWhenFree ? job.publishWhenFree(publish) : publish();
}

export function backfillRecords(options: VoicesAccess & { meetings?: string[]; project?: string; dryRun?: boolean }) {
    if (Boolean(options.meetings?.length) === (options.project !== undefined)) {
        throw new Error("Give one or more meetings or --project <name>.");
    }
    const project = options.project === undefined ? undefined : projectNameSchema.parse(options.project);
    const records =
        project !== undefined
            ? options.store.listBounded({ where: (record) => record.project === project }).records
            : (options.meetings ?? []).map((ref) => {
                  const record = options.store.resolve(ref);
                  if (!record) {
                      throw new Error(missingMeetingText(options.store, ref));
                  }
                  return record;
              });
    const selected = new Map(
        records.map((record) => {
            if (!record.project) {
                throw new Error(
                    `Meeting ${record.id} needs a project. Run ${toolCommand("meetings set", record.id, "--project", "<name>")}`
                );
            }
            return [record.id, { record, project: record.project }] as const;
        })
    );
    return [...selected.values()];
}

export async function backfillVoices(
    options: VoicesAccess & { meetings?: string[]; project?: string; dryRun?: boolean }
) {
    const selected = backfillRecords(options);
    const rows: BackfillRow[] = [];
    const dryRun = options.dryRun ?? false;
    for (const { record, project } of selected) {
        rows.push(...(await learnMeetingVoices({ access: options, record, project, dryRun })));
    }
    return {
        dryRun,
        rows,
        added: rows.reduce((sum, row) => sum + row.added, 0),
        present: rows.reduce((sum, row) => sum + row.present, 0),
    };
}
