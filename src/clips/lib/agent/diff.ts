import { layerOrderOf } from "@genesiscz/utils/recording-editor/layers";
import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import { keptText, lengthOf } from "./clock";

export interface ClipSpan {
    fromSec: number;
    toSec: number;
}

/** One thing of the edit in the words of a person, with the seconds of the clip where it shows. */
interface Item extends ClipSpan {
    id: string;
    name: string;
    /** What a change of it is told by; without the id and the order in the editor. */
    body: string;
    /** How far around it the picture can differ too, because of a fade or of a glide to its neighbour. */
    reachSec: number;
}

export interface EditDifference {
    /** One sentence for each thing that is new, gone or different; empty when nothing is. */
    changes: string[];
    /** The seconds of the clip where the two differ. Null: everywhere, or nowhere when `changes` is empty. */
    where: ClipSpan | null;
    /** Each stretch of the clip whose picture or sound can differ, when nothing else than single things changed. */
    spans: ClipSpan[];
    /** A setting for the whole clip changed, so every second can differ. */
    everywhere: boolean;
}

const FADE_SEC = 0.6;
/** Two zooms that stand near each other are linked, and the picture glides from one to the other. */
const GLIDE_SEC = 3;

const sec = (us: number) => Math.round(us / 10_000) / 100;
const short = (text: string) => (text.length > 40 ? `${text.slice(0, 39)}…` : text).replace(/\s+/gu, " ");
/** Values without the parts that only the editor's own bookkeeping changes. */
const bodyOf = (value: object) => {
    const { id: _id, lane: _lane, ...rest } = { id: undefined, lane: undefined, ...value };
    return Bun.inspect(rest, { depth: 8, sorted: true });
};

function itemsOf(edit: EditProject): Item[] {
    const end = edit.source.durationUs;
    const item = (value: { id: string }, name: string, startUs = 0, endUs = end, reachSec = FADE_SEC): Item => ({
        id: value.id,
        name,
        fromSec: sec(startUs),
        toSec: sec(endUs),
        body: bodyOf(value),
        reachSec,
    });
    return [
        ...(edit.texts ?? []).map((text) => item(text, `text "${short(text.text)}"`, text.startUs, text.endUs)),
        ...edit.zooms.map((zoom) => item(zoom, `zoom ${zoom.scale}x`, zoom.startUs, zoom.endUs, GLIDE_SEC)),
        ...(edit.shapes ?? []).map((shape) => item(shape, shape.kind, shape.startUs, shape.endUs)),
        ...(edit.redactions ?? []).map((part) =>
            item(part, part.label ? `${part.style} (${short(part.label)})` : part.style, part.startUs, part.endUs)
        ),
        ...(edit.layers?.media ?? []).map((layer) =>
            item(layer, `layer ${layer.name ?? layer.kind}`, layer.startUs, layer.endUs)
        ),
        ...(edit.audio.voiceovers ?? []).map((sound) =>
            item(sound, `sound ${sound.label ?? "effect"}`, sound.atUs, sound.atUs + sound.durationUs)
        ),
    ];
}

/** Settings that hold for the whole clip, by the name a person knows. */
const NAMED: Array<[string, (edit: EditProject) => unknown]> = [
    ["the picture's frame", (edit) => edit.frame],
    ["the captions", (edit) => [edit.captions, edit.captionsLook]],
    ["the looks of the texts and captions", (edit) => edit.looks],
    ["the sound", ({ audio: { voiceovers: _sounds, ...audio } }) => audio],
    ["the progress bar", (edit) => edit.progress],
    ["the cards", (edit) => edit.cards],
    ["the transitions", (edit) => edit.transitions],
];

/** Everything that is neither a single thing, nor the cut, nor named, nor the editor's own bookkeeping. */
function otherSettings(edit: EditProject): object {
    const {
        clips: _clips,
        texts: _texts,
        zooms: _zooms,
        shapes: _shapes,
        redactions: _redactions,
        layers: _layers,
        transcript: _transcript,
        audio: _audio,
        frame: _frame,
        captions: _captions,
        captionsLook: _captionsLook,
        looks: _looks,
        progress: _progress,
        cards: _cards,
        transitions: _transitions,
        markers: _markers,
        lanes: _lanes,
        notes: _notes,
        export: _export,
        matte: _matte,
        revision: _revision,
        updatedBy: _updatedBy,
        ...rest
    } = edit;
    return rest;
}

/** Whether the layers that both have lie over each other in the same order. */
function sameOrder(before: EditProject, after: EditProject): boolean {
    const order = (edit: EditProject, other: EditProject) => {
        const known = new Set(layerOrderOf(other).map((layer) => layer.id));
        return layerOrderOf(edit)
            .map((layer) => layer.id)
            .filter((id) => known.has(id));
    };
    return Bun.deepEquals(order(before, after), order(after, before));
}

interface Told {
    sign: "new" | "changed" | "gone";
    item: Item;
    /** How it was, when it is another version of the same thing. */
    was?: Item;
}

/** "zoom" of "zoom 1.35x", "text" of a text. */
const kindOf = ({ name }: Item) => name.split(" ")[0];

