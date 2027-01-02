/**
 * The label of a type, a severity or a project (point 11): a chip with the value's colour, icon and fill, the same
 * on every screen. A value nobody styled shows its generated look; the settings' Labels group changes it, and the
 * look is kept on the server under "web.labels", so every browser shows the same.
 */
import {
    browserStorage,
    createUiDocStore,
    type UiDocStore,
    useUiDoc,
    workCall,
} from "@app/work/ui/features/views/ui-doc";
import {
    knownProjectsSnapshot,
    type LabelKind,
    type LabelStyle,
    type LabelsDoc,
    labelAnchor,
    labelChipStyle,
    labelGlyph,
    labelLetters,
    labelMarkPaint,
    labelPaint,
    labelWords,
    parseLabelsDoc,
    resolveLabelStyle,
    type SeverityColors,
    subscribeKnownProjects,
    WEB_LABELS_KEY,
} from "@app/work/ui/lib/labels";
import { SettingsProjectContext, useWorkSettings, type WebSettings } from "@app/work/ui/lib/settings";
import { Link } from "@tanstack/react-router";
import { cn } from "@ui/vitrinka/core/cn";
import { Palette } from "lucide-react";
import { type ReactNode, useContext, useSyncExternalStore } from "react";

/** This browser's copy, for the first paint and a store without uiGet. */
const LOCAL_LABELS_KEY = "gt-work-web-labels";

let shared: UiDocStore<LabelsDoc> | undefined;

/** The tab's one store of the saved looks. */
export function labelsStore(): UiDocStore<LabelsDoc> {
    shared ??= createUiDocStore({
        key: WEB_LABELS_KEY,
        localKey: LOCAL_LABELS_KEY,
        parse: parseLabelsDoc,
        call: workCall,
        storage: browserStorage,
    });
    return shared;
}

export function useLabelsDoc(): LabelsDoc {
    return useUiDoc(labelsStore()).value;
}

/** The Labels group of the settings as the page has it: with the overrides of the project it shows. */
function useLabelSettings(): WebSettings["labels"] {
    return useWorkSettings(useContext(SettingsProjectContext)).settings.labels;
}

/** How severities are coloured, as the Labels group of the settings sets it. */
export function useSeverityColors(): SeverityColors {
    return useLabelSettings().severityColors;
}

/** The look a value shows now: its saved look over the generated one, with the fill the settings give a new label. */
export function useLabelStyle(kind: LabelKind, value: string): LabelStyle {
    const doc = useLabelsDoc();
    const { fill } = useLabelSettings();
    useKnownProjects();
    return resolveLabelStyle(doc, kind, value, fill);
}

/**
 * Draws its caller again when the known projects or the free project colours change: a project's generated colour is
 * its place among them (Y-13). Every face that resolves a label's look by itself calls it (Z-02).
 */
export function useKnownProjects(): void {
    useSyncExternalStore(subscribeKnownProjects, knownProjectsSnapshot, knownProjectsSnapshot);
}

/** The icon of a look: a glyph, the value's first letters or a dot; with `fallback`, "No icon" draws the dot. */
function LabelMark({
    style,
    value,
    color,
    glyphClass,
    fallback = false,
}: {
    style: LabelStyle;
    value: string;
    color: string;
    glyphClass: string;
    fallback?: boolean;
}) {
    const Glyph = labelGlyph(style.icon);

    if (Glyph !== undefined) {
        return <Glyph aria-hidden="true" className={cn("flex-none", glyphClass)} style={{ color }} />;
    }

    if (style.icon === "letters") {
        return (
            <span
                aria-hidden="true"
                className="flex-none font-mono text-[0.625rem] leading-none font-medium"
                style={{ color }}
            >
                {labelLetters(value)}
            </span>
        );
    }

    if (style.icon === "dot" || fallback) {
        return <span aria-hidden="true" className="size-1.5 flex-none rounded-full" style={{ background: color }} />;
    }

    return null;
}

