import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import { importanceOf } from "@genesiscz/utils/transcribe/importance";
import type { NewItem } from "../../new-item";
import {
    commitmentAt,
    linesOf,
    type NewQuestion,
    passageChoices,
    type RangeItem,
    rangeLines,
    reviewEvidenceOf,
} from "../../questions";
import { reviewTargetVersion } from "./RecurringReview";
import type { ReviewRequest } from "./ReviewPolicy";
import { SpanVoices } from "./SpanVoices";

/** A long rule can nominate a passage. The answer can only decide the point actually played. */
export class ReviewPassages {
    private readonly items: Map<string, MeetingItem>;
    private readonly addressed = new Set<number>();
    private readonly spans: SpanVoices;
    constructor(
        private readonly request: ReviewRequest,
        private spare = 0
    ) {
        this.spans = new SpanVoices(request);
        this.items = new Map(request.taken.map((item) => [item.id, item]));
        for (const item of request.taken) {
            if (item.kind === "speaker-range" && item.status === "confirmed") {
                for (const line of rangeLines(request.context, item)) {
                    this.addressed.add(line.index);
                }
            }
        }
    }

    ask(question: NewQuestion) {
        const { ask, context } = this.request;
        const review = reviewEvidenceOf(question);
        if (!review || question.about !== "speaker" || !context.transcript.length) {
            return ask(question);
        }
        const targets = question.decides.flatMap((id) => {
            const item = this.items.get(id);
            return item?.kind === "speaker-range" ? [item] : [];
        });
        const sources = targets.flatMap((target) => rangeLines(context, target).map((line) => ({ target, line })));
        const available = sources.filter(({ line }) => line.endSec > line.startSec && !this.addressed.has(line.index));
        if (!available.length) {
            return false;
        }
        const commitments = available.filter(({ line }) => commitmentAt(line, context));
        // Pick a clean, substantial example if the rule contains no individual commitment.
        const benefit = ({ line }: (typeof available)[number]) => {
            const observation = context.recording?.heard.get(line.index);
            return (
                Number(observation?.kind === "single" && observation.verified) * 10 +
                Math.min(5, line.endSec - line.startSec) -
                Number(importanceOf(line.text).fillersOnly) * 10
            );
        };
        const groups = commitments.length ? [] : this.spans.representatives(available, benefit);
        const focus = commitments.length
            ? commitments
            : groups.length
              ? groups.slice(0, 1 + this.spare)
              : [available.reduce((a, b) => (benefit(a) >= benefit(b) ? a : b))];
        const parents = Object.fromEntries(targets.map((target) => [target.id, reviewTargetVersion(target)]));
        const lines = linesOf(context.transcript);
        const end = lines.end(lines.entries.length - 1);
        let asked = false;
        for (const { line, target } of focus) {
            if (this.addressed.has(line.index)) {
                continue;
            }
            const fromSec = line.startSec,
                toSec = line.endSec;
            const clip = { fromSec, toSec };
            const exact = targets.length === 1 && sources.length === 1 && target.fromSec === target.toSec;
            const start = Math.max(0, fromSec - 2);
            const contextTo = Math.max(toSec, Math.min(toSec + 2, end ?? toSec));
            const point = exact ? undefined : singlePoint(target, line);
            const choices =
                !exact && context.speakers
                    ? passageChoices(question, [line.index], context.speakers)
                    : question.choices;
            const voice = !exact ? this.spans.voice(line.index, choices, context) : undefined;
            const offered =
                context.speakers && question.evidence?.reason !== "not-the-seat-person"
                    ? context.speakers.correctionChoices(line.index, choices)
                    : choices;
            const entry: NewQuestion = {
                ...question,
                choices: offered,
                signature: exact && offered.length === choices.length ? question.signature : undefined,
                fromSec,
                toSec,
                clip,
                question: exact
                    ? question.question
                    : "Who speaks in this passage? This answer applies only to the clip.",
                evidence: {
                    ...question.evidence,
                    transcriptLine: line.index,
                    cleanWindow: context.recording?.heard.get(line.index)?.cleanWindow ?? false,
                    labels: [target.label],
                    review: {
                        ...review,
                        ...(offered.length > choices.length ? { inputChoices: choices } : {}),
                        representative: clip,
                        context: { fromSec: start, toSec: contextTo },
                        ...(!exact ? { parents } : {}),
                        ...(voice ? { voice } : {}),
                    },
                },
            };
            if (offered.length === 1 && question.evidence?.reason !== "not-the-seat-person") {
                entry.question = `Only ${offered[0]} is listed for this clip. Do you hear them, someone else or several voices?`;
            }
            if (voice) {
                entry.question = `Who speaks in this clip? This can suggest a name for ${voice.related.length} similar passages. Only this clip is confirmed.`;
            }
            if (offered.length > choices.length) {
                entry.question =
                    "Who speaks in this clip? You can correct the channel. Choosing a person from the other channel changes only this clip.";
            }
            if (ask(entry, point)) {
                if (voice) {
                    this.spans.mark(voice);
                    for (const peer of voice.related) {
                        this.addressed.add(peer.index);
                    }
                }
                if (asked && !commitments.length) {
                    this.spare--;
                }
                asked = true;
                this.addressed.add(line.index);
            }
        }
        return asked;
    }
}

function singlePoint(source: RangeItem, line: { index: number; startSec: number; endSec: number }): NewItem {
    return {
        kind: "speaker-range",
        status: "suggested",
        label: source.label,
        fromSec: line.startSec,
        toSec: line.startSec,
        ...(source.speaker ? { speaker: source.speaker } : {}),
        ...(source.candidates ? { candidates: source.candidates } : {}),
        confidence: source.confidence,
        rules: [],
        evidence: {
            transcriptLine: line.index,
            endSec: line.endSec,
            qualitySource: source.id,
            reviewOnly: true,
            listen: true,
            attributionGuard: "review-only",
        },
    };
}