/** An effect that is laid out anew writes its things again: one that went and one that came with one name are a change. */
function paired(told: readonly Told[]): Told[] {
    const gone = told.filter(({ sign }) => sign === "gone").map(({ item }) => item);
    const rest = told.flatMap((entry): Told[] => {
        const { item } = entry;
        const same = gone.findIndex((other) => other.name === item.name);
        // A zoom that got stronger has another name and stands where it stood.
        const there = gone.findIndex(
            (other) => kindOf(other) === kindOf(item) && other.fromSec === item.fromSec && other.toSec === item.toSec
        );
        const index = entry.sign === "new" ? (same === -1 ? there : same) : -1;

        if (entry.sign === "gone" || index === -1) {
            return entry.sign === "gone" ? [] : [entry];
        }

        const [was] = gone.splice(index, 1);
        return was.body === item.body ? [] : [{ sign: "changed", item, was }];
    });
    return [...rest, ...gone.map((item): Told => ({ sign: "gone", item }))];
}

const MANY_TEXTS = 4;

/** The lines for a person. Captions are many small texts, so more than a few of them are one line. */
function linesOf(told: readonly Told[]): string[] {
    return (["new", "changed", "gone"] as const).flatMap((sign) => {
        const own = told.filter((entry) => entry.sign === sign);
        const texts = own.filter(({ item }) => item.name.startsWith("text "));
        const isMany = texts.length > MANY_TEXTS;
        const lines = own
            .filter((entry) => !isMany || !texts.includes(entry))
            .map(({ item, was }) => {
                const old = [
                    ...(was && was.name !== item.name ? [was.name] : []),
                    ...(was && (was.fromSec !== item.fromSec || was.toSec !== item.toSec)
                        ? [`${was.fromSec} to ${was.toSec} s`]
                        : []),
                ].join(", ");
                return `${sign}: ${item.name}, ${item.fromSec} to ${item.toSec} s${old ? ` (was ${old})` : ""}`;
            });
        const from = Math.min(...texts.map(({ item }) => item.fromSec));
        const to = Math.max(...texts.map(({ item }) => item.toSec));
        return isMany ? [`${sign}: ${texts.length} texts, ${from} to ${to} s`, ...lines] : lines;
    });
}

/** What differs between two states of an edit, for a person and for the choice of what to look at. */
export function differenceOf(before: EditProject, after: EditProject): EditDifference {
    const old = new Map(itemsOf(before).map((item) => [item.id, item]));
    const told: Told[] = [];
    const seen: Item[] = [];
    const tell = (entry: Told) => {
        told.push(entry);
        seen.push(entry.item, ...(entry.was ? [entry.was] : []));
    };

    for (const item of itemsOf(after)) {
        const was = old.get(item.id);

        if (!was) {
            tell({ sign: "new", item });
        } else if (was.body !== item.body) {
            tell({ sign: "changed", item, was });
        }

        old.delete(item.id);
    }

    for (const item of old.values()) {
        tell({ sign: "gone", item });
    }

    const changes = linesOf(paired(told));

    const isCut = keptText(before) !== keptText(after);

    if (isCut) {
        const seconds = (edit: EditProject) => Math.round(lengthOf(edit) * 10) / 10;
        const longer = seconds(after) === seconds(before) ? "" : ` (was ${seconds(before)} s)`;
        changes.push(`the cut: plays ${keptText(after)} (was ${keptText(before)}), ${seconds(after)} s long${longer}`);
    }

    const fixes = (edit: EditProject) => new Map(Object.entries(edit.transcript?.fixes ?? {}));
    const [said, says] = [fixes(before), fixes(after)];

    for (const at of new Set([...said.keys(), ...says.keys()])) {
        if (said.get(at) !== says.get(at)) {
            const fromSec = Number(at) / 1000;
            const text = says.get(at);
            changes.push(
                `the words at ${fromSec} s: ${text === undefined ? "as they were heard" : `"${short(text)}"`}`
            );
            seen.push({ id: at, name: "words", fromSec, toSec: fromSec + 8, body: "", reachSec: FADE_SEC });
        }
    }

    const settings = NAMED.filter(([, read]) => !Bun.deepEquals(read(before), read(after))).map(([name]) => name);
    changes.push(...settings.map((name) => `changed: ${name}`));
    const others = !Bun.deepEquals(otherSettings(before), otherSettings(after));

    if (others) {
        changes.push("changed: other settings of the editor");
    }

    const everywhere = settings.length > 0 || others || !sameOrder(before, after);

    if (everywhere && changes.length === 0) {
        changes.push("changed: which layer lies over which");
    }

    return {
        changes,
        where:
            everywhere || isCut || seen.length === 0
                ? null
                : {
                      fromSec: Math.min(...seen.map((item) => item.fromSec)),
                      toSec: Math.max(...seen.map((item) => item.toSec)),
                  },
        spans: seen.map(({ fromSec, toSec, reachSec }) => ({ fromSec: fromSec - reachSec, toSec: toSec + reachSec })),
        everywhere,
    };
}
