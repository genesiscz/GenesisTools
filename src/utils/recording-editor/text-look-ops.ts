import { SafeJSON } from "@genesiscz/utils/json";
import { isObject, ownValue } from "@genesiscz/utils/object";
import { z } from "zod";
import { hexColor } from "./hex-color";
import { keyLookFields, keysWithout, laterKeys, turnSchema } from "./keys";
import { ALL_LOOKS, libraryLook } from "./looks";
import type { EditProject, EditTextNote } from "./project";
import {
    lookIdSchema,
    TEXT_TRACK_MAX,
    TEXT_VOICES,
    type TextLook,
    textAccentSchema,
    textLookFields,
    textLookSchema,
    textSizeSchema,
} from "./text-look";

const sec = z.number().nonnegative();
const share = z.number().min(0).max(1);
const us = (seconds: number) => Math.round(seconds * 1_000_000);

/** What the ops `text` and `setText` take beside the older fields. Times are source seconds. */
export const lookOpFields = {
    /** A look of the library, or one that the edit defines with the op `look`. It replaces `style`. */
    look: lookIdSchema.optional(),
    color: hexColor.optional(),
    accent: textAccentSchema.optional(),
    /** When each word is said, one entry for each word of the text. */
    words: z
        .array(z.object({ from: sec, to: sec }).strict())
        .max(120)
        .optional(),
    voice: z.enum(TEXT_VOICES).optional(),
    speaker: z.number().int().min(0).max(5).optional(),
    /** How strongly it is seen; 1 is fully. */
    opacity: share.optional(),
    /** Degrees, clockwise; 0 is straight. */
    turn: turnSchema.optional(),
    /** Its centre over time, and its size, opacity and turn where a key says them. */
    track: z
        .array(z.object({ at: sec, x: share, y: share, size: textSizeSchema.optional(), ...keyLookFields }).strict())
        .min(1)
        .max(TEXT_TRACK_MAX)
        .optional(),
};

const none = z.literal("none");
/** In `setText` "none" takes a field away. */
export const setLookOpFields = {
    look: z.union([none, lookIdSchema]).optional(),
    color: z.union([none, hexColor]).optional(),
    accent: z.union([none, textAccentSchema]).optional(),
    words: z.union([none, lookOpFields.words.unwrap()]).optional(),
    voice: z.enum([...TEXT_VOICES, "none"]).optional(),
    speaker: z.union([none, lookOpFields.speaker.unwrap()]).optional(),
    opacity: lookOpFields.opacity,
    turn: lookOpFields.turn,
    track: z.union([none, lookOpFields.track.unwrap()]).optional(),
};
type LookChange = z.infer<z.ZodObject<typeof setLookOpFields>>;
type LookKey = keyof typeof textLookFields;
const LOOK_KEYS = Object.keys(textLookFields) as LookKey[];

/** The project with this look in it. A look of the library is copied, so an edit never changes with the library. */
export function withLook(project: EditProject, id: string): EditProject {
    if (ownValue(project.looks, id)) {
        return project;
    }

    const look = libraryLook(id);

    if (!look) {
        const known = [...Object.keys(project.looks ?? {}), ...ALL_LOOKS.map((row) => row.id)];
        throw new Error(`no look ${id}; looks: ${[...new Set(known)].join(", ")}`);
    }

    return { ...project, looks: { ...project.looks, [id]: look } };
}

/** The op `look`: the edit's own version of a look, for every text and caption that names it. */
export function defineLook(project: EditProject, id: string, look: z.input<typeof textLookSchema>): EditProject {
    return { ...project, looks: { ...project.looks, [id]: textLookSchema.parse(look) } };
}

const wordCount = (text: string) => text.split(/\s+/u).filter(Boolean).length;

/** Where a new value of the whole text takes the place of the ones in its keys. */
const KEYED_LOOK = ["size", "opacity", "turn"] as const;

/** A text after its look fields changed. The caller has set the other fields already. */
export function relook(
    project: EditProject,
    {
        before,
        note,
        change,
    }: { before?: EditTextNote; note: EditTextNote; change: LookChange & { style?: string; size?: number } }
): { project: EditProject; note: EditTextNote } {
    const { words, track, ...plain } = change;
    const asked: Record<LookKey, unknown> = {
        look: plain.look,
        color: plain.color === "none" ? "none" : plain.color?.toUpperCase(),
        accent: plain.accent,
        voice: plain.voice,
        speaker: plain.speaker,
        opacity: plain.opacity === 1 ? "none" : plain.opacity,
        turn: plain.turn === 0 ? "none" : plain.turn,
        words: Array.isArray(words) ? words.map(({ from, to }) => ({ fromUs: us(from), toUs: us(to) })) : words,
        track: Array.isArray(track)
            ? track.map(({ at, ...place }) => ({ ...place, atUs: us(at) })).sort((a, b) => a.atUs - b.atUs)
            : track,
    };
    const next: EditTextNote = { ...note };

    for (const key of LOOK_KEYS) {
        const value = asked[key];

        if (value === "none") {
            delete next[key];
        } else if (value !== undefined) {
            Object.assign(next, { [key]: value });
        }
    }

    const said = KEYED_LOOK.filter((key) => change[key] !== undefined);

    if (track === undefined && next.track && said.length > 0) {
        next.track = keysWithout(next.track, said);
    }

    // A style that is asked for by its old name is the look that the text shall have.
    if (change.style !== undefined && change.look === undefined) {
        delete next.look;
    }

    // Other words have other times, and no word of them was chosen.
    if (before && before.text !== next.text && wordCount(before.text) !== wordCount(next.text)) {
        if (words === undefined) {
            delete next.words;
        }

        if (change.accent === undefined) {
            delete next.accent;
        }
    }

    const needsLook = next.color ?? next.accent ?? next.words ?? next.voice ?? next.speaker;

    if (!next.look && needsLook !== undefined) {
        next.look = next.style;
    }

    return { project: next.look ? withLook(project, next.look) : project, note: next };
}

