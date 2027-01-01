import { ACTORS } from "./actors";
import { ACTS } from "./acts";
import { boardNamed } from "./boards";
import type { SceneValues } from "./data";
import { PLACES } from "./places";

/** What does not fit together in a scene: a name that nobody has, or something that is left out. */

export interface Misfit {
    path: Array<string | number>;
    message: string;
}

const listed = (names: readonly string[]) => names.join(", ");

export function misfitsOf({ place, into, camera, actors, labels, board }: SceneValues): Misfit[] {
    const found: Misfit[] = [];
    const add = (path: Misfit["path"], message: string) => found.push({ path, message });
    const isEntering = camera.move === "enter";
    const outside = PLACES[place].spots;
    const inside = isEntering && into ? PLACES[into].spots : {};
    const spots = { ...inside, ...outside };
    const ids = actors.map(({ id }) => id);
    const isKnown = (name: string) => name in spots || ids.includes(name);
    const unknown = (name: string) =>
        `"${name}" is no spot of this place and no actor. Spots: ${listed(Object.keys(spots))}. Actors: ${listed(ids) || "none"}`;

    for (const [index, { id, is, at, color, amount, acts }] of actors.entries()) {
        if (ids.indexOf(id) !== index || id in spots) {
            add(
                ["actors", index, "id"],
                `The id "${id}" is taken. Each actor needs his own, and it may not be the name of a spot`
            );
        }

        if (!(at in spots)) {
            add(["actors", index, "at"], `"${at}" is no spot here. Spots: ${listed(Object.keys(spots))}`);
        }

        const { colors, amountIs } = ACTORS[is];

        if (color !== "own" && !colors.includes(color)) {
            add(
                ["actors", index, "color"],
                colors.length > 0 ? `${is} can be: ${listed(colors)}` : `${is} has only its own color`
            );
        }

        if (amount !== null && amountIs === null) {
            add(["actors", index, "amount"], `${is} shows no amount`);
        }

        for (const [step, act] of acts.entries()) {
            const path = ["actors", index, "acts", step, "to"];

            if (act.to === undefined) {
                if (ACTS[act.do].needs === "to") {
                    add(path, `"${act.do}" needs a "to"`);
                }
            } else if (act.to === id) {
                add(path, "An actor cannot do this to himself");
            } else if (!isKnown(act.to)) {
                add(path, unknown(act.to));
            }
        }
    }

    for (const [index, { on }] of labels.entries()) {
        if (!isKnown(on)) {
            add(["labels", index, "on"], unknown(on));
        }
    }

    for (const side of ["to", "from"] as const) {
        const name = camera[side];

        if (name !== null && !isKnown(name)) {
            add(["camera", side], unknown(name));
        }
    }

    if (
        camera.to === null &&
        (camera.move === "push" || camera.move === "pull" || camera.move === "pan" || isEntering)
    ) {
        add(["camera", "to"], `The camera "${camera.move}" needs a "to"`);
    }

    if (isEntering !== (into !== null)) {
        add(["into"], 'The camera "enter" and the place in "into" go together');
    }

    if (board) {
        const values = boardNamed(board.drawing).values.strict().safeParse(board.values);
        const [issue] = values.success ? [] : values.error.issues;

        if (issue) {
            add(["board", "values", ...issue.path.map(String)], issue.message);
        }
    }

    return found;
}
