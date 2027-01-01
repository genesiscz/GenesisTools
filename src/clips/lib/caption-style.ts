import { SafeJSON } from "@genesiscz/utils/json";
import { LOOK_GROUPS, LOOKS, type LookGroup, libraryLook } from "@genesiscz/utils/recording-editor/looks";
import { fontFamilies } from "@genesiscz/utils/recording-editor/text-fonts";
import { type TextLook, textLookSchema } from "@genesiscz/utils/recording-editor/text-look";
import type { OwnStyle } from "./own-styles";
import { defineParams, type EffectParam, type ParamValues, type ValuesOf } from "./params";

/** A caption style is a look of the editor's library. A person changes it with these controls. */

/** Each is null until a person moves it: then the style itself says what it is. */
export const STYLE_PARAMS = defineParams([
    { id: "color", label: "Letters", kind: "color", default: null },
    { id: "said-color", label: "The word he says", kind: "color", default: null },
    { id: "accent-color", label: "The strongest word", kind: "color", default: null },
    {
        id: "font",
        label: "Font",
        kind: "choice",
        // A getter: a font that the person adds must be in the list without a restart.
        get options() {
            return fontFamilies();
        },
        default: null,
    },
    {
        id: "capitals",
        label: "Capital letters",
        kind: "choice",
        options: [
            { id: "loud", title: "Loud words" },
            { id: "all", title: "Everything" },
            { id: "none", title: "Nothing" },
        ],
        default: null,
    },
    {
        id: "edge",
        label: "Edge of the letters",
        kind: "number",
        min: 0,
        max: 0.25,
        step: 0.01,
        unit: "percent",
        default: null,
    },
    { id: "edge-color", label: "Colour of the edge", kind: "color", default: null },
    {
        id: "shadow",
        label: "Shadow",
        kind: "number",
        min: 0,
        max: 1,
        step: 0.05,
        unit: "percent",
        default: null,
    },
    {
        id: "box",
        label: "Box",
        kind: "choice",
        options: [
            { id: "none", title: "None" },
            { id: "text", title: "Behind the text" },
            { id: "line", title: "Behind each line" },
            { id: "word", title: "Behind each word" },
        ],
        default: null,
    },
    {
        id: "box-shape",
        label: "Shape of the box",
        kind: "choice",
        options: [
            { id: "round", title: "Round corners" },
            { id: "square", title: "Square" },
            { id: "pill", title: "Pill" },
            { id: "marker", title: "Highlighter" },
            { id: "paper", title: "Torn paper" },
            { id: "bubble", title: "Speech bubble" },
        ],
        default: null,
    },
    { id: "box-color", label: "Colour of the box", kind: "color", default: null },
    {
        id: "come",
        label: "How it comes",
        kind: "choice",
        options: [
            { id: "none", title: "At once" },
            { id: "fade", title: "Fades in" },
            { id: "pop", title: "Pops up" },
            { id: "rise", title: "Rises" },
            { id: "drop", title: "Falls" },
            { id: "slide", title: "Slides in" },
            { id: "zoom", title: "Crashes in" },
            { id: "blur", title: "Out of the haze" },
            { id: "type", title: "Typed" },
        ],
        default: null,
    },
    {
        id: "come-by",
        label: "What comes together",
        kind: "choice",
        options: [
            { id: "text", title: "All words" },
            { id: "line", title: "Line by line" },
            { id: "word", title: "Word by word" },
            { id: "letter", title: "Letter by letter" },
        ],
        default: null,
    },
    {
        id: "show",
        label: "When a word shows",
        kind: "choice",
        options: [
            { id: "all", title: "With its card" },
            { id: "said", title: "When he says it" },
        ],
        default: null,
    },
    {
        id: "stay",
        label: "While it stands",
        kind: "choice",
        options: [
            { id: "none", title: "Still" },
            { id: "wave", title: "A wave" },
            { id: "float", title: "Floats" },
            { id: "pulse", title: "Beats" },
            { id: "flicker", title: "Flickers" },
        ],
        default: null,
    },
    { id: "turn", label: "Turn", kind: "number", min: -12, max: 12, step: 1, unit: "count", default: null },
    {
        id: "leave",
        label: "How it goes",
        kind: "choice",
        options: [
            { id: "none", title: "At once" },
            { id: "fade", title: "Fades out" },
            { id: "drop", title: "Falls" },
            { id: "slide", title: "Slides out" },
            { id: "zoom", title: "Bursts" },
            { id: "blur", title: "Into the haze" },
        ],
        default: null,
    },
]);
/** The controls of a style by itself: its two colours show first. Beside the other controls of the captions they do not. */
export const STYLE_CONTROLS: readonly EffectParam[] = STYLE_PARAMS.map((param) =>
    param.id === "color" || param.id === "said-color" ? { ...param, main: true } : param
);
type StyleValues = ValuesOf<typeof STYLE_PARAMS>;
type Read = { [K in keyof StyleValues]: (look: TextLook) => StyleValues[K] };
type Write = { [K in keyof StyleValues]: (look: TextLook, value: NonNullable<StyleValues[K]>) => unknown };

