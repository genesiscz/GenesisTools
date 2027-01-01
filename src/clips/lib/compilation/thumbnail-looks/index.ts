import { banner } from "./banner";
import { burst } from "./burst";
import { THUMBNAIL_LOOK_IDS, type ThumbnailLookId } from "./ids";
import { split } from "./split";
import type { ThumbnailLook } from "./types";

const ROWS: Record<ThumbnailLookId, ThumbnailLook> = { split, banner, burst };

export const THUMBNAIL_LOOKS: readonly ThumbnailLook[] = THUMBNAIL_LOOK_IDS.map((id) => ROWS[id]);
export const thumbnailLook = (id: ThumbnailLookId): ThumbnailLook => ROWS[id];
export { THUMBNAIL_LOOK_IDS, type ThumbnailLookId } from "./ids";
export type { ThumbnailArt, ThumbnailLook } from "./types";
