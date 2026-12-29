import { KEY_WORDS, type KeyEase, type KeyValues, keyValuesAt } from "@genesiscz/utils/recording-editor/keys";
import type { EditProject } from "@genesiscz/utils/recording-editor/project";

/**
 * The keys of a text, a layer or a zoom under one shape: `size` is the size of a text, the width of a layer and the
 * strength of a zoom, so that a window can place all three with one rule.
 */
export interface ItemKey {
    /** Seconds of the source movie. */
    at: number;
    x: number;
    y: number;
    size: number;
    opacity: number;
    turn: number;
    ease: KeyEase;
}

interface Moving {
    own: Omit<ItemKey, "at" | "ease">;
    keys: ItemKey[];
}

/** Which word the editor's own operation has for the size of a kind. */
const SIZE_WORD = { text: "size", layer: "width", zoom: "scale" } as const;
type MovingKind = keyof typeof SIZE_WORD;

function moving(
    kind: MovingKind,
    own: Moving["own"],
    track: ReadonlyArray<KeyValues & { atUs: number; ease?: KeyEase }> = []
): Moving {
    const word = SIZE_WORD[kind];
    const { size, ...rest } = own;
    const mine: KeyValues = { ...rest, [word]: size };
    return {
        own,
        keys: track.map((key) => {
            const now = keyValuesAt([key], mine, key.atUs);
            const { x = own.x, y = own.y, opacity = own.opacity, turn = own.turn } = now;
            return { at: key.atUs / 1e6, x, y, size: now[word] ?? size, opacity, turn, ease: key.ease ?? "linear" };
        }),
    };
}

/** How an element stands and moves; null for a kind that has no keys. */
export function movementOf(edit: EditProject, id: string): Moving | null {
    const note = edit.texts?.find((item) => item.id === id);

    if (note) {
        const { x, y, size, opacity = 1, turn = 0 } = note;
        return moving("text", { x, y, size, opacity, turn }, note.track);
    }

    const layer = edit.layers?.media.find((item) => item.id === id);

    if (layer) {
        const { x, y, width: size, opacity, turn = 0 } = layer;
        return moving("layer", { x, y, size, opacity, turn }, layer.track);
    }

    const zoom = edit.zooms.find((item) => item.id === id);
    return zoom
        ? moving("zoom", { x: zoom.focusX, y: zoom.focusY, size: zoom.scale, opacity: 1, turn: 0 }, zoom.track)
        : null;
}

/** The words that a key of this kind has in the editor's own operations. */
export function keyWords(
    kind: MovingKind,
    { size, ease, x, y, opacity, turn }: Omit<ItemKey, "at">
): KeyValues & { ease: KeyEase } {
    const all: KeyValues = { x, y, [SIZE_WORD[kind]]: size, ...(kind === "zoom" ? {} : { opacity, turn }) };
    return {
        ...Object.fromEntries(KEY_WORDS.flatMap((word) => (all[word] === undefined ? [] : [[word, all[word]]]))),
        ease,
    };
}
