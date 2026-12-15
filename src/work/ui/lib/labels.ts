/**
 * Labels (point 11): the type, the severity and the project of an item as a chip with a colour, an icon and a fill.
 * Each value has a generated look that is the same on every screen and after every reload; a person can give a value
 * its own look in the settings, kept on the server under "web.labels". Colours are theme tokens or the tag palette,
 * so every theme draws them in its own hues. This file is plain data and pure functions; the store and the chip are in
 * `components/LabelChip.tsx`.
 */
import { severityFace, type Tone, typeFace } from "@app/work/ui/lib/vocab";
import { isObject } from "@genesiscz/utils/object";
import {
    ArrowRightLeft,
    BookOpen,
    Box,
    Brush,
    Bug,
    ChevronDown,
    ChevronsUp,
    ChevronUp,
    Circle,
    ClipboardList,
    Code,
    Database,
    Equal,
    Flag,
    Flame,
    FlaskConical,
    Folder,
    Gauge,
    Globe,
    Hash,
    Heart,
    Layers,
    Lightbulb,
    ListChecks,
    Puzzle,
    Rocket,
    Server,
    Shield,
    Siren,
    Sparkles,
    Star,
    StickyNote,
    Tag,
    Target,
    TriangleAlert,
    Wrench,
    Zap,
} from "lucide-react";
import type { ComponentType, CSSProperties } from "react";

export const LABEL_KINDS = ["type", "severity", "project"] as const;
export type LabelKind = (typeof LABEL_KINDS)[number];

/** The server key of the saved looks. */
export const WEB_LABELS_KEY = "web.labels";

/** The colours a label may take: the tones the views already use, then the theme's chart slots of the tag palette. */
export const LABEL_COLORS = [
    { id: "neutral", label: "Text", css: "var(--foreground)" },
    { id: "muted", label: "Muted", css: "var(--muted-foreground)" },
    { id: "info", label: "Info", css: "var(--work-tone-info)" },
    { id: "progress", label: "Progress", css: "var(--work-tone-progress)" },
    { id: "success", label: "Success", css: "var(--work-tone-success)" },
    { id: "warn", label: "Warning", css: "var(--work-tone-warn)" },
    { id: "danger", label: "Danger", css: "var(--work-tone-danger)" },
    { id: "chart-1", label: "Colour 1", css: "var(--chart-1)" },
    { id: "chart-2", label: "Colour 2", css: "var(--chart-2)" },
    { id: "chart-3", label: "Colour 3", css: "var(--chart-3)" },
    { id: "chart-4", label: "Colour 4", css: "var(--chart-4)" },
    { id: "chart-5", label: "Colour 5", css: "var(--chart-5)" },
] as const satisfies readonly { id: string; label: string; css: string }[];
export type LabelColor = (typeof LABEL_COLORS)[number]["id"];

/**
 * A project's generated colour: the chart colours that are no alarm in any theme. The first chart slot is the amber the
 * warning tone mixes from, and the fifth is red in the default theme, so neither is generated (principle 25).
 */
const PROJECT_COLORS: readonly LabelColor[] = ["chart-2", "chart-3", "chart-4"];

/**
 * A generated look never takes the hue of late or failed: a type or severity whose vocabulary tone is the danger or the
 * warning gets a calm colour of its own (critical purple, high the primary), so "Bug" never reads like "3 d late". A
 * person may still pick Danger or Warning for a label; that is a choice, not a generated look.
 */
const CALM_COLOR: Partial<Record<Tone, LabelColor>> = { danger: "chart-4", warn: "progress" };

/** The icons a label may take: every glyph of today's types and severities, and a few more from the same set. */
const ICONS = {
    layers: Layers,
    "arrow-right-left": ArrowRightLeft,
    puzzle: Puzzle,
    bug: Bug,
    siren: Siren,
    "clipboard-list": ClipboardList,
    "flask-conical": FlaskConical,
    brush: Brush,
    "list-checks": ListChecks,
    lightbulb: Lightbulb,
    "triangle-alert": TriangleAlert,
    gauge: Gauge,
    "sticky-note": StickyNote,
    "chevrons-up": ChevronsUp,
    "chevron-up": ChevronUp,
    equal: Equal,
    "chevron-down": ChevronDown,
    circle: Circle,
    flag: Flag,
    star: Star,
    flame: Flame,
    zap: Zap,
    rocket: Rocket,
    shield: Shield,
    target: Target,
    sparkles: Sparkles,
    heart: Heart,
    folder: Folder,
    box: Box,
    "book-open": BookOpen,
    code: Code,
    wrench: Wrench,
    globe: Globe,
    server: Server,
    database: Database,
    hash: Hash,
    tag: Tag,
} as const satisfies Record<string, ComponentType<{ className?: string; style?: CSSProperties }>>;

