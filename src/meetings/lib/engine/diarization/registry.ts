import { defineMeetingPart } from "../modes/defineMeetingPart";
import { CapturedDiarizer } from "./CapturedDiarizer";
import { ConstrainedDiarizer } from "./ConstrainedDiarizer";
import type { Diarizer, TurnRequest } from "./Diarizer";
import { FrameAwareDiarizer } from "./FrameAwareDiarizer";
import { GlobalDiarizer } from "./GlobalDiarizer";
import { RecordingDiarizer } from "./RecordingDiarizer";
import { SherpaDiarizer } from "./SherpaDiarizer";
import { WeSpeakerDiarizer } from "./WeSpeakerDiarizer";
import { WindowedDiarizer } from "./WindowedDiarizer";

export const diarizers = defineMeetingPart<Diarizer>()({
    captured: () => new CapturedDiarizer(),
    recording: () => new RecordingDiarizer(),
    global: () => new GlobalDiarizer(),
    sherpa: () => new SherpaDiarizer(),
    "sherpa-wespeaker": () => new WeSpeakerDiarizer(),
    constrained: () => new ConstrainedDiarizer(),
    "frame-aware": () => new FrameAwareDiarizer(),
    windowed: () => new WindowedDiarizer(),
});

export function detectTurns(binding: (typeof diarizers.ids)[number], request: TurnRequest) {
    return diarizers.create(binding).detect(request);
}
