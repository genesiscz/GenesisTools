import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { recordingItemId } from "@genesiscz/utils/recording-editor/item-ids";
import {
    type EditClip,
    type EditProject,
    editProjectSchema,
    wholeProject,
} from "@genesiscz/utils/recording-editor/project";
import { withoutUnusedLooks } from "@genesiscz/utils/recording-editor/text-look-ops";
import { type JoinTransition, keptLooks, transitionsSchema } from "@genesiscz/utils/recording-editor/transition-data";
import { cardEntries, END_ID } from "./cards";
import { noteHeight } from "./note-place";
import { ITEMS, isByHand, itemsOf, lookItem, piecesIn, readItem, sayItem, shaOf, type TopItem } from "./top-items";
import { moveWork, placeOf, toUs } from "./top-moves";
import { frameOf, joinOf, markerOf, musicOf, noteText, type PlacedPart, type TopLooks } from "./top-write";
import { type BuiltPart, noteOf, type Plan } from "./types";

/** The edit over the whole as it lies beside the movie, and what the build that wrote it knew. */
export interface KeptTop {
    edit: EditProject;
    parts: readonly BuiltPart[];
    planned: Readonly<Record<string, string>>;
}

export interface TopRequest {
    plan: Plan;
    /** The parts as they lie in `movie`. An entry of the plan without a part is not in the movie yet. */
    parts: readonly PlacedPart[];
    movie: { video: string; width: number; height: number };
    kept: KeptTop | null;
    looks: TopLooks;
    /** The keys of the items that a person gives back to the plan. */
    reset?: ReadonlySet<string>;
}

export interface ByHand {
    item: string;
    entry: string | null;
    say: string;
}

export interface TopAnswer {
    edit: EditProject;
    planned: Record<string, string>;
    /** What a person changed, so the plan left it as it is. */
    byHand: ByHand[];
    /** Work of a person that has no place in this movie. */
    lost: string[];
    /** Work of a person that is there and may look different. */
    touched: string[];
}

type Items = ReadonlyMap<string, TopItem>;

/** The elements that a person changed in the edit, read on the movie that it was made for. */
function changedByHand({ edit, parts, planned }: KeptTop, reset: ReadonlySet<string>): Items {
    const places = new Map(parts.map((part) => [part.entry, placeOf(part)]));
    const items = itemsOf([...places.keys()], planned).filter((item) => {
        const value = readItem(edit, item, places.get(item.entry ?? "") ?? null);
        // A look goes from the edit with the last text that uses it, and nobody chose that.
        const isUnused = item.look !== undefined && value === null;
        return !reset.has(item.id) && !isUnused && isByHand(value, planned[item.id]);
    });
    return new Map(items.map((item) => [item.id, item]));
}

const PLAYS = "a part that plays";

/** The edit with nothing in it but the work of the person, on the new movie. */
function hisWork(
    { kept, parts, stays }: { kept: KeptTop; parts: readonly PlacedPart[]; stays(item: TopItem): boolean },
    source: EditProject["source"]
) {
    const { edit, parts: before } = kept;
    const plans = new Set(
        before.flatMap(({ entry }) =>
            [ITEMS.note(entry), ITEMS.marker(entry)].flatMap((item) => (stays(item) ? [] : [item.id]))
        )
    );
    const isHere = new Set(parts.map(({ entry }) => entry));
    const pieces = before
        .filter(({ entry }) => isHere.has(entry))
        .flatMap((part) => (stays(ITEMS.piece(part.entry)) ? piecesIn(edit, placeOf(part)) : [wholeOf(part)]));
    const own = {
        ...edit,
        // Never empty, because an edit plays something; the pieces of the plan are written anew anyway.
        clips: pieces.length > 0 ? pieces : before.map(wholeOf),
        texts: edit.texts?.filter(({ id }) => !plans.has(id)),
        markers: edit.markers?.filter(({ id }) => !plans.has(id)),
    };
    const moved = moveWork({ edit: own, before, now: parts, source });
    return { ...moved, lost: moved.lost.filter((what) => what !== PLAYS) };
}

