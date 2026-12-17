import type { SherpaRequest, SherpaResult } from "./SherpaDiarizer";
import type { AnonymousTurn } from "./turns";

export type TurnRequest = SherpaRequest & { readonly lines: readonly AnonymousTurn[] };
export interface Diarizer {
    readonly needsProjection: boolean;
    detect(request: TurnRequest): Promise<SherpaResult>;
}
