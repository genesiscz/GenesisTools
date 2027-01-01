import { mapStrings } from "@genesiscz/utils/object";
import { type EditProject, editProjectSchema } from "@genesiscz/utils/recording-editor/project";

/**
 * The editor gives each new thing a random id. The same clip worked out twice has to be the same edit, or every build would
 * render it again, so what is new is counted instead.
 */

const listsOf = ({ layers, texts, zooms, redactions, shapes, audio }: EditProject) => ({
    ...{ layer: layers?.media, text: texts, zoom: zooms, redaction: redactions, shape: shapes },
    voiceover: audio.voiceovers,
    mute: audio.lanes?.flatMap((lane) => lane.mutedRanges ?? []),
});

export interface Steady {
    edit: EditProject;
    /** The same names in what belongs to the edit. The caller reads it with its schema. */
    named(value: unknown): unknown;
}

/** `from` says who made the new things, so that two layers of them never have one name. */
export function withSteadyIds(before: EditProject, after: EditProject, from: string): Steady {
    const known = new Set(Object.values(listsOf(before)).flatMap((list) => list?.map(({ id }) => id) ?? []));
    const names = new Map(
        Object.entries(listsOf(after)).flatMap(([kind, list]) =>
            (list ?? [])
                .filter(({ id }) => !known.has(id))
                .map(({ id }, index): [string, string] => [id, `${from}-${kind}-${index}`])
        )
    );
    // A muted part is named with its lane: "movie-0/part".
    const nameOf = (text: string): string => {
        const [lane, part] = text.split("/");
        const own = names.get(text);
        const inside = part === undefined ? undefined : names.get(part);
        return own ?? (inside && text === `${lane}/${part}` ? `${lane}/${inside}` : text);
    };
    const named = (value: unknown) => mapStrings(value, nameOf);
    return { edit: editProjectSchema.parse(named(after)), named };
}
