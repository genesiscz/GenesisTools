import { forgetStyle, listStyles, saveStyle } from "@genesiscz/utils/recording-editor/style-library/store";
import { bleep } from "../../effects/bleep";
import { checkValues, mergeValues, type ParamValues } from "../../params";
import { mixOf } from "../plan";
import { cartoon } from "./cartoon";
import { duck } from "./duck";
import { quiet } from "./quiet";
import { secret } from "./secret";
import { television } from "./television";
import type { MixSet } from "./types";

export type { MixSet } from "./types";

/** The ready mixes, the first one is what everybody knows. A new one is a file and a line here. */
export const MIX_SETS: readonly MixSet[] = [television, duck, secret, quiet, cartoon];

/** Under this name his own mixes stand in the library of styles. */
const IN_LIBRARY = "hidden-word";

export interface ListedSet extends MixSet {
    own: boolean;
}

export function listSets(): ListedSet[] {
    const own = listStyles({ kind: "values" }).flatMap((style): ListedSet[] =>
        style.kind === "values" && style.of === IN_LIBRARY
            ? [{ id: style.id, title: style.title, about: "Your own mix.", values: style.values, own: true }]
            : []
    );
    return [...MIX_SETS.map((item) => ({ ...item, own: false })), ...own];
}

export function setNamed(id: string): ListedSet {
    const found = listSets().find((item) => item.id === id);

    if (!found) {
        throw new Error(
            `No mix ${id}. There are: ${listSets()
                .map((item) => item.id)
                .join(", ")}`
        );
    }

    return found;
}

/** Keeps a mix of his in the library of styles. The same title again is the same mix, changed. */
export function saveSet(title: string, values: ParamValues): ListedSet {
    const kept = mergeValues(undefined, checkValues(bleep.params, mixOf(values)));
    const plain = Object.fromEntries(
        Object.entries(kept).flatMap(([key, value]) =>
            typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? [[key, value]] : []
        )
    );

    if (Object.keys(plain).length === 0) {
        throw new Error("This is the usual way to hide a word, so there is nothing to save");
    }

    return setNamed(saveStyle({ kind: "values", title, of: IN_LIBRARY, values: plain }).id);
}

export const forgetSet = (id: string): boolean => {
    if (MIX_SETS.some((item) => item.id === id)) {
        throw new Error("This mix belongs to the app. Only your own ones can go");
    }

    return forgetStyle(id);
};

/**
 * What a set changes: everything that a mix is made of, so that nothing of the mix before it stays, such as an emoji of a duck
 * under a horn.
 */
export function valuesOfSet({ values }: Pick<MixSet, "values">): ParamValues {
    const all = mixOf(Object.fromEntries(bleep.params.map(({ id }) => [id, null])));
    return { ...all, ...values };
}
