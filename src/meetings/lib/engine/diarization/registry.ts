import { defineMeetingPart } from "../modes/defineMeetingPart";
import { CapturedDiarizer } from "./CapturedDiarizer";
import type { Diarizer, TurnRequest } from "./Diarizer";
import { GlobalDiarizer } from "./GlobalDiarizer";
import { RecordingDiarizer } from "./RecordingDiarizer";

export const diarizers = defineMeetingPart<Diarizer>()({
    captured: () => new CapturedDiarizer(),
    recording: () => new RecordingDiarizer(),
    global: () => new GlobalDiarizer(),
});

export function detectTurns(binding: (typeof diarizers.ids)[number], request: TurnRequest) {
    return diarizers.create(binding).detect(request);
}
