import type { Diarizer, TurnRequest } from "./Diarizer";
import { capturedTurns, type TurnResult } from "./turns";

export class CapturedDiarizer implements Diarizer {
    readonly id = "captured";
    readonly needsProjection = false;
    async detect(request: TurnRequest): Promise<TurnResult> {
        return request.signal?.aborted ? { kind: "cancelled", reason: "aborted" } : capturedTurns(request);
    }
}
