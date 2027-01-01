import type { SKRSContext2D } from "@napi-rs/canvas";
import type { Picture } from "../../studio/drawing";
import type { ThumbnailLookId } from "./ids";

export interface ThumbnailArt {
    /** A still of the clip, the whole picture of it. */
    frame: Picture;
    /** The cut-out pictures, from left to right. */
    heads: readonly Picture[];
    words: string;
    color: string;
    width: number;
    height: number;
}

export interface ThumbnailLook {
    id: ThumbnailLookId;
    title: string;
    /** The colour that it has when nobody chose one. */
    color: string;
    draw(context: SKRSContext2D, art: ThumbnailArt): void;
}
