import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { type NewQuestion, reviewEvidenceOf } from "../../questions";
import { needsSpeakerReview } from "../../speaker-scores";
import { ConsequentialReview } from "./ConsequentialReview";
import type { ReviewRequest } from "./ReviewPolicy";

/** Judge the focused clip, after the planner has found related passages. A budget
 * is a ceiling. No need to fill unused slots with incidental, isolated speech. */
export class FocusedReview extends ConsequentialReview {
    override schedule(request: ReviewRequest) {
        const recording = request.context.recording;
        if (!recording || !Array.from(recording.heard.values()).some((h) => h.verified)) {
            return super.schedule(request);
        }
        const items = new Map(request.taken.map((item) => [item.id, item]));
        const optional = new Set<string>();
        const asked = new Set<string>();
        const report = super.schedule({
            ...request,
            ask(question, point) {
                if (incidental({ question, items, heard: recording.heard })) {
                    for (const id of question.decides) {
                        optional.add(id);
                    }
                    return false;
                }
                for (const id of question.decides) {
                    asked.add(id);
                }
                return request.ask(question, point);
            },
        });
        const targetIds = [...optional].filter((id) => !asked.has(id));
        if (targetIds.length) {
            report.deferred.push({ reason: "low-consequence", targetIds });
            report.deferredCounts["low-consequence"] += targetIds.length;
        }
        return report;
    }
}

function incidental({
    question,
    items,
    heard,
}: {
    question: NewQuestion;
    items: ReadonlyMap<string, MeetingItem>;
    heard: NonNullable<ReviewRequest["context"]["recording"]>["heard"];
}) {
    const review = reviewEvidenceOf(question);
    const address = question.evidence?.transcriptLine;
    if (
        question.about !== "speaker" ||
        !review ||
        review.consequential ||
        review.voice ||
        review.counterexample ||
        typeof address !== "number" ||
        !question.decides.length
    ) {
        return false;
    }
    const clip = heard.get(address);
    if (clip && (!clip.verified || clip.kind === "overlap" || clip.kind === "multiple")) {
        return false;
    }
    return question.decides.every((id) => {
        const item = items.get(id);
        return (
            item?.kind === "speaker-range" &&
            item.status === "suggested" &&
            !item.decision &&
            (!item.speaker || needsSpeakerReview(item)) &&
            !item.evidence?.labelConflict &&
            !item.evidence?.channelConflict &&
            !item.evidence?.independentReview &&
            item.evidence?.strangerStretch === undefined &&
            item.evidence?.exclusionStretch === undefined &&
            !item.rules.includes(MeetingRule.User) &&
            !item.rules.includes(MeetingRule.Agent)
        );
    });
}
