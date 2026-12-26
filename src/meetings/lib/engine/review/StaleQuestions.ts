import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { type QuestionContext, type QuestionItem, reviewEvidenceOf } from "../../questions";
import { automated } from "../evidence/automated";
import { microphoneVoiceOf } from "../evidence/SharedMicrophone";
import { ASKED_AFRESH, LINES_GONE } from "./ClosedQuestions";
import { contradictionOf } from "./contradiction";
import { previouslyAskedReviewTargets } from "./material-questions";

/** An open question about single lines that only rules made and that nobody touched. */
function untouched(item: MeetingItem): item is QuestionItem {
    return (
        item.kind === "question" &&
        item.about === "speaker" &&
        item.status === "suggested" &&
        (item.group ?? "rules") === "rules" &&
        !item.decision &&
        !item.comment &&
        !item.proposed &&
        // A question without a rule was written by hand.
        item.rules.length > 0 &&
        !item.rules.includes(MeetingRule.Agent) &&
        !item.rules.includes(MeetingRule.User) &&
        // These follow a whole voice, an answer or a microphone, and each has its own refresh.
        item.evidence?.witnesses === undefined &&
        !contradictionOf(item) &&
        !microphoneVoiceOf(item)
    );
}

/** The range of one line that a question about a passage made to have something to decide (`ReviewPassages`). */
function isPoint(item: MeetingItem): boolean {
    return (
        item.kind === "speaker-range" &&
        item.status === "suggested" &&
        !item.decision &&
        item.rules.length === 0 &&
        item.evidence?.qualitySource !== undefined &&
        item.evidence.attributionGuard === "review-only"
    );
}

const retire = (question: MeetingItem, retired: string) => {
    question.status = "rejected";
    question.evidence = { ...question.evidence, retired };
};

/**
 * Closes the open questions about single lines that earlier runs made. The run then asks again what this evidence
 * still leaves open, under the budget, and `ProposalReconciler.ask` opens the same question with its id. Without this
 * the questions of every earlier run stay, and they hold the places of the voices that nobody was asked about.
 *
 * A question whose range another question already asked about stays open: the run asks about such a range only once.
 */
export function setAsideLineQuestions(record: MeetingRecord): void {
    const { items } = record;
    const stale = new Set(items.filter(untouched));
    const covered = previouslyAskedReviewTargets(
        items.filter((item) => item.kind !== "question" || !stale.has(item)),
        record
    );
    const points = new Map(items.filter(isPoint).map((item) => [item.id, item]));

    for (const question of stale) {
        const parents = Object.keys(reviewEvidenceOf(question)?.parents ?? {});

        if ([...question.decides, ...parents].some((id) => covered.has(id))) {
            continue;
        }

        retire(question, ASKED_AFRESH);

        for (const id of question.decides) {
            const point = points.get(id);

            if (point) {
                retire(point, ASKED_AFRESH);
            }
        }
    }
}

/**
 * Closes the guesses and the questions whose lines are gone from the transcript. A source that names its speakers
 * again leaves ranges of a label that no line has at that time, and an answer about such a range changes no line.
 */
export function retireGoneLines(items: readonly MeetingItem[], transcript: QuestionContext["transcript"]): void {
    const starts = Map.groupBy(transcript, ({ speaker }) => speaker);
    const gone = new Set<string>();

    for (const item of items) {
        if (item.kind !== "speaker-range") {
            continue;
        }

        const { fromSec, toSec, label } = item;
        const heard = starts
            .get(label)
            ?.some(({ startSec }) => startSec !== undefined && fromSec <= startSec && startSec <= toSec);

        if (heard) {
            continue;
        }

        gone.add(item.id);

        if (item.status === "suggested" && automated(item)) {
            retire(item, LINES_GONE);
        }
    }

    for (const item of items) {
        if (
            item.kind === "question" &&
            item.status === "suggested" &&
            !item.decision &&
            item.decides.length > 0 &&
            item.decides.every((id) => gone.has(id))
        ) {
            retire(item, LINES_GONE);
        }
    }
}
