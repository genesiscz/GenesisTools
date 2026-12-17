import type { ScreenContextTimeline } from "../../screen-timeline";
import type { MeetingContextInput, MeetingContextScreen } from "./observations";
export interface ContextReader {
    readonly screen: boolean;
    read(
        input: MeetingContextInput,
        observationGroup: string
    ): { screen: MeetingContextScreen; timeline?: ScreenContextTimeline };
}
