import { hashOf } from "@genesiscz/utils/ai/media/order";
import { namesSources, sourceNames } from "./cited";
import { picturesOf } from "./shots";
import type { StudioVideo } from "./types";

/**
 * Of everything in the script that a viewer sees or hears. A movie says what the script says as long as both have the
 * same one. It reads nothing but the script, so a post, the clock and the window can ask for it at any time.
 */
export function scriptKey(video: StudioVideo): string {
    const { scenes, series, found, music } = video;
    const { language, voice, look, cast } = series;
    const used = new Set([
        ...scenes.flatMap(({ shots }) => shots.flatMap(({ see }) => picturesOf(see))),
        ...(music ? [music.found] : []),
    ]);
    return hashOf([
        scenes.map(({ id, say, sayAs, spoken, shots, picked }) => [
            id,
            say,
            sayAs,
            spoken && [spoken.sha, spoken.of],
            shots,
            picked,
        ]),
        [language, voice.provider, voice.model, voice.name],
        [look, cast],
        found.filter(({ id }) => used.has(id)).map(({ id, file }) => [id, file.sha]),
        music,
        scenes.some(namesSources) ? sourceNames(video) : null,
    ]).slice(0, 24);
}