const wholeOf = (part: Pick<BuiltPart, "entry" | "fromSec" | "toSec">): EditClip => ({
    id: ITEMS.piece(part.entry).id,
    ...placeOf(part),
    speed: 1,
});

/** A piece that the move added has a number for a name, and the next move gives the same one again. */
const named = (piece: EditClip): EditClip =>
    /^cnew\d+$/u.test(piece.id) ? { ...piece, id: recordingItemId("c") } : piece;

/**
 * The edit over the joined movie. The plan writes one piece, one chapter mark and one note for each clip, a piece for each
 * card, a transition at each join, the music and the frame. What a person changed of these stays as he left it, and so does all that
 * he added. Pure: what the clips say comes with `parts`, and the looks with `looks`.
 */
export function planTop({ plan, parts, movie, kept, looks, reset = new Set() }: TopRequest): TopAnswer {
    const last = parts.at(-1);

    if (!last) {
        throw new Error("There is no clip in this compilation yet, so there is nothing to build");
    }

    const format = formatNamed(plan.format);
    const source = { ...movie, durationUs: toUs(last.toSec) };
    const entries = new Map([...plan.entries, ...cardEntries(plan)].map((entry) => [entry.id, entry]));
    const byHand: Items = kept ? changedByHand(kept, reset) : new Map();
    const here = new Set(parts.map(({ entry }) => entry));
    // A clip that is out of the plan and still in the movie stays as it is until the next build.
    const stays = (item: TopItem) =>
        byHand.has(item.id) || (item.entry !== null && here.has(item.entry) && !entries.has(item.entry));
    const work = kept ? hisWork({ kept, parts, stays }, source) : { edit: wholeProject(source), lost: [], touched: [] };
    const his = work.edit;
    const rows = parts.map((part) => {
        const isHis = kept !== null && stays(ITEMS.piece(part.entry));
        const pieces = isHis ? piecesIn(his, placeOf(part)).map(named) : [wholeOf(part)];
        const was = kept?.parts.find(({ entry }) => entry === part.entry);
        const oldFirst = was && kept ? piecesIn(kept.edit, placeOf(was))[0] : undefined;
        return {
            part,
            entry: entries.get(part.entry),
            pieces,
            oldJoin: kept?.edit.transitions?.joins?.[oldFirst?.id ?? ""],
        };
    });
    const playing = rows.some(({ pieces }) => pieces.length > 0)
        ? rows.filter(({ pieces }) => pieces.length > 0)
        : rows.map((row) => ({ ...row, pieces: [wholeOf(row.part)] }));
    const clips = playing.flatMap(({ pieces }) => pieces);

    const joins = new Map<string, JoinTransition>();

    for (const [index, { part, entry, pieces, oldJoin }] of playing.entries()) {
        const join = stays(ITEMS.join(part.entry)) ? oldJoin : entry && joinOf(plan, entry, looks);

        if (index > 0 && join) {
            joins.set(pieces[0].id, join);
        }
    }

    const notReset = <T>(kind: "note-look" | "join-look", all: Record<string, T> | undefined) =>
        Object.entries(all ?? {}).filter(([id]) => !reset.has(lookItem(kind, id).id));
    const firsts = new Set(playing.map(({ pieces }) => pieces[0].id));
    const inside = Object.entries(his.transitions?.joins ?? {}).filter(
        ([id]) => !firsts.has(id) && clips.some((piece) => piece.id === id)
    );
    const markers = playing.flatMap(({ part, pieces }) =>
        // The end belongs to the chapter before it.
        stays(ITEMS.marker(part.entry)) || part.entry === END_ID ? [] : [markerOf(part.entry, part.title, pieces[0])]
    );
    // The copies in the edit win: a look that changed in the library since is offered to the person and never taken by itself.
    const noteLooks = { ...looks.notes, ...Object.fromEntries(notReset("note-look", his.looks)) };
    // Also the note that a person moved: without it the others would find another height.
    const planned = playing.flatMap(({ part, entry, pieces }) => {
        const note = entry ? noteText({ plan, format, entry, lines: part.lines, pieces }) : null;
        const look = noteLooks[note?.look ?? ""];
        const isFree = entry !== undefined && !noteOf(plan, entry).place;
        return note ? [{ note, look, isFree, startUs: placeOf(part).fromUs, texts: part.texts, of: part.entry }] : [];
    });
    const y = noteHeight(
        planned.filter(({ isFree, look }) => isFree && look),
        format
    );
    const notes = planned
        .filter(({ of }) => !stays(ITEMS.note(of)))
        .map(({ note, isFree }) => (isFree ? { ...note, y } : note));
    /** What a person changed, else what the plan says. */
    const one = <T>(item: TopItem, changed: T | undefined, wanted: T | undefined): T | undefined =>
        byHand.has(item.id) ? changed : wanted;
    const { music: _music, ...audio } = his.audio;
    const music = one(ITEMS.music, his.audio.music, musicOf(plan));
    // The cards of the plan are parts of the movie. One of the editor's own is a person's; until 2026-12-28 20:00 the plan
    // wrote those too, and such a one goes.
    const [intro, end] = [one(ITEMS.intro, his.cards?.intro, undefined), one(ITEMS.end, his.cards?.end, undefined)];
    const joinLooks = { ...looks.transitions, ...Object.fromEntries(notReset("join-look", his.transitions?.looks)) };
    const edit = editProjectSchema.parse(
        withoutUnusedLooks({
            ...his,
            clips,
            markers: [...(his.markers ?? []), ...markers].sort((a, b) => a.atUs - b.atUs),
            texts: [...notes, ...(his.texts ?? [])],
            looks: noteLooks,
            transitions: keptLooks({
                ...transitionsSchema.parse(his.transitions ?? {}),
                joins: Object.fromEntries([...inside, ...joins]),
                looks: joinLooks,
            }),
            audio: { ...audio, ...(music ? { music } : {}) },
            cards: intro || end ? { ...(intro ? { intro } : {}), ...(end ? { end } : {}) } : undefined,
            frame: one(ITEMS.frame, his.frame, frameOf(format)),
        })
    );
    const wrote = [
        ...notes.map(({ look }) => lookItem("note-look", look ?? "")),
        ...[...joins.values()].map(({ look }) => lookItem("join-look", look ?? "")),
    ];
    return {
        edit,
        planned: plannedIn({ edit, parts, stays, was: kept?.planned ?? {}, reset, looks: wrote }),
        byHand: listed(byHand, parts),
        lost: work.lost,
        touched: work.touched,
    };
}

