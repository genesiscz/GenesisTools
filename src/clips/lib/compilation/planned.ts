import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import type { Clip } from "../clip";
import { masterOf, settled } from "./build";
import { hasCompilation } from "./store";
import { isByHand, itemsOf, readItem } from "./top-items";
import { placeOf } from "./top-moves";

/** The elements in the edit of a clip that a compilation wrote and nobody changed since. Empty for every other clip. */
export function plannedIn({ origin }: Pick<Clip, "origin">, edit: EditProject): Record<string, string> {
    const id = origin?.kind === "compilation" && hasCompilation(origin.compilation) ? origin.compilation : null;
    const built = id && masterOf(settled(id))?.built;

    if (!built) {
        return {};
    }

    const { planned, parts } = built;
    const places = new Map(parts.map((part) => [part.entry, placeOf(part)]));
    const own = itemsOf([...places.keys()], planned).filter(
        (item) =>
            item.id in planned &&
            !isByHand(readItem(edit, item, places.get(item.entry ?? "") ?? null), planned[item.id])
    );
    return Object.fromEntries(own.map(({ id: item }) => [item, planned[item]]));
}
