import { defineMeetingPart } from "../modes/defineMeetingPart";
import { CapturedDiarizer } from "./CapturedDiarizer";
import type { Diarizer, TurnRequest } from "./Diarizer";
import { SherpaDiarizer } from "./SherpaDiarizer";

export const diarizers = defineMeetingPart<Diarizer>()({
    captured: () => new CapturedDiarizer(),
    sherpa: () => new SherpaDiarizer(),
});

export function detectTurns(binding: (typeof diarizers.ids)[number], request: TurnRequest) {
    return diarizers.create(binding).detect(request);
}
