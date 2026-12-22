import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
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

export interface AskedRequest {
    previous: MeetingItem[];
    taken: MeetingItem[];
    context: QuestionContext;
    /** The meeting itself. A run without recording observations still checks stored offers against it. */
    record: MeetingRecord;
}

export interface ReviewPolicy {
    readonly material: boolean;
    asked(request: AskedRequest): Set<string>;
    schedule(request: ReviewRequest): ReviewReport | undefined;
}
