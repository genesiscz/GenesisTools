import type { CLIP_PLATFORMS } from "../channels";

/** The name of each site as a person reads it. A new platform does not compile until it has a name. */
export const SITE_NAMES: Record<(typeof CLIP_PLATFORMS)[number], string> = {
    tiktok: "TikTok",
    instagram: "Instagram",
    youtube: "YouTube",
    x: "X",
    facebook: "Facebook",
};