/** The sha of everything that the plan wrote. An element that is a person's keeps the one from before his change. */
function plannedIn({
    edit,
    parts,
    stays,
    was,
    reset,
    looks,
}: {
    edit: EditProject;
    parts: readonly PlacedPart[];
    stays(item: TopItem): boolean;
    was: Readonly<Record<string, string>>;
    reset: ReadonlySet<string>;
    /** The looks that the plan named. Another one in the edit is a person's. */
    looks: readonly TopItem[];
}): Record<string, string> {
    const places = new Map(parts.map((part) => [part.entry, placeOf(part)]));
    const items = itemsOf([...places.keys()], {}).flatMap((item) => {
        const value = readItem(edit, item, places.get(item.entry ?? "") ?? null);
        const sha = stays(item) ? was[item.id] : value === null ? undefined : shaOf(value);
        return sha === undefined ? [] : [[item.id, sha] as const];
    });
    const named = [...itemsOf([], was).filter(({ look }) => look !== undefined), ...looks].flatMap((item) => {
        const value = readItem(edit, item, null);
        const before = reset.has(item.id) ? undefined : was[item.id];
        return value === null ? [] : [[item.id, before ?? shaOf(value)] as const];
    });
    return Object.fromEntries([...items, ...named]);
}

function listed(byHand: Items, parts: readonly PlacedPart[]): ByHand[] {
    const titles = new Map(parts.map(({ entry, title }) => [entry, title]));
    return [...byHand.values()]
        .filter(({ entry }) => entry === null || titles.has(entry))
        .map((item) => ({ item: item.id, entry: item.entry, say: sayItem(item, titles.get(item.entry ?? "")) }));
}
