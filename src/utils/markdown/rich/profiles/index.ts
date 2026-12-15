import { emailProfile } from "./email";
import { htmlProfile } from "./html";
import { teamsProfile } from "./teams";
import type { RichProfile } from "./types";

export type { RichProfile, RichRewrites, RichStyledTag } from "./types";

/** A new paste target is one file in this folder and one row here. */
export const RICH_PROFILE_NAMES = ["teams", "email", "html"] as const;

export type RichProfileName = (typeof RICH_PROFILE_NAMES)[number];

const RICH_PROFILES: Record<RichProfileName, RichProfile> = {
    teams: teamsProfile,
    email: emailProfile,
    html: htmlProfile,
};

export function richProfile(name: RichProfileName): RichProfile {
    return RICH_PROFILES[name];
}

export function isRichProfileName(value: string): value is RichProfileName {
    return (RICH_PROFILE_NAMES as readonly string[]).includes(value);
}