const DARK = "#101014";
const box = (look: TextLook) => look.box ?? { around: "line" as const, color: DARK, opacity: 0.8 };

const READ: Read = {
    color: (look) => look.fill.color,
    "said-color": (look) => look.said?.fill?.color ?? look.said?.box?.color ?? null,
    "accent-color": (look) => look.accent?.fill?.color ?? null,
    font: (look) => look.type.font,
    capitals: (look) => (look.type.case === "upper" ? "all" : look.type.loud === false ? "none" : "loud"),
    edge: (look) => look.outline[0]?.width ?? 0,
    "edge-color": (look) => look.outline[0]?.color ?? null,
    shadow: (look) => look.shadow?.opacity ?? 0,
    box: (look) => look.box?.around ?? "none",
    "box-shape": (look) => look.box?.shape ?? null,
    "box-color": (look) => look.box?.color ?? null,
    come: (look) => look.come.how,
    "come-by": (look) => look.come.by,
    show: (look) => look.show,
    stay: (look) => look.stay?.how ?? "none",
    turn: (look) => look.card.turn,
    leave: (look) => look.leave.how,
};

/** What a change writes over the look; textLookSchema fills in the rest. */
const WRITE: Write = {
    color: (look, color) => ({ ...look, fill: { color } }),
    // The word is lit by a box in some styles and by its letters in others. The colour goes where the style lights it.
    "said-color": (look, color) => ({
        ...look,
        said:
            look.said?.box && !look.said.fill
                ? { ...look.said, box: { ...look.said.box, color, to: undefined } }
                : { ...look.said, fill: { color } },
    }),
    "accent-color": (look, color) => ({ ...look, accent: { ...look.accent, fill: { color } } }),
    font: (look, font) => ({ ...look, type: { ...look.type, font } }),
    capitals: (look, kind) => ({
        ...look,
        type: { ...look.type, case: kind === "all" ? "upper" : "typed", loud: kind === "none" ? false : undefined },
    }),
    edge: (look, width) => ({
        ...look,
        outline: width === 0 ? [] : [{ color: look.outline[0]?.color ?? DARK, width }, ...look.outline.slice(1)],
    }),
    "edge-color": (look, color) => ({
        ...look,
        outline: [{ width: look.outline[0]?.width ?? 0.08, color }, ...look.outline.slice(1)],
    }),
    shadow: (look, opacity) => ({ ...look, shadow: opacity === 0 ? undefined : { ...look.shadow, opacity } }),
    box: (look, around) => ({ ...look, box: around === "none" ? undefined : { ...box(look), around } }),
    "box-shape": (look, shape) => ({ ...look, box: { ...box(look), shape } }),
    "box-color": (look, color) => ({ ...look, box: { ...box(look), color, to: undefined, opacity: 1 } }),
    come: (look, how) => ({
        ...look,
        come: { ...look.come, how, ms: Math.max(look.come.ms, how === "none" ? 0 : 140) },
    }),
    "come-by": (look, by) => ({ ...look, come: { ...look.come, by } }),
    show: (look, show) => ({ ...look, show }),
    stay: (look, how) => ({
        ...look,
        stay: how === "none" ? undefined : { how, ...(how === "pulse" ? { size: 0.05 } : {}) },
    }),
    turn: (look, turn) => ({ ...look, card: { ...look.card, turn } }),
    leave: (look, how) => ({ ...look, leave: { ...look.leave, how } }),
};

