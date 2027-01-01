/** The ways in which a thumbnail is drawn: one file per way. A saved thumbnail names one of them. */
export const THUMBNAIL_LOOK_IDS = ["split", "banner", "burst"] as const;
export type ThumbnailLookId = (typeof THUMBNAIL_LOOK_IDS)[number];
