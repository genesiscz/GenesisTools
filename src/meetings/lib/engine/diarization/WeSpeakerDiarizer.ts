import { weSpeakerHash } from "../embedding/WindowEncoding";
import type { TurnModels } from "./Diarizer";
import { SherpaDiarizer } from "./SherpaDiarizer";

/** WeSpeaker ResNet34 LM for anonymous clustering only. Reject a renamed or substituted asset. */
export class WeSpeakerDiarizer extends SherpaDiarizer {
    override readonly id = "sherpa-wespeaker";
    protected override embeddingFile(models: TurnModels) {
        return models.wespeaker;
    }

    protected override acceptsEmbedding(digest: string) {
        return digest === weSpeakerHash;
    }
}
