import type { Subject } from "@genesiscz/utils/video/measure/channel";
import type { Detector } from "@genesiscz/utils/video/measure/detector";

export const RECIPE_IDS = ["speaker", "fall"] as const;
export type RecipeId = (typeof RECIPE_IDS)[number];

export interface Recipe {
    groups: readonly Detector["group"][];
    /** Which of the subjects that the movie has this recipe judges. */
    judges(of: Subject): boolean;
}

export const RECIPES: Record<RecipeId, Recipe> = {
    speaker: {
        groups: ["voice", "words", "face", "heard"],
        judges: (of) => !of.startsWith("thing:"),
    },
    fall: {
        groups: ["thing"],
        judges: (of) => of.startsWith("thing:"),
    },
};