const IDS = STYLE_PARAMS.map((param) => param.id);
type StyleId = (typeof IDS)[number];

/** What each control is in this look. */
export const readStyle = (look: TextLook): StyleValues =>
    // Every control has its reader, which the type of fromEntries cannot say.
    Object.fromEntries(IDS.map((id) => [id, READ[id](look)])) as StyleValues;

function written<K extends StyleId>(look: TextLook, id: K, value: StyleValues[K]): TextLook {
    // A key that is undefined counts as given for a strict schema, so it goes.
    const next = value === null ? look : WRITE[id](look, value as NonNullable<StyleValues[K]>);
    return textLookSchema.parse(SafeJSON.parse(SafeJSON.stringify(next, { strict: true }), { strict: true }));
}

/** A part that is switched off has no shape and no colour: writing one would bring it back. */
function isOfOffPart(id: StyleId, values: Partial<StyleValues>): boolean {
    return (
        (values.box === "none" && (id === "box-shape" || id === "box-color")) ||
        (values.edge === 0 && id === "edge-color")
    );
}

/** The look after a person's changes. */
export function writeStyle(look: TextLook, values: Partial<StyleValues>): TextLook {
    return IDS.reduce(
        (rest, id) => (values[id] === undefined || isOfOffPart(id, values) ? rest : written(rest, id, values[id])),
        look
    );
}

export interface CaptionStyle {
    id: string;
    title: string;
    group: LookGroup | "own";
    about: string;
    own: boolean;
    look: TextLook;
}

export const STYLE_GROUPS: ReadonlyArray<{ id: LookGroup | "own"; title: string }> = [
    ...LOOK_GROUPS.map((id) => ({ id, title: `${id[0].toUpperCase()}${id.slice(1)}` })),
    { id: "own", title: "My styles" },
];

const LIBRARY: readonly CaptionStyle[] = LOOKS.flatMap(({ id, title, group, about }) => {
    const look = libraryLook(id);
    return look ? [{ id, title, group, about, own: false, look }] : [];
});

/** The library, and after it what a person saved himself. */
export const captionStyles = (own: readonly OwnStyle[] = []): CaptionStyle[] => [
    ...LIBRARY,
    ...own.map((style) => ({ ...style, group: "own" as const, about: "Your own style.", own: true })),
];

const changed = (values: Partial<StyleValues>) => IDS.some((id) => (values[id] ?? null) !== null);

/**
 * The look to write into an edit, under a name of its own as soon as a person changed something, so that a text with
 * the style as it is and one with a change of it can stand in the same edit.
 */
export function styledLook(style: CaptionStyle, values: Partial<StyleValues>): { id: string; look: TextLook } {
    if (!changed(values)) {
        return { id: style.id, look: style.look };
    }

    return namedLook(style.id, writeStyle(style.look, values));
}

/** A look under a name that says what it was made of and that is another one for another look. */
export function namedLook(from: string, look: TextLook): { id: string; look: TextLook } {
    const mark = Bun.hash(SafeJSON.stringify(look, { strict: true }))
        .toString(36)
        .slice(0, 5);
    return { id: `${from.replace(/-x[a-z0-9]{5}$/, "").slice(0, 40)}-x${mark}`, look };
}

/** The values of the effect that belong to the style. */
export const styleChanges = (values: ParamValues): ParamValues =>
    Object.fromEntries(Object.entries(values).filter(([id]) => IDS.some((own) => own === id)));
