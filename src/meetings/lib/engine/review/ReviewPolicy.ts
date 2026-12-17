import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import type { NewItem } from "../../new-item";
import type { NewQuestion, QuestionContext } from "../../questions";
import type { selectReviewQuestions } from "./material-questions";

export type ReviewReport = Omit<ReturnType<typeof selectReviewQuestions>, "questions">;

export interface ReviewRequest {
    taken: MeetingItem[];
    voiceQuestions: NewQuestion[];
    candidates: NewQuestion[];
    context: QuestionContext;
    budget: number;
    minPriority?: number;
    words(): NewQuestion[];
    /** Returns true only for an additional question. The planner owns the draft and assigns IDs. */
    ask(question: NewQuestion, focus?: NewItem): boolean;
}

export interface ReviewPolicy {
    readonly material: boolean;
    asked(previous: MeetingItem[], taken: MeetingItem[], context: QuestionContext): Set<string>;
    schedule(request: ReviewRequest): ReviewReport | undefined;
}