export type LabelGlyphId = keyof typeof ICONS;
/** "letters": the first letters of the value; "dot": a small dot; "none": the words alone. */
export type LabelIcon = LabelGlyphId | "letters" | "dot" | "none";

export const LABEL_GLYPHS: readonly { id: LabelGlyphId; icon: (typeof ICONS)[LabelGlyphId] }[] = Object.entries(
    ICONS
).flatMap(([id, icon]) => (isGlyphId(id) ? [{ id, icon }] : []));

export const LABEL_ICON_MARKS: readonly { id: Exclude<LabelIcon, LabelGlyphId>; label: string }[] = [
    { id: "letters", label: "Letters" },
    { id: "dot", label: "Dot" },
    { id: "none", label: "No icon" },
];

export const LABEL_FILLS = ["plain", "outline", "soft", "solid"] as const;
export type LabelFill = (typeof LABEL_FILLS)[number];

export const LABEL_FILL_LABEL: Record<LabelFill, string> = {
    plain: "None",
    outline: "Outline",
    soft: "Tint",
    solid: "Solid",
};

export interface LabelStyle {
    color: LabelColor;
    icon: LabelIcon;
    fill: LabelFill;
}

/** What a person changed; a field left out keeps the generated one. */
export type LabelOverride = Partial<LabelStyle>;

/** The saved shape under "web.labels", nested by the axis it varies on: the kind, then the value. */
export interface LabelsDoc {
    v: 1;
    kinds: Record<LabelKind, Record<string, LabelOverride>>;
}

interface KindSpec {
    /** The heading of the kind's list in the settings. */
    title: string;
    /** The words of a value ("bug" reads "Bug"). */
    words: (value: string) => string;
    /** The generated colour and icon; the fill comes from the setting. */
    generated: (value: string) => Pick<LabelStyle, "color" | "icon">;
}

const GLYPH_OF = new Map<unknown, LabelGlyphId>(LABEL_GLYPHS.map((glyph) => [glyph.icon, glyph.id]));

function fromFace(face: { tone: Tone; icon: unknown }): Pick<LabelStyle, "color" | "icon"> {
    return { color: CALM_COLOR[face.tone] ?? face.tone, icon: GLYPH_OF.get(face.icon) ?? "dot" };
}

const KINDS: Record<LabelKind, KindSpec> = {
    type: {
        title: "Types",
        words: (value) => typeFace(value).label,
        generated: (value) => fromFace(typeFace(value)),
    },
    severity: {
        title: "Severities",
        words: (value) => severityFace(value)?.label ?? value,
        generated: (value) => fromFace(severityFace(value) ?? { tone: "muted", icon: Circle }),
    },
    project: {
        title: "Projects",
        words: (value) => value,
        generated: (value) => ({ color: PROJECT_COLORS[nameHash(value) % PROJECT_COLORS.length], icon: "letters" }),
    },
};

function isGlyphId(value: string): value is LabelGlyphId {
    return Object.hasOwn(ICONS, value);
}

export function isLabelColor(value: unknown): value is LabelColor {
    return LABEL_COLORS.some((color) => color.id === value);
}

export function isLabelIcon(value: unknown): value is LabelIcon {
    return typeof value === "string" && (isGlyphId(value) || LABEL_ICON_MARKS.some((mark) => mark.id === value));
}

export function isLabelFill(value: unknown): value is LabelFill {
    return LABEL_FILLS.some((fill) => fill === value);
}

/** FNV-1a over the name without case or outer spaces: the same name gets the same colour in every browser. */
export function nameHash(name: string): number {
    let hash = 2166136261;

    for (const char of name.trim().toLowerCase()) {
        hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 16777619);
    }

    return hash >>> 0;
}

/** The first letters of a value: one per word for two words or more ("atlas-web" reads "AW"), else its first letter. */
export function labelLetters(value: string): string {
    const words = value
        .trim()
        .split(/[^\p{L}\p{N}]+|(?<=\p{Ll})(?=\p{Lu})/u)
        .filter((word) => word.length > 0);

    if (words.length === 0) {
        return "?";
    }

    const letters = words.length >= 2 ? [words[0][0], words[1][0]] : [words[0][0]];
    return letters.join("").toUpperCase();
}

export function labelKindTitle(kind: LabelKind): string {
    return KINDS[kind].title;
}

