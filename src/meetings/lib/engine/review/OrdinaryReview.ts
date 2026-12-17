import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { selectQuestions } from "../../question-select";
import { questionRank } from "../../questions";
import type { ReviewPolicy, ReviewRequest } from "./ReviewPolicy";

export class OrdinaryReview implements ReviewPolicy {
    readonly material = false;
    asked(previous: MeetingItem[]) {
        return new Set(
            previous.flatMap((item) =>
                item.kind === "question" && item.evidence?.retired !== "speaker-eligibility" ? item.decides : []
            )
        );
    }
    schedule({ candidates, voiceQuestions, taken, budget, minPriority, ask, words }: ReviewRequest) {
        const wordLines = new Set<number>();
        const worth = [
            ...selectQuestions(
                candidates.filter((question) => question.evidence?.labelConflict === true),
                []
            ),
            ...selectQuestions(
                candidates.filter((question) => question.evidence?.labelConflict !== true),
                taken
            ),
        ]
            .filter((question) => (question.priority ?? 0) >= (minPriority ?? 0))
            .sort((a, b) => questionRank(b) - questionRank(a))
            .filter((question) => {
                // One unknown word asked per line: four words of one line are one listen, not four.
                if (question.about !== "term" || !question.rules.includes(MeetingRule.UnknownWord)) {
                    return true;
                }

                const line = Math.round(question.fromSec);

                if (wordLines.has(line)) {
                    return false;
                }

                wordLines.add(line);
                return true;
            });
        // An exclusion (another person's voice on a shared seat) and a review-only range (a roster elimination) are asked
        // whatever the budget, even a zero one. A stranger stretch's question is a speaker question of the group rules like
        // any other: it comes first, inside the budget.
        const isStranger = (question: (typeof voiceQuestions)[number]) =>
            question.evidence?.reason === "not-the-seat-person";
        const exclusions = voiceQuestions.filter((question) => !isStranger(question));
        const strangers = voiceQuestions.filter(isStranger);
        let left = budget;
        const ordered = [
            ...exclusions.map((question) => ({ question, exempt: true })),
            ...[...strangers, ...worth].map((question) => ({ question, exempt: false })),
        ];

        for (const { question, exempt } of ordered) {
            if (!exempt && left <= 0) {
                break;
            }
            if (ask(question) && !exempt) {
                left--;
            }
        }
        // Existing word coverage includes the questions just accepted above.
        for (const question of words()) {
            ask(question);
        }
        return undefined;
    }
}
