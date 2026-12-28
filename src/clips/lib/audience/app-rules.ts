/**
 * What the apps say themselves about rude words, read at the source on the day that stands beside it. The levels
 * (levels.ts) are built on this table, so a rule that changes is one row here.
 */

export interface AppRule {
    app: "youtube" | "tiktok" | "instagram" | "facebook";
    /** What the app says, in one sentence for a person. */
    says: string;
    source: string;
    /** The day on which somebody read it. */
    readOn: string;
}

export const APP_RULES: readonly AppRule[] = [
    {
        app: "youtube",
        says: "A strong word in the title or on the thumbnail earns nothing, a mild one there earns less, and so does a video that swears in most of its sentences. A word that is bleeped, muted or covered is fine everywhere.",
        source: "https://support.google.com/youtube/answer/6162278",
        readOn: "2026-12-28",
    },
    {
        app: "youtube",
        says: "Since July 2025 a strong word in the first 7 seconds may earn money too. Before, it earned less.",
        source: "https://support.google.com/youtube/answer/9725604",
        readOn: "2026-12-28",
    },
    {
        app: "tiktok",
        says: "The For You feed leaves out what may not suit a broad audience, from teenagers on. No number of seconds and no list of words is given.",
        source: "https://www.tiktok.com/safety/en-GB/policies-and-engagement/fyf-standards",
        readOn: "2026-12-28",
    },
];

/**
 * How long the start of a clip is. The only number that an app ever gave is the one of YouTube (row 2 above); the others
 * only speak of the start.
 */
export const FIRST_SEC = 7;