export function labelWords(kind: LabelKind, value: string): string {
    return KINDS[kind].words(value);
}

/** The look a value has with nothing saved: the same for the same value on every screen. */
export function generatedLabelStyle(kind: LabelKind, value: string, fill: LabelFill): LabelStyle {
    return { ...KINDS[kind].generated(value), fill };
}

/** The look a value shows: its saved fields over its generated look. */
export function resolveLabelStyle(doc: LabelsDoc, kind: LabelKind, value: string, fill: LabelFill): LabelStyle {
    return { ...generatedLabelStyle(kind, value, fill), ...savedLabel(doc, kind, value) };
}

export function savedLabel(doc: LabelsDoc, kind: LabelKind, value: string): LabelOverride | undefined {
    const values = doc.kinds[kind];
    return Object.hasOwn(values, value) ? values[value] : undefined;
}

export function emptyLabelsDoc(): LabelsDoc {
    return { v: 1, kinds: { type: {}, severity: {}, project: {} } };
}

function parseOverride(raw: unknown): LabelOverride | undefined {
    if (!isObject(raw)) {
        return undefined;
    }

    const out: LabelOverride = {};

    if (isLabelColor(raw.color)) {
        out.color = raw.color;
    }

    if (isLabelIcon(raw.icon)) {
        out.icon = raw.icon;
    }

    if (isLabelFill(raw.fill)) {
        out.fill = raw.fill;
    }

    return Object.keys(out).length === 0 ? undefined : out;
}

/**
 * Reads any stored shape: `{ v: 1, kinds }`, or a bare kinds map (what the server's reader also takes as v0). A field
 * this build does not know is left out, so that value falls back to its generated look.
 */
export function parseLabelsDoc(raw: unknown): LabelsDoc {
    const doc = emptyLabelsDoc();
    const kinds = isObject(raw) && typeof raw.v === "number" ? raw.kinds : raw;

    if (!isObject(kinds)) {
        return doc;
    }

    for (const kind of LABEL_KINDS) {
        const values = kinds[kind];

        if (!isObject(values)) {
            continue;
        }

        for (const [value, entry] of Object.entries(values)) {
            const override = parseOverride(entry);

            if (override !== undefined) {
                doc.kinds[kind][value] = override;
            }
        }
    }

    return doc;
}

/** The document with a value's saved look changed by `patch`; the other values stay. */
export function setLabelOverride(doc: LabelsDoc, kind: LabelKind, value: string, patch: LabelOverride): LabelsDoc {
    const next = { ...savedLabel(doc, kind, value), ...patch };
    return { ...doc, kinds: { ...doc.kinds, [kind]: { ...doc.kinds[kind], [value]: next } } };
}

/** The document with a value's saved look put back, `undefined` going back to the generated one. */
export function putLabelOverride(
    doc: LabelsDoc,
    kind: LabelKind,
    value: string,
    override: LabelOverride | undefined
): LabelsDoc {
    const values = { ...doc.kinds[kind] };

    if (override === undefined) {
        delete values[value];
    } else {
        values[value] = override;
    }

    return { ...doc, kinds: { ...doc.kinds, [kind]: values } };
}

export function labelColorCss(color: LabelColor): string {
    return LABEL_COLORS.find((entry) => entry.id === color)?.css ?? "var(--foreground)";
}

export function labelGlyph(icon: LabelIcon): (typeof ICONS)[LabelGlyphId] | undefined {
    return isGlyphId(icon) ? ICONS[icon] : undefined;
}

/** The chip's box and words for a fill, from theme tokens; the icon takes `mark`. */
export function labelChipStyle(style: LabelStyle): { box: CSSProperties; mark: string } {
    const color = labelColorCss(style.color);

    switch (style.fill) {
        case "plain":
            return { box: {}, mark: color };
        case "outline":
            return { box: { borderColor: `color-mix(in oklch, ${color} 55%, transparent)` }, mark: color };
        case "soft":
            return {
                box: {
                    background: `color-mix(in oklch, ${color} 14%, transparent)`,
                    borderColor: `color-mix(in oklch, ${color} 28%, transparent)`,
                },
                mark: color,
            };
        case "solid":
            return { box: { background: color, borderColor: color, color: "var(--background)" }, mark: "currentColor" };
        default: {
            const never: never = style.fill;
            return never;
        }
    }
}

/** The anchor of a value's row in the settings' Labels group: the kind, then the value in letters, digits and dashes. */
export function labelAnchor(kind: LabelKind, value: string): string {
    return `label-${kind}-${value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")}`;
}
