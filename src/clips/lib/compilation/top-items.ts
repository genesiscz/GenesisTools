import { hashOf } from "@genesiscz/utils/ai/media/order";
import { recordingItemId } from "@genesiscz/utils/recording-editor/item-ids";
import type { EditClip, EditProject } from "@genesiscz/utils/recording-editor/project";
import { movedText } from "@genesiscz/utils/recording-editor/text-look-ops";

/**
 * The elements of the edit over the whole that the plan writes, and whose each of them is now. The plan remembers a sha
 * of what it wrote. An element that is not like that any more was changed by a person, and then it is his: the plan
 * leaves it as it is until he gives it back.
 */

export type TopKind =
    | "piece"
    | "join"
    | "note"
    | "marker"
    | "intro"
    | "end"
    | "music"
    | "frame"
    | "note-look"
    | "join-look";

export interface TopItem {
    /** Its key in `planned`. A piece, a note and a marker have the same id in the edit. */
    id: string;
    kind: TopKind;
    entry: string | null;
    look?: string;
}

/** Where a part lies in the joined movie, in microseconds. */
export interface Place {
    fromUs: number;
    toUs: number;
}

const ofEntry = (kind: TopKind, prefix: string) => (entry: string) => ({ id: `${prefix}${entry}`, kind, entry });
export const ITEMS = {
    piece: ofEntry("piece", "plan-"),
    // As `item.list` names the join of this piece.
    join: ofEntry("join", "join-plan-"),
    note: ofEntry("note", "plan-note-"),
    marker: ofEntry("marker", "plan-marker-"),
    intro: { id: "plan-intro", kind: "intro", entry: null },
    end: { id: "plan-end", kind: "end", entry: null },
    music: { id: "plan-music", kind: "music", entry: null },
    frame: { id: "plan-frame", kind: "frame", entry: null },
} as const satisfies Record<string, TopItem | ((entry: string) => TopItem)>;

const NOTE_LOOK = "plan-look-";
const JOIN_LOOK = "plan-joinlook-";
export const lookItem = (kind: "note-look" | "join-look", look: string): TopItem => ({
    id: `${kind === "note-look" ? NOTE_LOOK : JOIN_LOOK}${look}`,
    kind,
    entry: null,
    look,
});

/** Everything that a plan can have written into an edit with these entries. */
export function itemsOf(entries: readonly string[], planned: Readonly<Record<string, string>>): TopItem[] {
    const looks = Object.keys(planned).flatMap((id) => {
        const kind = id.startsWith(NOTE_LOOK) ? "note-look" : id.startsWith(JOIN_LOOK) ? "join-look" : null;
        return kind ? [lookItem(kind, id.slice((kind === "note-look" ? NOTE_LOOK : JOIN_LOOK).length))] : [];
    });
    return [
        ...entries.flatMap((entry) => [ITEMS.piece(entry), ITEMS.join(entry), ITEMS.note(entry), ITEMS.marker(entry)]),
        ...[ITEMS.intro, ITEMS.end, ITEMS.music, ITEMS.frame],
        ...looks,
    ];
}

/** The pieces that play in this place, in the order they play. One that reaches over its border is cut there. */
export function piecesIn(edit: Pick<EditProject, "clips">, { fromUs, toUs }: Place): EditClip[] {
    return edit.clips.flatMap((piece) => {
        const from = Math.max(piece.fromUs, fromUs);
        const to = Math.min(piece.toUs, toUs);

        if (to <= from) {
            return [];
        }

        const id = piece.fromUs >= fromUs ? piece.id : recordingItemId("c");
        return [{ ...piece, id, fromUs: from, toUs: to }];
    });
}

/** What an element says, without its id and with its times counted from the start of its part. Null: it is not there. */
export function readItem(edit: EditProject, item: TopItem, place: Place | null): unknown {
    const start = place?.fromUs ?? 0;
    const pieces = place ? piecesIn(edit, place) : [];

    switch (item.kind) {
        case "piece":
            return pieces.length > 0
                ? pieces.map(({ fromUs, toUs, speed }) => [fromUs - start, toUs - start, speed])
                : null;
        case "join":
            return edit.transitions?.joins?.[pieces[0]?.id ?? ""] ?? null;
        case "note": {
            const text = edit.texts?.find(({ id }) => id === item.id);

            if (!text) {
                return null;
            }

            const { id: _id, lane: _lane, ...said } = movedText(text, -start);
            return { ...said, startUs: text.startUs - start, endUs: text.endUs - start };
        }
        case "marker": {
            const marker = edit.markers?.find(({ id }) => id === item.id);
            return marker ? [marker.atUs - start, marker.label] : null;
        }
        case "intro":
            return edit.cards?.intro ?? null;
        case "end":
            return edit.cards?.end ?? null;
        case "music":
            return edit.audio.music ?? null;
        case "frame":
            return edit.frame ?? null;
        case "note-look":
            return edit.looks?.[item.look ?? ""] ?? null;
        case "join-look":
            return edit.transitions?.looks?.[item.look ?? ""] ?? null;
    }
}

export const shaOf = (value: unknown): string => hashOf(value);

/** True when a person changed it, took it out, or put it there himself. */
export function isByHand(value: unknown, planned: string | undefined): boolean {
    return planned === undefined ? value !== null : value === null || shaOf(value) !== planned;
}

const SAYS: Record<TopKind, (title: string) => string> = {
    piece: (title) => `The cuts in ${title}`,
    join: (title) => `The transition to ${title}`,
    note: (title) => `The note of ${title}`,
    marker: (title) => `The chapter mark of ${title}`,
    intro: () => "The intro card of the editor",
    end: () => "The end card of the editor",
    music: () => "The music",
    frame: () => "The frame",
    "note-look": (look) => `The style "${look}" of the notes`,
    "join-look": (look) => `The transition "${look}"`,
};

/** "The note of The bridge" */
export const sayItem = (item: TopItem, title: string | undefined): string =>
    SAYS[item.kind](item.look ?? title ?? "a clip");
