import { ALL_LOOKS, libraryLook, usesOf } from "../looks";
import { TRANSITIONS } from "../transitions";
import type { Style, StyleKind, TextStyle, TransitionStyle } from "./types";

function textRows(): TextStyle[] {
    return ALL_LOOKS.flatMap((row) => {
        const look = libraryLook(row.id);

        if (!look) {
            return [];
        }

        return [
            {
                id: row.id,
                title: row.title,
                about: row.about,
                owner: "built-in" as const,
                revision: 1,
                basedOn: null,
                updatedAt: null,
                kind: "text" as const,
                uses: [...usesOf(row)],
                look,
            },
        ];
    });
}

const transitionRows = (): TransitionStyle[] =>
    TRANSITIONS.map((row) => ({
        id: row.id,
        title: row.title,
        about: row.about,
        owner: "built-in",
        revision: 1,
        basedOn: null,
        updatedAt: null,
        kind: "transition",
        transition: row.look,
    }));

/** Where the built-in rows of each kind come from. A new kind of style is one more row here. */
const BUILT_IN: Record<StyleKind, () => Style[]> = {
    text: textRows,
    transition: transitionRows,
    // A tool brings its own ready values, and the library knows none of them.
    values: () => [],
};

let made: Style[] | undefined;
/** They are code, and every read of the library builds them again otherwise: a video of sixty clips asks hundreds of times. */
export function builtInStyles(): Style[] {
    made ??= Object.values(BUILT_IN).flatMap((rows) => rows());
    return [...made];
}
