import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import { previouslyAskedReviewTargets, selectReviewQuestions } from "./material-questions";
import { refreshVoiceOffers } from "./RecurringReview";
import { ReviewPassages } from "./ReviewPassages";
import type { ReviewPolicy, ReviewRequest } from "./ReviewPolicy";

export class ConsequentialReview implements ReviewPolicy {
    readonly material = true;
    asked(_previous: MeetingItem[], taken: MeetingItem[], context: ReviewRequest["context"]) {
        refreshVoiceOffers(taken, context.recording?.record);
        return previouslyAskedReviewTargets(taken, context.recording?.record);
    }
    schedule(request: ReviewRequest) {
        const { voiceQuestions, candidates, taken, words, context, budget, minPriority } = request;
        const { questions, ...deferrals } = selectReviewQuestions(
            [...voiceQuestions, ...candidates, ...words()],
            taken,
            { budget, minPriority, context }
        );
        const slots = questions.filter((question) => question.group !== "words").length;
        const passages = new ReviewPassages(request, Math.max(0, request.budget - slots));
        for (const question of questions) {
            passages.ask(question);
        }
        return deferrals;
    }
}