const CHIP =
    "inline-flex h-5 max-w-full min-w-0 items-center gap-1 rounded border border-transparent px-1.5 text-xs leading-none text-foreground";

/** A chip drawn from a given look: the settings' previews, and the face of `LabelChip`. */
export function LabelChipView({
    style,
    value,
    words,
    className,
    paint,
}: {
    style: LabelStyle;
    value: string;
    words: string;
    className?: string;
    /** The colour it is drawn in, when that is not the colour of the look (`labelPaint`). */
    paint?: string;
}) {
    const { box, mark } = labelChipStyle(style, paint);

    return (
        <span className={cn(CHIP, style.fill === "plain" && "px-0", className)} style={box}>
            <LabelMark style={style} value={value} color={mark} glyphClass="size-3" />
            {/* A line of its own height: the cut of a long label also cut the tails of g, p and y. */}
            <span className="min-w-0 truncate leading-4">{words}</span>
        </span>
    );
}

export interface LabelChipProps {
    kind: LabelKind;
    value: string;
    className?: string;
    /** The words of the chip where a place says more than the value's name, such as "P1 High". */
    words?: string;
}

/** The label of a type, a severity or a project, in its saved or generated look. */
export function LabelChip({ kind, value, className, words }: LabelChipProps) {
    const style = useLabelStyle(kind, value);
    const paint = labelPaint(useLabelsDoc(), kind, value, style.color, useSeverityColors());

    return (
        <span className="inline-flex min-w-0 max-w-full" data-label={`${kind}:${value}`}>
            <LabelChipView
                style={style}
                value={value}
                words={words ?? labelWords(kind, value)}
                className={className}
                paint={paint}
            />
        </span>
    );
}

/** The label's icon alone, in its colour, for a place that draws a glyph and no words (a grid cell, a card, a filter). */
export function LabelIcon({ kind, value, className = "size-3.5" }: LabelChipProps) {
    const style = useLabelStyle(kind, value);

    const paint = labelPaint(useLabelsDoc(), kind, value, style.color, useSeverityColors());
    const mark = labelMarkPaint(paint, style.color);

    return <LabelMark style={style} value={value} color={mark} glyphClass={className} fallback />;
}

/** A link to the value's row in the settings' Labels group, where its colour, icon and fill change. */
export function LabelLookLink({ kind, value, className }: LabelChipProps) {
    const words = labelWords(kind, value);

    return (
        <Link
            to="/settings"
            hash={labelAnchor(kind, value)}
            // The settings page lands on the row itself and holds it under the top bar (useLandOnAnchor, V-04); the
            // router's own scroll to the hash came on its own schedule and moved the row a second time.
            hashScrollIntoView={false}
            className={cn(
                "inline-flex size-6 flex-none items-center justify-center rounded text-muted-foreground hover:bg-[var(--work-wash)] hover:text-foreground",
                className
            )}
            aria-label={`Change the look of the ${words} label`}
            title={`Change the colour, icon and fill of the ${words} label in the settings`}
            // A row or a card under the link opens its item on a click; this click is the link's alone.
            onClick={(event) => event.stopPropagation()}
        >
            <Palette aria-hidden="true" className="size-3.5" />
        </Link>
    );
}

/**
 * A property cell that shows a label (the picker of the value as its child), with the link to the label's look at
 * its end: shown on hover and keyboard focus where a mouse points, always on a touch screen.
 */
export function LabelField({
    kind,
    value,
    children,
}: {
    kind: LabelKind;
    /** Absent (a severity nobody judged): no label, so no link. */
    value: string | undefined;
    children: ReactNode;
}) {
    return (
        <div className="group/label flex min-w-0 items-center gap-1">
            <div className="min-w-0 flex-1">{children}</div>
            {value !== undefined && (
                <LabelLookLink
                    kind={kind}
                    value={value}
                    className="opacity-0 transition-opacity group-focus-within/label:opacity-100 group-hover/label:opacity-100 motion-reduce:transition-none pointer-coarse:opacity-100"
                />
            )}
        </div>
    );
}
