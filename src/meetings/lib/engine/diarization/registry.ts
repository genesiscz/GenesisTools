import { defineMeetingPart } from "../modes/defineMeetingPart";
import { CapturedDiarizer } from "./CapturedDiarizer";
import type { Diarizer, TurnRequest } from "./Diarizer";
import { GlobalDiarizer } from "./GlobalDiarizer";

export const diarizers = defineMeetingPart<Diarizer>()({
    captured: () => new CapturedDiarizer(),
    global: () => new GlobalDiarizer(),
});

export function detectTurns(binding: (typeof diarizers.ids)[number], request: TurnRequest) {
    return diarizers.create(binding).detect(request);
}
