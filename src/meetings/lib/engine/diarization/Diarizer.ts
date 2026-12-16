import type { SherpaRequest, SherpaResult } from "./SherpaDiarizer";
import type { AnonymousTurn } from "./turns";

export type TurnRequest = SherpaRequest & { readonly lines: readonly AnonymousTurn[] };
export interface Diarizer {
    detect(request: TurnRequest): Promise<SherpaResult>;
}