/** The times inside a text move with it: when it is said, and where it stands. */
export function movedText<T extends Pick<EditTextNote, "words" | "track">>(note: T, byUs: number): T {
    if (byUs === 0) {
        return note;
    }

    const at = (time: number) => Math.max(0, time + byUs);
    return {
        ...note,
        ...(note.words
            ? { words: note.words.map(({ fromUs, toUs }) => ({ fromUs: at(fromUs), toUs: at(toUs) })) }
            : {}),
        ...(note.track ? { track: laterKeys(note.track, byUs) } : {}),
    };
}

/** The looks that nothing uses any more. A rebuilt edit keeps only what it names. */
export function withoutUnusedLooks(project: EditProject): EditProject {
    return keptLooksOf(project, () => false);
}

/** A look that says nothing the library does not say: the next use makes it again. */
function isLibraryCopy(id: string, { from: _from, ...look }: TextLook): boolean {
    const library = libraryLook(id);
    return library !== undefined && SafeJSON.stringify(textLookSchema.parse(look)) === SafeJSON.stringify(library);
}

/**
 * What a save drops: copies of library looks that nothing uses. A look that somebody made or changed stays, because a
 * later call may name it.
 */
export function withoutSpareCopies(project: EditProject): EditProject {
    return keptLooksOf(project, (id, look) => !isLibraryCopy(id, look));
}

function keptLooksOf(project: EditProject, stays: (id: string, look: TextLook) => boolean): EditProject {
    if (!project.looks) {
        return project;
    }

    const used = new Set([project.captionsLook, ...(project.texts ?? []).map((note) => note.look)]);
    const { looks, ...rest } = project;
    const kept = Object.entries(looks).filter(([id, look]) => used.has(id) || stays(id, look));
    return kept.length > 0 ? { ...rest, looks: Object.fromEntries(kept) } : rest;
}

const KARAOKE = "karaoke";

/** The op `captionsStyle`: the look of the captions. `kind` and `color` are its older words. */
export function applyCaptionsStyle(
    project: EditProject,
    { kind, color, look, enabled }: { kind?: "line" | "karaoke"; color?: string; look?: string; enabled?: boolean }
): EditProject {
    if (enabled === false || look === "none" || (kind === "line" && !look)) {
        const { captionsLook: _look, ...rest } = project;
        return rest;
    }

    const id = look ?? (kind === "karaoke" ? KARAOKE : (project.captionsLook ?? KARAOKE));
    const known = withLook(project, id);
    const row = ownValue(known.looks, id);
    const looks =
        color && row
            ? { ...known.looks, [id]: { ...row, said: { ...SAID, ...row.said, fill: { angle: 90, color } } } }
            : known.looks;
    return { ...known, looks, captionsLook: id };
}

const SAID: NonNullable<TextLook["said"]> = { along: false, keep: true, size: 1, lift: 0, glide: false, before: 1 };

/** Up to 2026-12-28 an edit said `captionsStyle: {kind, color}`. It is the look "karaoke" in that colour, or no look. */
export function migrateCaptionsStyle(raw: unknown): unknown {
    const old = z
        .looseObject({ captionsStyle: z.object({ kind: z.string().optional(), color: hexColor.optional() }) })
        .safeParse(raw);

    if (!old.success) {
        return raw;
    }

    const { captionsStyle, ...rest } = old.data;
    const look = libraryLook(KARAOKE);

    if (rest.captionsLook !== undefined || captionsStyle.kind === "line" || !look) {
        return rest;
    }

    const looks = isObject(rest.looks) ? rest.looks : {};

    // A "karaoke" that the file already has is somebody's own, with its own colour.
    if (Object.hasOwn(looks, KARAOKE)) {
        return { ...rest, captionsLook: KARAOKE };
    }

    const own = captionsStyle.color ? { angle: 90, color: captionsStyle.color } : look.said?.fill;
    return {
        ...rest,
        captionsLook: KARAOKE,
        looks: { ...looks, [KARAOKE]: { ...look, said: { ...SAID, ...look.said, fill: own } } },
    };
}
