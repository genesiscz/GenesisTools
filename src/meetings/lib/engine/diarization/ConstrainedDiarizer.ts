import { SherpaDiarizer } from "./SherpaDiarizer";

/** The same native segmentation and CAM++ groups, with an exclusive-speech comparison inside the child. */
export class ConstrainedDiarizer extends SherpaDiarizer {
    override readonly id = "constrained";
    protected override readonly grouping = "constrained";
    protected override acceptsEmbedding(digest: string) {
        return digest === "aa3cfc16963a10586a9393f5035d6d6b57e98d358b347f80c2a30bf4f00ceba2";
    }
}
