import { meetingNamer } from "@genesiscz/utils/meetings/meeting-names";
import { strongestRange } from "@genesiscz/utils/meetings/range-strength";
import {
    type MeetingItem,
    type MeetingRecord,
    type MeetingStore,
    missingMeetingText,
    VOICE_JOIN,
} from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { VoiceMatch } from "@genesiscz/utils/meetings/voice";
import { type LineEvidence, lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { LINE_AT_TOLERANCE_SEC, TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { z } from "zod";
import { CallTimeline } from "./call-timeline";
import { guardedSpeakerReview, speakerReviewCandidate } from "./engine/evidence/attribution";
import { itemWhat } from "./item-text";
import { gapSentence, joinGaps } from "./join-clock";
import { screenTextChanges } from "./look-screen";
import { itemMomentSpot } from "./moment";
import { meetingTimeRangeSchema } from "./moment-schema";
import { OpenedMeeting } from "./opened-meeting";
import { openQuestions } from "./questions";
import { refusedNames, refusedOnLine } from "./refused-names";
import { standingAssignment } from "./speaker-assign";
import { inStretch, unlabeledStretches } from "./unlabeled";

// A pairing finding carries its call line in evidence.transcriptLine and its measured microphone partner here.
const echoPair = z.looseObject({ micLineIndex: z.number().int().nonnegative(), lagMs: z.number().nonnegative() });

export type SpeakerRange = Extract<MeetingItem, { kind: "speaker-range" }>;

function voicePrediction(match: VoiceMatch | undefined, covering: SpeakerRange[]) {
    const withheld = (person: string | undefined) =>
        person !== undefined &&
        covering.some((item) => item.speaker && sameName(item.speaker, person) && guardedSpeakerReview(item)) &&
        !covering.some((item) => item.speaker && sameName(item.speaker, person) && !guardedSpeakerReview(item));
    if (match) {
        const best = match.person ? match.candidates.find((one) => one.person === match.person) : match.candidates[0];
        return {
            person: withheld(match.person) ? null : (match.person ?? null),
            candidate: best?.person ?? null,
            score: best?.score ?? null,
            quality: match.quality,
        };
    }

    const proposal = covering.findLast(
        (item) =>
            (item.status === "suggested" || item.decision?.previous.speaker !== undefined) &&
            item.rules.includes(MeetingRule.VoiceEmbedding) &&
            item.evidence?.reason !== "exclusion" &&
            typeof item.evidence?.score === "number"
    );
    if (!proposal || typeof proposal.evidence?.score !== "number") {
        return null;
    }

    const person =
        proposal.status === "confirmed"
            ? proposal.decision?.previous.speaker
            : (proposal.speaker ?? (proposal.evidence.labelConflict ? proposal.candidates?.[0] : undefined));
    return {
        person: withheld(person) ? null : (person ?? null),
        candidate: person ?? null,
        score: proposal.evidence.score,
        quality: "suggested",
    };
}

/**
 * The decisions that name each line's speaker, as `look` reads them: the strongest suggested range (`compareRanges`)
 * and the last confirmed range of the line's label that covers it, a person assignment, and the label's rename. The
 * polished file's speaker diff reads the same facts, so both name a line alike.
 */
export function lineSpeakerFacts(
    record: MeetingRecord,
    window: { fromSec: number; toSec: number },
    nameOf: (name: string) => string = (name) => name
) {
    const ranges = record.items.filter(
        (item): item is SpeakerRange =>
            item.kind === "speaker-range" &&
            item.status !== "rejected" &&
            item.toSec >= window.fromSec &&
            item.fromSec <= window.toSec
    );
    const unlabeled = unlabeledStretches(record.items).filter((item) => item.status === "confirmed");
    const refused = refusedNames(record, nameOf);
    return (line: Pick<LineEvidence, "index" | "label" | "startSec">) => {
        const covering = ranges.filter(
            (item) =>
                item.label === line.label &&
                item.fromSec <= line.startSec &&
                line.startSec <= item.toSec &&
                (item.fromSec !== item.toSec ||
                    typeof item.evidence?.transcriptLine !== "number" ||
                    item.evidence.transcriptLine === line.index)
        );
        const confirmed = covering.findLast((item) => item.status === "confirmed");
        return {
            covering,
            suggested: strongestRange(
                covering.filter(
                    (item) =>
                        item.status === "suggested" &&
                        item.speaker &&
                        !guardedSpeakerReview(item) &&
                        !refusedOnLine(
                            refused,
                            { label: line.label, atSec: line.startSec, index: line.index },
                            nameOf(item.speaker)
                        )
                )
            ),
            confirmed,
            assigned: standingAssignment(record.speakers.assignments, {
                label: line.label,
                atSec: line.startSec,
                index: line.index,
            }),
            multiple: Boolean(confirmed?.voices?.length || confirmed?.segments?.length),
            globalName: inStretch(unlabeled, line.label, line.startSec)
                ? null
                : (record.speakers.labels[line.label] ?? null),
        };
    };
}

/** `shown` is a person's name as the meeting shows it (`meetingNamer`). The line's label stays the source's own. */
function lineNames(record: MeetingRecord, window: { fromSec: number; toSec: number }, shown: (name: string) => string) {
    const person = (name: string | null | undefined) => (name ? shown(name) : null);
    const facts = lineSpeakerFacts(record, window, shown);
    const pairs = new Map<number, z.output<typeof echoPair>>();
    for (const item of record.items) {
        const index = item.evidence?.transcriptLine;
        if (item.status !== "rejected" && typeof index === "number" && item.evidence?.echoPair) {
            const pair = echoPair.safeParse(item.evidence.echoPair);
            if (pair.success) {
                pairs.set(index, pair.data);
            }
        }
    }

    return (line: LineEvidence) => {
        const { covering, suggested, confirmed, assigned, multiple, globalName } = facts(line);
        const found = line.voice ?? record.evidence?.voice?.lines[String(line.index)];
        const voice = voicePrediction(found, covering);
        return {
            // A line cut at its voice turns suggests its voices, each under the name the meeting shows.
            suggestedName: assigned?.several
                ? null
                : suggested?.voices?.length
                  ? suggested.voices.map(shown).join(VOICE_JOIN)
                  : person(suggested?.speaker),
            confirmedName: assigned?.several
                ? null
                : person(assigned?.person ?? (multiple ? null : (confirmed?.speaker ?? globalName))),
            ...(assigned?.several ? { severalVoices: true as const } : {}),
            ...(multiple && !assigned
                ? {
                      confirmedVoices: (confirmed?.voices ?? confirmed?.segments?.map((part) => part.speaker))?.map(
                          shown
                      ),
                  }
                : {}),
            voice: voice && { ...voice, person: person(voice.person), candidate: person(voice.candidate) },
            echoPair: pairs.get(line.index) ?? null,
        };
    };
}

async function rangeSources(opened: OpenedMeeting) {
    if (!opened.sourceRef) {
        const timeline = CallTimeline.stored(opened.record, opened.store);
        return { entries: [], evidence: null, energy: undefined, presence: timeline.storedStays(), timeline };
    }

    const [source, evidence, energy, presence, timeline] = await Promise.all([
        opened.meeting(),
        opened.evidence(),
        opened.energy(),
        opened.presence(),
        opened.timeline(),
    ]);
    return { entries: source.transcript, evidence, energy, presence, timeline };
}

/** Read the stored decisions and evidence. Only transcript starts and item spots inside the closed window are returned. */
export async function lookMeeting(store: MeetingStore, input: z.input<typeof meetingTimeRangeSchema>) {
    const { meeting, from: fromSec, to: toSec } = meetingTimeRangeSchema.parse(input);
    const record = store.resolve(meeting);
    if (!record) {
        throw new Error(missingMeetingText(store, meeting, `No meeting "${meeting}"`));
    }

    const opened = OpenedMeeting.of(store, record);
    const { entries, evidence, energy, presence, timeline } = await rangeSources(opened);
    // A name a people-book merge joins reads as the merge's name, as in the transcript and the review rows.
    const shown = meetingNamer(record, opened.peopleMerges);
    const window = { fromSec, toSec };
    const layout = energy?.calibration?.layout ?? record.evidence?.channels?.layout ?? "unknown";
    const names = lineNames(record, window, shown);
    const lines = lineEvidence(entries, evidence ?? { segments: [], speaking: [] }, undefined, energy?.share, {
        window,
    }).map((line) => ({
        index: line.index,
        fromSec: line.startSec,
        toSec: line.endSec,
        label: line.label,
        text: line.text,
        ...names(line),
        micShare:
            layout === "unknown" ? "layout unknown" : (line.energyMic ?? line.energyMicRaw ?? line.micShare ?? null),
        // Before the echo of a recording is measured, its microphone also counts the call from the loudspeakers.
        ...(layout !== "unknown" && line.energyMic === undefined && line.energyMicRaw !== undefined
            ? { micShareRaw: true as const }
            : {}),
    }));
    const transcript = new TranscriptLines(entries);
    // A heard word may fall inside even if its source line began before the window.
    const firstAnchor =
        transcript.entries.reduce(
            (first, entry, index) =>
                entry.startSec !== undefined && (transcript.end(index) ?? -Infinity) >= fromSec
                    ? Math.min(first, entry.startSec)
                    : first,
            fromSec
        ) - LINE_AT_TOLERANCE_SEC;
    const items = record.items.flatMap((item) => {
        const start = "fromSec" in item ? item.fromSec : item.atSec;
        const end = "toSec" in item ? item.toSec : start;
        if (start === undefined || end === undefined || start > toSec + LINE_AT_TOLERANCE_SEC || end < firstAnchor) {
            return [];
        }

        const spot = itemMomentSpot({ record, item, lines: transcript });
        return spot !== undefined && spot >= fromSec && spot <= toSec
            ? [
                  {
                      id: item.id,
                      kind: item.kind,
                      status: item.status,
                      atSec: spot,
                      what: itemWhat(speakerReviewCandidate(item), { name: shown }),
                  },
              ]
            : [];
    });
    const open = new Set(openQuestions(record).map((question) => question.id));
    const attendance =
        presence
            ?.filter((stay) => stay.fromSec <= toSec && stay.toSec > fromSec && stay.toSec > stay.fromSec)
            .map((stay) => ({
                name: shown(stay.name),
                fromSec: Math.max(fromSec, stay.fromSec),
                toSec: Math.min(toSec, stay.toSec),
            })) ?? null;
    // A joined meeting's gap holds no line, no sound and no frame: the window says so instead of showing the screen
    // the recording before it left behind.
    const gaps = joinGaps(record)
        .filter((gap) => gap.fromSec < toSec && gap.toSec > fromSec)
        .map((gap) => ({ fromSec: gap.fromSec, toSec: gap.toSec, note: gapSentence(gap) }));
    const inGap = gaps.some((gap) => gap.fromSec <= fromSec && toSec <= gap.toSec);
    return {
        meeting: record.id,
        ...window,
        lines,
        attendance,
        items,
        questions: items.filter((item) => open.has(item.id)),
        ...(gaps.length > 0 ? { gaps } : {}),
        screen: inGap ? [] : await screenTextChanges({ folder: store.folder(record.id), timeline, ...window }),
    };
}
