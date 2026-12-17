import { defineMeetingPart } from "../modes/defineMeetingPart";
import type { MeetingContextResult } from "./observations";

export interface TermSelection {
    select(context: MeetingContextResult): MeetingContextResult["terms"];
}

class NoContextTerms implements TermSelection {
    select() {
        return [];
    }
}

class ObservedTerms implements TermSelection {
    select(context: MeetingContextResult) {
        return context.terms;
    }
}

export const termSelectors = defineMeetingPart<TermSelection>()({
    legacy: () => new NoContextTerms(),
    contextual: () => new ObservedTerms(),
});
