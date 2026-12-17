import type { TurnModels } from "./Diarizer";
import { SherpaDiarizer } from "./SherpaDiarizer";

/** WeSpeaker ResNet34 LM for anonymous clustering only. Reject a renamed or substituted asset. */
export class WeSpeakerDiarizer extends SherpaDiarizer {
    override readonly id = "sherpa-wespeaker";
    protected override embeddingFile(models: TurnModels) {
        return models.wespeaker;
    }

    protected override acceptsEmbedding(digest: string) {
        return digest === "e9848563da86f263117134dfd7ad63c92355b37de492b55e325400c9d9c39012";
    }
}
