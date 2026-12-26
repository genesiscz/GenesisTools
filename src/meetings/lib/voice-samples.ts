import { isDeepStrictEqual } from "node:util";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import { type FileIdentity, fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { sha256Json } from "@genesiscz/utils/hash";
import { isPersonActor, type MeetingItem, voiceRootMeeting } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import {
    type ConfirmedSampleInput,
    changeVoiceLearning,
    meetingVoiceOwner,
    readVoiceLibrary,
    refused,
    type SampleId,
    type SampleSource,
    sourceForVoicePrint,
    type VoiceOwner,
    type VoiceSample,
    voiceLineKeys,
} from "@genesiscz/utils/meetings/voice-library";
import type { VoicePrint } from "@genesiscz/utils/meetings/voice-store";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { LINE_AT_TOLERANCE_SEC, TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { JournalEntry } from "./decision-actions";
import {
    contradictedLines,
    contradictingPerson,
    type HeardMeeting,
    linesOfRange,
    stretchLeavesLead,
} from "./engine/learning/heard-voice";
import { provesCut, stretchOf, type VoiceStretch } from "./engine/learning/material";
import { replacedRange } from "./engine/review/contradiction";
import { staleLineAddress } from "./join-clock";
import { recordPeople } from "./listen-answers";
import type { OpenedMeeting } from "./opened-meeting";
import { NONE_OF_THESE } from "./questions";
import type { Seat } from "./sound";
import { standingAssignment } from "./speaker-assign";
import type { LabelContext } from "./speaker-labels/types";
import { embedSeatLines } from "./speaker-labels/voice";
import type { VoiceLine } from "./voice-names";

export interface VoicePrintChange {
    project: string;
    person: string;
    model: string;
    source?: SampleSource;
    owner?: VoiceOwner;
    id?: SampleId;
    token?: string;
    item?: string;
    origin?: "answer" | "confirm" | "assign";
    acquiredBy?: "live" | "backfill";
    before?: VoicePrint;
    after: VoicePrint;
}

/** The stretch of a decision that a person confirmed by ear, and whose voice it is (`item`: the deciding item). */
interface ConfirmedVoice {
    item: string;
    person: string;
    fromSec: number;
    /** The end of the stretch: its own end, or the end of its last line (`evidence.endSec`) when later. */
    endSec: number;
    seat?: Seat;
    /** The source labels the decision is about: a stretch of one second names the line of one of them there. */
    labels?: string[];
    /** The line address the decision carries, when it carries one. */
    line?: number;
    /** The part of the line that the deciding item offers as its sample, when that is not the whole line. */
    stretch?: VoiceStretch;
    /** Only the lines of `labels` count: an assignment gives the lines of one label, never another voice's line. */
    labelOnly?: true;
}

/** The library origin of the samples a decision gives. */
export function voiceOrigin(entry: JournalEntry): NonNullable<VoicePrintChange["origin"]> {
    return entry.action.kind === "confirm" ? "confirm" : entry.action.kind === "assign" ? "assign" : "answer";
}

/** Whether a print lies in a decided stretch; a stretch of one second holds the print of the line that starts there. */
function holdsPrint(voice: ConfirmedVoice, print: { fromSec: number; toSec: number }): boolean {
    if (voice.stretch) {
        return print.fromSec === voice.stretch.fromSec && print.toSec === voice.stretch.toSec;
    }

    // The sample of a line named by ear can start inside the line, whose end the assignment does not say.
    if (voice.labelOnly && voice.endSec === voice.fromSec) {
        return print.fromSec >= voice.fromSec - LINE_AT_TOLERANCE_SEC;
    }

    return voice.endSec === voice.fromSec
        ? Math.abs(print.fromSec - voice.fromSec) <= LINE_AT_TOLERANCE_SEC
        : print.fromSec >= voice.fromSec && print.toSec <= voice.endSec;
}

function lineAddress(evidence: Record<string, unknown> | undefined): { line?: number } {
    const line = evidence?.transcriptLine;
    return typeof line === "number" && Number.isInteger(line) && line >= 0 ? { line } : {};
}

function sampleStretch(item: MeetingItem): Pick<ConfirmedVoice, "stretch"> {
    const stretch = stretchOf(item);
    return stretch ? { stretch } : {};
}

function stretchEnd(item: { toSec: number; evidence?: Record<string, unknown> }): number {
    const end = item.evidence?.endSec;
    return typeof end === "number" && Number.isFinite(end) ? Math.max(item.toSec, end) : item.toSec;
}

/** answerQuestion stores several speakers as an ordered list joined with " + ", also on the decided range. */
export function singleSpeaker(name: string | undefined): name is string {
    return !!name?.trim() && !name.includes(" + ") && name.trim().toLowerCase() !== NONE_OF_THESE;
}

/**
 * What a person's decision confirmed by ear: the answer of a speaker question by one person (P5, decision 3), or a
 * confirm of speaker ranges the voice model named (P7, decision 2: "a confirm adds a sample"), each item listed by
 * hand. A confirm of every item above a confidence (`minConfidence`) is no one's ear and confirms nothing here.
 */
export function confirmedVoices(entry: JournalEntry, people: readonly string[]): ConfirmedVoice[] {
    const action = entry.action;
    if (action.kind === "answer") {
        const question = entry.changes.map((change) => change.after).find((item) => item?.id === entry.question);
        if (
            question?.kind !== "question" ||
            question.about !== "speaker" ||
            question.status !== "confirmed" ||
            !singleSpeaker(question.answer)
        ) {
            return [];
        }

        const person = question.answer.trim();
        const labels = question.evidence?.labels;
        // A split or a comment is not a single person's confirmed name. A missing attendance row is not a veto.
        return [...question.choices, ...people].some((name) => sameName(name, person))
            ? [
                  {
                      item: question.id,
                      person,
                      fromSec: question.fromSec,
                      endSec: stretchEnd(question),
                      ...(Array.isArray(labels)
                          ? { labels: labels.filter((label): label is string => typeof label === "string") }
                          : {}),
                      ...lineAddress(question.evidence),
                      ...sampleStretch(question),
                  },
              ]
            : [];
    }

    if (action.kind !== "confirm" || action.minConfidence !== undefined || !action.items.length) {
        return [];
    }

    return entry.changes.flatMap((change): ConfirmedVoice[] => {
        const after = change.after;
        if (
            after?.kind !== "speaker-range" ||
            after.status !== "confirmed" ||
            // A replacement (a person adopting an agent's confirm) is a new confirmation of an item already confirmed.
            (change.before?.status === "confirmed" && !action.replaces) ||
            (!entry.decided.includes(after.id) && !action.items.includes(after.id)) ||
            after.segments?.length ||
            after.decision?.token !== entry.token ||
            !singleSpeaker(after.speaker) ||
            (after.voices?.length ?? 0) > 1 ||
            !after.rules.includes(MeetingRule.VoiceEmbedding)
        ) {
            return [];
        }

        const named =
            change.before?.kind === "speaker-range" ? [change.before.speaker, ...(change.before.candidates ?? [])] : [];
        const person = after.speaker;
        if (![...named, ...people].some((name) => name !== undefined && sameName(name, person))) {
            return [];
        }

        const seat = after.evidence?.seat;
        return [
            {
                item: after.id,
                person,
                fromSec: after.fromSec,
                endSec: stretchEnd(after),
                ...(seat === "mic" || seat === "call" ? { seat } : {}),
                labels: [after.label],
                ...lineAddress(after.evidence),
                ...sampleStretch(after),
            },
        ];
    });
}

/** Extract without writing: the journal publishes these prints together with the decision. */
export async function prepareAnsweredVoiceSamples(options: {
    opened: OpenedMeeting;
    entry: JournalEntry;
}): Promise<VoicePrintChange[]> {
    const { opened, entry } = options;
    if (!opened.record.project) {
        return [];
    }
    const targets = answeredVoiceTargets(entry, recordPeople(opened.record));
    return (await prepareVoicePrints(opened, targets)).flatMap(({ changes }) => changes);
}

export interface VoiceTarget {
    entry: JournalEntry;
    voice: ConfirmedVoice;
    /** Already journaled for this item and project; replay these windows without embedding them again. */
    saved?: VoicePrintChange[];
    /**
     * The lines that the engine's sampler heard as one whole voice. Set for a line named by ear, which carries no
     * measured window of its own: a line not listed gives no sample.
     */
    cleanWindows?: HeardMeeting["cleanWindows"];
}

export function answeredVoiceTargets(entry: JournalEntry, people: readonly string[]): VoiceTarget[] {
    // A duplicate preserves the transcript decision, but the original owns its voice sample and Undo.
    if (entry.copiedFrom || !["answer", "confirm"].includes(entry.action.kind) || !isPersonActor(entry.actor.kind)) {
        return [];
    }
    // Listen replayed an earlier human answer: that answer already gave its samples, so it is not a second confirmation.
    if (entry.action.kind === "answer" && entry.action.knownAnswer) {
        return [];
    }
    return confirmedVoices(entry, people).flatMap((voice) => {
        const item = entry.changes.find((row) => row.id === voice.item)?.after;
        // A direct decision can correct the transcript even when the audio is unusable.
        if (item?.evidence?.cleanWindow === false) {
            return [];
        }
        return [{ entry, voice }];
    });
}

/**
 * The lines a person named by ear in an `assign` entry: one target per assignment it gave or changed to one person.
 * An agent's assignment, and a copied entry, teach nothing. Only `voices backfill` reads these, and only when the owner
 * admits ear-named lines (`meetings.voices.guessFrom`), so a sample of one is a guess-only sample.
 */
export function assignedVoiceTargets(entry: JournalEntry): VoiceTarget[] {
    if (entry.copiedFrom || entry.action.kind !== "assign" || !isPersonActor(entry.actor.kind)) {
        return [];
    }

    return (entry.assignments ?? []).flatMap((change): VoiceTarget[] => {
        const after = change.after;
        if (!after || !singleSpeaker(after.person)) {
            return [];
        }

        return [
            {
                entry,
                voice: {
                    item: after.id,
                    person: after.person.trim(),
                    fromSec: after.fromSec,
                    endSec: after.toSec,
                    labels: [after.label],
                    ...(after.transcriptLine === undefined ? {} : { line: after.transcriptLine }),
                    labelOnly: true,
                },
            },
        ];
    });
}

/** Frozen before inference and compared per line at publication, including the next start which can set its end. */
export function voiceLineVersions(meeting: SourceMeeting, keys = voiceLineKeys(meeting)): Map<string, string> {
    return new Map(
        keys.map((key, i) => [key, sha256Json([meeting.transcript[i], meeting.transcript[i + 1]?.startSec ?? null])])
    );
}

export type VoiceSourceChecks = Map<VoicePrintChange, (versions: ReadonlyMap<string, string>) => boolean>;

const CONTRADICTED = "other answers or lines named by ear give this voice to another person";
const OTHER_VOICE = "the clean part of this line belongs to another voice than the line";
const SEVERAL = "a person said that several voices speak on this line";
const NO_EVIDENCE = "no complete line with usable channel and voice evidence";

/**
 * The lines whose sound a decision teaches; undefined when its own stretch says it. A question about several lines also
 * spans the lines between them, where other people speak. A question that carries the proof of its clip teaches that
 * line alone, because no other sound was played.
 */
function taughtLines({
    item,
    itemOf,
    transcript,
}: {
    item: MeetingItem | undefined;
    itemOf: (id: string) => MeetingItem | undefined;
    transcript: TranscriptLines;
}): ReadonlySet<number> | undefined {
    if (item?.kind !== "question") {
        return undefined;
    }

    const ranges = item.decides.flatMap((id) => {
        const target = itemOf(id);
        return target?.kind === "speaker-range" ? [target] : [];
    });
    if (!ranges.length) {
        return undefined;
    }

    const lines = ranges.flatMap((range) => linesOfRange(range, transcript));
    const { clip } = item;
    if (!clip || item.evidence?.cleanWindow === undefined) {
        return new Set(lines);
    }

    return new Set(
        lines.filter((index) => {
            const span = transcript.span(index);
            return span !== undefined && span.fromSec <= clip.fromSec && clip.fromSec < span.toSec;
        })
    );
}

/** One line can give a whole-line print to one decision and a part of it to another one. */
function cutKey({ index, fromSec, toSec }: { index: number; fromSec?: number; toSec?: number }): string {
    return `${index}:${fromSec}:${toSec}`;
}

type SeatLine = LabelContext["lines"][number];

/**
 * The embedding of each requested cut, as a lookup. Two decisions can want one cut from different tracks: a proof names
 * the source's own track, and a request without a track takes the best one. Those go into different passes, because the
 * result of a pass says which track it used and not which one was asked for. Nearly every call has one pass.
 */
async function embedCuts(
    requests: readonly SeatLine[],
    embed: (lines: SeatLine[]) => Promise<VoiceLine[]>
): Promise<(line: SeatLine) => VoiceLine | undefined> {
    const passes: Array<{ wanted: Map<string, SeatLine>; found: Map<string, VoiceLine> }> = [];
    const passOf = (line: SeatLine) => passes.find(({ wanted }) => wanted.get(cutKey(line))?.track === line.track);
    for (const line of requests) {
        const key = cutKey(line);
        if (passes.some(({ wanted }) => wanted.has(key) && wanted.get(key)!.track === line.track)) {
            continue;
        }

        let pass = passes.find(({ wanted }) => !wanted.has(key));
        if (!pass) {
            pass = { wanted: new Map(), found: new Map() };
            passes.push(pass);
        }

        pass.wanted.set(key, line);
    }

    for (const pass of passes) {
        const lines = await embed([...pass.wanted.values()].sort((a, b) => a.index - b.index));
        pass.found = new Map(lines.map((line) => [cutKey(line), line]));
    }

    return (line) => passOf(line)?.found.get(cutKey(line));
}

/** A backfill can decode all the confirmed windows of one recording in the same pass. */
export async function prepareVoicePrints<T extends VoiceTarget>(
    opened: OpenedMeeting,
    targets: T[],
    options: {
        dryRun?: boolean;
        signal?: AbortSignal;
        planned?: (count: number) => void;
        checks?: VoiceSourceChecks;
        /** The voice of every heard line, when the caller ran the recording stage. */
        mains?: HeardMeeting["mains"];
    } = {}
) {
    const { dryRun, signal } = options;
    const project = opened.record.project;
    if (!project || !targets.length) {
        return [];
    }
    signal?.throwIfAborted();
    const energy = await opened.energy();
    const meeting = await opened.meeting();
    const rootMeeting = voiceRootMeeting(opened.store, opened.record);
    const keys = voiceLineKeys(meeting);
    const versions = options.checks ? voiceLineVersions(meeting, keys) : undefined;
    const lines = lineEvidence(
        meeting.transcript,
        (await opened.evidence()) ?? { segments: [], speaking: [] },
        undefined,
        energy.share
    );
    const { library } = readVoiceLibrary();
    const transcript = new TranscriptLines(meeting.transcript);
    const skipped = targets.map(() => new Map<string, number>());
    const merges = opened.peopleMerges;
    const contradicted =
        options.mains && contradictedLines({ items: opened.record.items, transcript, mains: options.mains, merges });
    const items = new Map(opened.record.items.map((item) => [item.id, item]));
    const eligible = targets.map(({ entry, voice, saved, cleanWindows }, i) => {
        const owner = meetingVoiceOwner(opened.record, voice.person);
        const answer = { person: voice.person, act: entry.token };
        if (contradictingPerson({ items: opened.record.items, item: voice.item, answer, merges })) {
            skipped[i]!.set(CONTRADICTED, 1);
            return [];
        }

        if (voice.stretch && stretchLeavesLead(opened.record.items, voice.item)) {
            skipped[i]!.set(OTHER_VOICE, 1);
            return [];
        }

        const itemOf = (id: string) =>
            items.get(id) ?? entry.changes.find((change) => change.id === id)?.after ?? undefined;
        const taught = taughtLines({ item: itemOf(voice.item), itemOf, transcript });
        // A proof names the source's own track, so the print is cut from that one, never from the recorder's file.
        const proven = !!voice.stretch || typeof items.get(voice.item)?.evidence?.cleanWindow === "string";
        // A stretch whose start and end are one second names the line that starts there, as `look` and the transcript
        // read a one-second range: that whole line is the confirmed stretch, never an empty interval.
        // An address that may be stale says nothing: a sample less, never one of another line.
        const address = staleLineAddress(opened.record, voice.fromSec) ? undefined : voice.line;
        const named =
            voice.endSec === voice.fromSec
                ? transcript.resolve(
                      { atSec: voice.fromSec, ...(address === undefined ? {} : { line: address }) },
                      (entry) => !voice.labels?.length || voice.labels.includes(entry.speaker)
                  )
                : undefined;
        if (named && named.kind !== "found") {
            const why =
                named.kind === "none"
                    ? "no line starts at the decision's second"
                    : "two lines start at the decision's second";
            skipped[i]!.set(why, 1);
        }

        return lines.flatMap((line): LabelContext["lines"] => {
            const inside = named
                ? named.kind === "found" && line.index === named.index
                : line.startSec >= voice.fromSec &&
                  line.endSec <= voice.endSec &&
                  (!voice.labelOnly || !!voice.labels?.includes(meeting.transcript[line.index]?.speaker ?? ""));
            if (!inside || line.endSec <= line.startSec || taught?.has(line.index) === false) {
                return [];
            }

            const address = { label: transcript.entries[line.index]!.speaker, atSec: line.startSec, index: line.index };
            if (standingAssignment(opened.record.speakers.assignments, address)?.several) {
                skipped[i]!.set(SEVERAL, (skipped[i]!.get(SEVERAL) ?? 0) + 1);
                return [];
            }

            if (contradicted?.(line.index, answer)) {
                skipped[i]!.set(CONTRADICTED, (skipped[i]!.get(CONTRADICTED) ?? 0) + 1);
                return [];
            }

            const heard = cleanWindows?.get(line.index);
            const sample =
                voice.stretch ??
                (heard?.fromSec === line.startSec && heard.toSec === line.endSec ? heard.stretch : undefined);
            // The decided stretch can hold other lines too. Only the line around the sample gives it.
            if (sample && (sample.fromSec < line.startSec || sample.toSec > line.endSec)) {
                return [];
            }

            const { fromSec, toSec } = sample ?? { fromSec: line.startSec, toSec: line.endSec };
            const share = line.micShare ?? line.energyMic;
            const seat = share === undefined || share === 0.5 ? undefined : share > 0.5 ? "mic" : "call";
            const lineKey = keys[line.index]!;
            if (
                saved?.some(
                    ({ after, source }) =>
                        (!source?.spanKey || source.lineKey === lineKey) &&
                        after.fromSec === fromSec &&
                        after.toSec === toSec &&
                        (!seat || after.seat === seat)
                )
            ) {
                return [];
            }
            const reason =
                !seat || (voice.seat && voice.seat !== seat)
                    ? NO_EVIDENCE
                    : refused(library, { rootMeeting, lineKey, recordingKey: "" }, owner);
            if (reason || !seat) {
                const counts = skipped[i]!;
                const why = reason ?? NO_EVIDENCE;
                counts.set(why, (counts.get(why) ?? 0) + 1);
                return [];
            }
            const track = seat === "mic" ? "source-mic" : "source-call";
            return [{ index: line.index, fromSec, toSec, seat, ...(proven ? { track } : {}) }];
        });
    });
    options.planned?.(
        targets.reduce(
            (sum, target, i) =>
                sum +
                Math.max(
                    1,
                    (target.saved?.length ?? 0) +
                        eligible[i]!.length +
                        [...skipped[i]!.values()].reduce((sum, n) => sum + n, 0)
                ),
            0
        )
    );
    const embeddingOf = await embedCuts(eligible.flat(), async (lines) =>
        embedSeatLines({
            lines,
            sound: await opened.sound(),
            config: await opened.config(),
            signal,
            // An explicit empty path selects the call-local VoiceLineCache without an on-disk file.
            ...(dryRun ? { cachePath: "" } : {}),
        })
    );
    const hashes = new Map<string, string>();
    const files = new Map<string, FileIdentity>();
    const results = [];
    for (const [i, target] of targets.entries()) {
        const lines = eligible[i]!.flatMap((line) => embeddingOf(line) ?? []);
        const changes = await printsOf({
            ...target,
            cleanWindows: target.cleanWindows,
            owner: meetingVoiceOwner(opened.record, target.voice.person),
            meeting: opened.record.id,
            project,
            lines,
            hashes,
            files: options.checks ? files : undefined,
            checks: options.checks,
            versions,
            keys,
            rootMeeting,
        });
        results.push({
            target,
            changes,
            refusals: skipped[i]!,
            missing: eligible[i]!.length - changes.length,
        });
    }
    return results;
}

async function printsOf(options: {
    meeting: string;
    project: string;
    entry: JournalEntry;
    voice: ConfirmedVoice;
    owner: VoiceOwner;
    lines: VoiceLine[];
    keys: string[];
    rootMeeting: string;
    hashes: Map<string, string>;
    files?: Map<string, FileIdentity>;
    checks?: VoiceSourceChecks;
    versions?: ReadonlyMap<string, string>;
    cleanWindows?: HeardMeeting["cleanWindows"];
}): Promise<VoicePrintChange[]> {
    const { project, entry, voice, hashes, cleanWindows } = options;
    const decided = entry.changes.find((row) => row.id === voice.item)?.after;
    const changes: VoicePrintChange[] = [];
    for (const line of options.lines) {
        const channel = line.channels[0];
        if (channel?.quality !== "ready") {
            continue;
        }

        const path = channel.source.audioPath;
        if (options.files) {
            const identity = fileIdentity(path);
            if (
                !identity ||
                identity.size !== channel.source.size ||
                identity.mtimeMs !== channel.source.mtimeMs ||
                (options.files.has(path) && !isDeepStrictEqual(options.files.get(path), identity))
            ) {
                continue;
            }
            options.files.set(path, identity);
        }
        const hashKey = `${path}\0${channel.source.size}\0${channel.source.mtimeMs}`;
        let sourceSha = hashes.get(hashKey);
        if (!sourceSha) {
            sourceSha = await sha256FileAsync(path);
            hashes.set(hashKey, sourceSha);
        }

        const after: VoicePrint = {
            meeting: options.meeting,
            sourceSha,
            seat: line.seat,
            track: line.track,
            fromSec: line.fromSec!,
            toSec: line.toSec!,
            embedding: channel.embedding,
            confirmedAt: entry.at,
            question: voice.item,
        };
        if (cleanWindows) {
            // A line named by ear needs the sampler's verdict for this side and this very span. The verdict was
            // measured on the preserved source copy, and the print may come from the recorder's raw file of the same
            // microphone, so the side and the span are compared, never a digest of another file.
            const heard = cleanWindows.get(line.index);
            const span = heard?.stretch ?? heard;
            if (heard?.seat !== after.seat || span?.fromSec !== after.fromSec || span.toSec !== after.toSec) {
                continue;
            }
        } else if (
            decided?.evidence?.cleanWindow !== undefined &&
            !provesCut(decided, { cut: after, lineKey: options.keys[line.index]!, channel: channel.channel })
        ) {
            continue;
        }
        const change: VoicePrintChange = {
            project,
            owner: options.owner,
            person: voice.person,
            model: channel.model,
            after,
            token: entry.token,
            origin: voiceOrigin(entry),
            source: sourceForVoicePrint(after, options.rootMeeting, options.keys[line.index]),
        };
        changes.push(change);
        const identity = options.files?.get(path);
        const key = options.keys[line.index]!;
        if (options.checks && identity && options.versions) {
            const version = options.versions.get(key);
            options.checks.set(
                change,
                (current) => current.get(key) === version && isDeepStrictEqual(fileIdentity(path), identity)
            );
        }
    }

    return changes;
}

function learningInput(change: VoicePrintChange): ConfirmedSampleInput {
    return {
        project: change.project,
        owner: change.owner ?? { name: change.person },
        model: change.model,
        print: change.after,
        source: change.source ?? sourceForVoicePrint(change.after),
        origin: change.origin ?? "answer",
        acquiredBy: change.acquiredBy ?? "live",
        ...(change.token && (change.item || change.after.question)
            ? { decision: { token: change.token, item: (change.item ?? change.after.question)! } }
            : {}),
    };
}

export function publishVoiceChanges(
    changes: readonly VoicePrintChange[],
    dryRun = false,
    removed: readonly VoicePrintChange[] = []
) {
    return changeVoiceLearning({
        add: changes.map(learningInput),
        remove: removed.map((change) => ({
            project: change.project,
            model: change.model,
            owner: change.owner ?? { name: change.person },
            print: change.after,
            before: change.before,
            source: change.source,
            token: change.token,
            id: change.id,
        })),
        dryRun,
    });
}

export async function saveAnsweredVoiceSamples(options: {
    opened: OpenedMeeting;
    entry: JournalEntry;
}): Promise<VoicePrintChange[]> {
    const changes = await prepareAnsweredVoiceSamples(options);
    const { results } = publishVoiceChanges(changes);
    return changes.flatMap((change, i) => {
        const result = results[i];
        return result?.status === "added" ? [{ ...change, id: result.id }] : [];
    });
}

/** Old journals have just the print and the deciding item. Match its v1 payload and human decision on replay. */
export function journalVoices(entry: JournalEntry | undefined, item?: string, project?: string): VoicePrintChange[] {
    if (!entry?.voices?.length) {
        return [];
    }
    const targets = [
        ...answeredVoiceTargets(
            entry,
            entry.voices.map((change) => change.person)
        ),
        ...assignedVoiceTargets(entry),
    ];
    return entry.voices.flatMap((change) => {
        const decidingItem = change.item ?? change.after.question;
        const matching = targets.filter(
            (t) =>
                (!decidingItem || t.voice.item === decidingItem) &&
                sameName(t.voice.person, change.person) &&
                (!t.voice.seat || t.voice.seat === change.after.seat) &&
                holdsPrint(t.voice, change.after)
        );
        const target = matching.length === 1 ? matching[0] : undefined;
        if (
            !target ||
            (item && item !== target.voice.item) ||
            !change.project ||
            (project !== undefined && change.project !== project) ||
            entry.meeting !== change.after.meeting
        ) {
            return [];
        }
        return [
            {
                ...change,
                item: target.voice.item,
                token: entry.token,
                origin: voiceOrigin(entry),
            },
        ];
    });
}

function samePrint(a: VoicePrint, b: VoicePrint): boolean {
    return (
        a.meeting === b.meeting &&
        a.sourceSha === b.sourceSha &&
        a.seat === b.seat &&
        a.track === b.track &&
        a.fromSec === b.fromSec &&
        a.toSec === b.toSec &&
        a.confirmedAt === b.confirmedAt &&
        a.question === b.question
    );
}

/**
 * A legacy print that a later confirmation replaced has no token of its own. It is live when the journal, read newest
 * first, still has the confirmation that saved it as the latest decision on its item: no newer entry changed that item,
 * or the newest one that did confirmed it with that same token.
 */
function liveBeforePrint(before: VoicePrint, newestFirst: readonly JournalEntry[]): boolean {
    for (const [index, entry] of newestFirst.entries()) {
        const own = journalVoices(entry).find((change) => samePrint(change.after, before));
        if (!own?.item) {
            continue;
        }

        for (const newer of newestFirst.slice(0, index)) {
            const change = newer.changes.find((one) => one.id === own.item);
            if (change) {
                return change.after?.status === "confirmed" && change.after.decision?.token === entry.token;
            }
        }

        return true;
    }

    return false;
}

export interface VoiceTransition {
    /** Undoes the change. Returns the people whose older sample stays out, because another model holds the library now. */
    rollback: () => string[];
    /** Withdrawn legacy confirmations whose replaced print stayed out, since its own confirmation is not live. */
    notRestored: VoicePrintChange[];
    /** The samples that left the library, and how many came into it. */
    removed: VoiceSample[];
    added: number;
}

type SpeakerRange = Extract<MeetingItem, { kind: "speaker-range" }>;

/**
 * The samples of an answer about many lines that follow one of its ranges: the answer's own item is the question, which
 * stays as it is when a later decision gives one range to somebody else. `removed` are the samples cut from the lines
 * of that range, and `added` the ones that an Undo gives back. The seconds of a range also hold lines of other labels,
 * which the same answer can have named, so the transcript says which lines are its own. Without it a sample belongs to the
 * range of the answer that starts last before it.
 */
function rangeSamples(
    change: JournalEntry["changes"][number],
    options: {
        entry: JournalEntry;
        entryOf: (token: string) => JournalEntry | undefined;
        project?: string;
        saved: () => SavedLines | undefined;
    }
): { removed: VoicePrintChange[]; added: VoicePrintChange[] } {
    const { before, after } = change;
    const range = after ?? before;
    const speakerOf = (item: typeof before) =>
        item?.kind === "speaker-range" && item.status === "confirmed" ? item.speaker : undefined;
    const [was, is] = [speakerOf(before), speakerOf(after)];
    if (range?.kind !== "speaker-range" || (was !== undefined && is !== undefined && sameName(was, is))) {
        return { removed: [], added: [] };
    }

    // A new one-line range stands over a longer one, whose own decision does not change.
    const tokenOf = (item: typeof before, other: typeof before) =>
        item ? (speakerOf(item) === undefined ? undefined : item.decision?.token) : replacedRange(other)?.token;
    // A sample starts inside its line, and the end of a range is the start of its last line.
    const cutIn = (row: SpeakerRange, { fromSec }: Pick<VoicePrint, "fromSec">) =>
        fromSec >= row.fromSec - LINE_AT_TOLERANCE_SEC &&
        (fromSec <= row.toSec + LINE_AT_TOLERANCE_SEC || fromSec < stretchEnd(row));
    const ofOtherLine = (
        { source }: VoicePrintChange,
        start: Pick<VoicePrint, "fromSec">,
        others: readonly SpeakerRange[]
    ) => {
        const saved = source && options.saved();
        const line = saved?.indexOf.get(source!.lineKey);
        return line === undefined
            ? others.some((row) => row.fromSec > range.fromSec && cutIn(row, start))
            : !linesOfRange(range, saved!.lines).includes(line);
    };
    const samples = (token: string | undefined, project?: string) => {
        const answer = token === undefined || token === options.entry.token ? undefined : options.entryOf(token);
        const others = (answer?.changes ?? []).flatMap(({ after: row }) =>
            row?.kind === "speaker-range" && row.id !== range.id ? [row] : []
        );
        return answer?.action.kind === "answer"
            ? journalVoices(answer, undefined, project).filter((voice) => {
                  // The sample of a stretch can start late in its line. Its question starts where the line does.
                  const question = answer.changes.find((one) => one.id === voice.item)?.after;
                  const start = question?.kind === "question" && stretchOf(question) ? question : voice.after;
                  return voice.item !== range.id && cutIn(range, start) && !ofOtherLine(voice, start, others);
              })
            : [];
    };
    return { removed: samples(tokenOf(before, after)), added: samples(tokenOf(after, before), options.project) };
}

/** A meeting's transcript with the index of each line by the key that its samples keep (`voiceLineKeys`). */
interface SavedLines {
    lines: TranscriptLines;
    indexOf: ReadonlyMap<string, number>;
}

function savedLinesOf(meeting: Parameters<typeof voiceLineKeys>[0] & Pick<SourceMeeting, "transcript">): SavedLines {
    return {
        lines: new TranscriptLines(meeting.transcript),
        indexOf: new Map(voiceLineKeys(meeting).map((key, index) => [key, index])),
    };
}

/** Each sample once: a question and its range can both bring it. */
function oncePerPrint(changes: readonly VoicePrintChange[]): VoicePrintChange[] {
    return changes.filter(
        (change, at) =>
            changes.findIndex((other) => other.token === change.token && samePrint(other.after, change.after)) === at
    );
}

/**
 * `journal` lists the meeting's saved entries newest first; it is read only for a legacy replaced print. `meeting` is
 * the saved copy of its source, read only when a decision changes one range of an answer that taught samples.
 */
export function transitionAnsweredVoiceSamples(options: {
    entry: JournalEntry;
    entryOf: (token: string) => JournalEntry | undefined;
    journal: () => readonly JournalEntry[];
    project?: string;
    meeting?: () => Pick<SourceMeeting, "sourceMeetingId" | "transcript"> | undefined;
}): VoiceTransition {
    const withdrawn: VoicePrintChange[] = [];
    const restored: VoicePrintChange[] = [];
    let copy: { lines?: SavedLines } | undefined;
    const saved = () => {
        if (!copy) {
            const meeting = options.meeting?.();
            copy = meeting ? { lines: savedLinesOf(meeting) } : {};
        }

        return copy.lines;
    };
    for (const change of options.entry.changes) {
        const samples = rangeSamples(change, { ...options, saved });
        withdrawn.push(...samples.removed);
        restored.push(...samples.added);
        const before = change.before?.status === "confirmed" ? change.before.decision?.token : undefined;
        const after = change.after?.status === "confirmed" ? change.after.decision?.token : undefined;
        if (before === after) {
            continue;
        }
        if (before) {
            withdrawn.push(...journalVoices(options.entryOf(before), change.id));
        }
        if (after && after !== options.entry.token) {
            restored.push(...journalVoices(options.entryOf(after), change.id, options.project));
        }
    }
    const removed = oncePerPrint(withdrawn);
    const added = oncePerPrint(restored);
    const notRestored: VoicePrintChange[] = [];
    let newestFirst: JournalEntry[] | undefined;
    for (const [index, change] of removed.entries()) {
        if (!change.before) {
            continue;
        }

        newestFirst ??= [options.entry, ...options.journal().filter((entry) => entry.token !== options.entry.token)];
        if (!liveBeforePrint(change.before, newestFirst)) {
            const { before: _withdrawn, ...withoutBefore } = change;
            removed[index] = withoutBefore;
            notRestored.push(change);
        }
    }
    const own = journalVoices(options.entry, undefined, options.project);
    const batch = publishVoiceChanges([...added, ...own], false, removed);
    if (own.length && options.entry.voices) {
        options.entry.voices = own.flatMap((change, i) => {
            const result = batch.results[i + added.length];
            return result?.status === "added" ? [{ ...change, id: result.id }] : [];
        });
    }
    const rollback = () => [...new Set(batch.rollback().notRestored.map((sample) => sample.owner.name))];
    return { rollback, notRestored, removed: batch.removed, added: batch.added };
}

export function replayAnsweredVoiceSamples(entries: readonly JournalEntry[]): void {
    const known = new Map<string, JournalEntry>();
    for (const entry of entries) {
        transitionAnsweredVoiceSamples({
            entry: structuredClone(entry),
            entryOf: (token) => known.get(token),
            journal: () => [...known.values()].toReversed(),
        });
        known.set(entry.token, entry);
    }
}

export function undoAnsweredVoiceSamples(changes: readonly VoicePrintChange[]): void {
    publishVoiceChanges([], false, changes);
}
