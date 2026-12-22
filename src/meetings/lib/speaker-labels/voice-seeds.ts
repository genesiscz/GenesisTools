import { IntervalIndex } from "@genesiscz/utils/array";
import { isPersonActor, type MeetingItem } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { MeetingEvidence, SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { type Presence, sameName } from "@genesiscz/utils/transcribe/speakers";
import { DecisionJournal } from "../decision-journal";
import type { OpenedMeeting } from "../opened-meeting";
import { NONE_OF_THESE } from "../questions";
import { independentIndicatorLines, type LineSpeakers, speakerEvidence } from "../speaker-evidence";
import { needsSpeakerReview } from "../speaker-scores";
import { ATTENDANCE_CONFIDENCE } from "./seat";
import type { LabelContext, LineLabel } from "./types";

const human = isPersonActor;

/** A current human choice outranks the independent rules. A split or a disagreement supplies no training audio. */
export function meetingVoiceSeeds(options: {
    opened: Pick<OpenedMeeting, "record" | "store">;
    context: LabelContext;
    meeting: SourceMeeting;
    evidence: MeetingEvidence | null | undefined;
    presence?: Presence[];
    energy: Parameters<typeof lineEvidence>[3];
    seats: LineLabel[];
    applyAbove: number;
    speakers?: LineSpeakers;
    measured?: ReturnType<typeof lineEvidence>;
}): Pick<LabelContext, "certain" | "answered" | "seatOnlySeeds"> {
    const { opened, context, meeting, evidence, presence, applyAbove } = options;
    const record = opened.record;
    const indicators = evidence?.speaking.length
        ? independentIndicatorLines(
              speakerEvidence({
                  meeting,
                  evidence,
                  record,
                  presence,
                  energyMicShare: options.energy,
                  speakers: options.speakers,
                  lines: options.measured ?? lineEvidence(meeting.transcript, evidence, presence, options.energy),
              }),
              applyAbove
          )
        : undefined;
    const seats = new Map(
        options.seats
            .filter((row) => row.person && !row.reviewOnly && (row.score ?? ATTENDANCE_CONFIDENCE) >= applyAbove)
            .map((row) => [row.index, row.person!])
    );
    const assignments = [...(record.speakers.assignments ?? [])].sort((a, b) => b.at.localeCompare(a.at));
    const ranges = record.items.filter((item) => item.kind === "speaker-range");
    const questions = record.items.filter(
        (item): item is Extract<MeetingItem, { kind: "question" }> =>
            item.kind === "question" && item.about === "speaker" && item.status === "confirmed"
    );
    const journal =
        assignments.length || questions.length || ranges.some((range) => range.status === "confirmed")
            ? new DecisionJournal({ store: opened.store }).read(record.id).filter((entry) => !entry.revertedBy)
            : [];
    const byToken = new Map(journal.map((entry) => [entry.token, entry]));
    const targets = new Map(questions.map((q) => [q.id, new Set([q.id, ...q.decides])]));
    const assignedByPerson = new Set(
        journal.flatMap((entry) =>
            entry.action.kind === "assign" && human(entry.actor.kind)
                ? (entry.assignments ?? []).flatMap(({ after }) => (after ? [`${after.id}|${after.at}`] : []))
                : []
        )
    );
    const direct = (item: MeetingItem) => {
        const decision = item.decision;
        const entry = decision && byToken.get(decision.token);
        if (!human(entry?.actor.kind ?? decision?.actor?.kind)) {
            return false;
        }
        if (!entry) {
            const stamped = decision?.entry;
            return stamped?.action === "answer" && !!stamped.question && targets.get(stamped.question)?.has(item.id);
        }
        if (entry.action.kind === "confirm") {
            return entry.action.minConfidence === undefined && entry.decided.includes(item.id);
        }
        return (
            entry.action.kind === "answer" &&
            !entry.action.knownAnswer &&
            !!entry.question &&
            targets.get(entry.question)?.has(item.id)
        );
    };
    const decidedIds = new Set(
        ranges.filter((range) => range.status === "confirmed" && direct(range)).map((range) => range.id)
    );
    const standaloneAnswers = questions.filter((q) => q.decides.length === 0 && q.answer && direct(q));
    const certain = new Map<number, string>();
    const answered = new Map<number, string>();
    const seatOnlySeeds = new Set<number>();
    // Each line asks which decisions hold its start: index them by label and time once, keeping the newest-first
    // order of the assignments and the record order of the ranges.
    // A hit keeps its list position, so the newest assignment and the record order win as in a scan.
    const inOrder = <T>(hits: Array<{ row: T; at: number }>) => hits.sort((a, b) => a.at - b.at).map((hit) => hit.row);
    // The single winner in one pass, without sorting every hit.
    const firstOf = <T>(hits: Array<{ row: T; at: number }>): T | undefined => {
        let best: { row: T; at: number } | undefined;
        for (const hit of hits) {
            if (!best || hit.at < best.at) {
                best = hit;
            }
        }

        return best?.row;
    };
    const byLabel = <T extends { label: string; fromSec: number; toSec: number }>(rows: readonly T[]) => {
        const groups = new Map<string, IntervalIndex<{ row: T; at: number }>>();
        for (const [at, row] of rows.entries()) {
            let group = groups.get(row.label);
            if (!group) {
                group = new IntervalIndex<{ row: T; at: number }>();
                groups.set(row.label, group);
            }

            group.add(row.fromSec, row.toSec, { row, at });
        }

        return (label: string | undefined, sec: number): Array<{ row: T; at: number }> =>
            label === undefined ? [] : (groups.get(label)?.containing(sec) ?? []);
    };
    const assignmentsAt = byLabel(assignments);
    const rangesAt = byLabel(ranges);
    const answersByTime = new IntervalIndex<{ row: (typeof standaloneAnswers)[number]; at: number }>();
    for (const [at, q] of standaloneAnswers.entries()) {
        const end = typeof q.evidence?.endSec === "number" ? Math.max(q.toSec, q.evidence.endSec) : q.toSec;
        answersByTime.add(q.fromSec, end, { row: q, at });
    }
    for (const line of context.lines) {
        const label = meeting.transcript[line.index]?.speaker;
        // A human decision seeds training audio only when it spans the whole line, as a standalone answer must.
        const wholly = (range: { toSec: number; evidence?: Record<string, unknown> }) =>
            range.toSec >= line.toSec ||
            (typeof range.evidence?.endSec === "number" && range.evidence.endSec >= line.toSec) ||
            range.evidence?.transcriptLine === line.index;
        const assignment = firstOf(assignmentsAt(label, line.fromSec));
        if (assignment) {
            // An assignment gives every line that starts in its stretch to the person, whole: a line named by its
            // start alone (a stretch of one second) is as much the person's as a long stretch.
            if (assignment.person && assignedByPerson.has(`${assignment.id}|${assignment.at}`)) {
                certain.set(line.index, assignment.person);
                answered.set(line.index, assignment.person);
            }
            continue;
        }
        const covering = inOrder(rangesAt(label, line.fromSec)).filter(
            (range) => range.evidence?.transcriptLine === undefined || range.evidence.transcriptLine === line.index
        );
        const confirmed = covering.filter((range) => range.status === "confirmed");
        if (
            confirmed.some(
                (range) => !wholly(range) || range.voices?.length || range.segments?.length || !decidedIds.has(range.id)
            )
        ) {
            continue;
        }
        const answers = inOrder(answersByTime.containing(line.fromSec)).flatMap((q) =>
            (typeof q.evidence?.endSec === "number" ? Math.max(q.toSec, q.evidence.endSec) : q.toSec) >= line.toSec &&
            q.answer &&
            q.answer.toLowerCase() !== NONE_OF_THESE
                ? [q.answer]
                : []
        );
        const decided = [...answers, ...confirmed.flatMap((range) => (range.speaker ? [range.speaker] : []))];
        const independent = [
            seats.get(line.index),
            indicators?.get(line.index),
            // Guarded runs use the indicator reading on this target, not a stored range that happens to cover it.
            ...covering.flatMap((range) =>
                context.attributionMode !== "guarded" &&
                range.status === "suggested" &&
                range.speaker &&
                (range.confidence ?? 0) >= applyAbove &&
                range.rules.includes(MeetingRule.SpeakingIndicator) &&
                !range.rules.includes(MeetingRule.VoiceEmbedding) &&
                !range.rules.includes(MeetingRule.Voice) &&
                !range.evidence?.listen &&
                !needsSpeakerReview(range) &&
                !range.voices?.length &&
                !range.segments?.length
                    ? [range.speaker]
                    : []
            ),
        ].filter((name): name is string => !!name);
        const names = decided.length
            ? decided
            : independent.filter((name) => !line.eligible || line.eligible.some((allowed) => sameName(allowed, name)));
        const first = names[0];
        if (
            first &&
            names.every((name) => sameName(first, name)) &&
            !covering.some((range) => range.status === "rejected" && range.speaker && sameName(range.speaker, first))
        ) {
            certain.set(line.index, first);
            if (decided.length) {
                answered.set(line.index, first);
            }

            if (!decided.length && independent.length === 1 && seats.has(line.index)) {
                seatOnlySeeds.add(line.index);
            }
        }
    }
    return { certain, answered, seatOnlySeeds };
}
