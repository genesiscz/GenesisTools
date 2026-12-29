import { type Clip, movieBehind } from "../clip";
import { hasCompilation, readCompilation } from "../compilation/store";
import { readProposals } from "../proposals";
import { lookFor } from "../taste";
import { APP_RULES, type AppRule } from "./app-rules";
import { cleanText } from "./clean-texts";
import type { Audience } from "./levels";
import { ownSwears } from "./own-swears";
import { rudeness } from "./said-rudely";

/** The words that go out beside a clip: its title and its caption. */

/** The level that a clip stands on, without its scan. */
export function audienceOf({ movie, streamer, origin }: Pick<Clip, "movie" | "streamer" | "origin">): Audience {
    const ofVideo =
        origin?.kind === "compilation" && hasCompilation(origin.compilation)
            ? readCompilation(origin.compilation).audience
            : null;
    return ofVideo ?? readProposals(movieBehind(movie))?.look?.audience ?? lookFor(streamer).audience;
}

/** A title that the tool made, without the rude words that the level keeps out of every text. */
export const cleanTitle = (clip: Pick<Clip, "streamer" | "language">, title: string, level: Audience): string =>
    cleanText(title, {
        ...{ hidden: [], language: clip.language, streamer: null, swears: ownSwears(clip.streamer) },
        look: { audience: level },
    });

/** What the app says about the rude words of a text that goes to it, or null. A person decides; the text is his. */
export function sayOfApp(
    text: string,
    { app, streamer }: { app: AppRule["app"] | null; streamer: string | null }
): string | null {
    const swears = ownSwears(streamer);
    const rude = text.split(/\s+/u).filter((token) => rudeness(token, { streamer: null, swears }) !== undefined);
    const rule = APP_RULES.find((item) => item.app === app && item.about === "title");

    if (rude.length === 0) {
        return null;
    }

    const words = [...new Set(rude)].map((word) => `“${word}”`).join(", ");
    return `The text has ${words}. ${rule ? rule.says : "Not everybody may read it."}`;
}
