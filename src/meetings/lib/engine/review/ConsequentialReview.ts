import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import { previouslyAskedReviewTargets, selectReviewQuestions } from "./material-questions";
import type { ReviewPolicy, ReviewRequest } from "./ReviewPolicy";

export class ConsequentialReview implements ReviewPolicy {
    readonly material = true;
    asked(_previous: MeetingItem[], taken: MeetingItem[], context: ReviewRequest["context"]) {
        return previouslyAskedReviewTargets(taken, context.recording?.record);
    }
    schedule({ voiceQuestions, candidates, taken, words, context, budget, minPriority, ask }: ReviewRequest) {
        const { questions, ...deferrals } = selectReviewQuestions(
            [...voiceQuestions, ...candidates, ...words()],
            taken,
            { budget, minPriority, context }
        );
        for (const question of questions) {
            ask(question);
        }
        return deferrals;
    }
}
