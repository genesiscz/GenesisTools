/**
 * The Labels group of the Settings page (point 11): the look a new label takes, and per kind every value in use with
 * its colour, icon and fill. A value nobody changed shows its generated look; "back to the generated one" drops what
 * was saved, with an undo. A label's link in the item detail lands here on its row (`#label-<kind>-<value>`).
 */

import { ReadError } from "@app/work/ui/components/Failure";
import { LabelChipView, labelsStore, useKnownProjects, useLabelsDoc } from "@app/work/ui/components/LabelChip";
import {
    Choice,
    matchesSearch,
    Setting,
    useLandOnAnchor,
    useSettingsSearch,
} from "@app/work/ui/features/settings/parts";
import { workQuery } from "@app/work/ui/lib/hooks";
import {
    emptyLabelsDoc,
    LABEL_COLORS,
    LABEL_FILL_LABEL,
    LABEL_FILLS,
    LABEL_GLYPHS,
    LABEL_ICON_MARKS,
    LABEL_KINDS,
    type LabelFill,
    type LabelKind,
    type LabelOverride,
    type LabelStyle,
    type LabelsDoc,
    labelAnchor,
    labelKindTitle,
    labelLetters,
    labelPaint,
    labelWords,
    parseOverride,
    pickedColor,
    putLabelOverride,
    resolveLabelStyle,
    SEVERITY_COLORINGS,
    type SeverityColors,
    savedLabel,
    setLabelOverride,
    severityColorCss,
} from "@app/work/ui/lib/labels";
import { useWorkSettings, WORK_SETTING_DETAILS } from "@app/work/ui/lib/settings";
import { pushUndo, putBack } from "@app/work/ui/lib/undo";
import { Popover, PopoverContent, PopoverTrigger } from "@genesiscz/utils/ui/components/popover";
import { ITEM_TYPES, SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import { useQuery } from "@tanstack/react-query";
import { IconButton } from "@ui/vitrinka/atoms/button";
import { cn } from "@ui/vitrinka/core/cn";
import { ChevronDown, RotateCcw } from "lucide-react";
import { type ReactNode, useState } from "react";

const SEVERITY_COLORS_LABEL: Record<SeverityColors, string> = { shared: "One colour each", calm: "Calm, no edges" };

/** The values a kind lists: the known ones, then any other value that has a saved look (a project gone since). */
function valuesOf(known: readonly string[], doc: LabelsDoc, kind: LabelKind): string[] {
    const extra = Object.keys(doc.kinds[kind])
        .filter((value) => !known.includes(value))
        .sort((a, b) => a.localeCompare(b, "en"));
    return [...known, ...extra];
}

export function LabelsSettings() {
    const { settings, updateSettings } = useWorkSettings();
    const doc = useLabelsDoc();
    // The rows show the colour a project wears on every other screen, also once the project list arrives (Z-02).
    useKnownProjects();
    const projects = useQuery(workQuery("projects", {}));
    const words = useSettingsSearch();
    // A label's link ("change the look") lands on its row once the rows are drawn (the projects come later).
    const anchor = useLandOnAnchor("label-", !projects.isPending);
    const { fill, severityColors } = settings.labels;
    const values: Record<LabelKind, string[]> = {
        type: valuesOf(ITEM_TYPES, doc, "type"),
        severity: valuesOf(SEVERITIES, doc, "severity"),
        project: valuesOf(projects.data ?? [], doc, "project"),
    };

    return (
        <div data-labels-settings="">
            <Setting name="labels.fill" label="Background of a new label" detail={WORK_SETTING_DETAILS.labels}>
                <Choice
                    label="Background of a new label"
                    list={LABEL_FILLS}
                    labels={LABEL_FILL_LABEL}
                    value={fill}
                    onChange={(next) => updateSettings({ labels: { ...settings.labels, fill: next } })}
                />
            </Setting>
            <Setting
                name="labels.severityColors"
                label="Severity colours"
                detail="One colour per severity on the chip, the dot, the row edge, the column and the board, or the calm labels with no row edges."
            >
                <Choice
                    label="Severity colours"
                    list={SEVERITY_COLORINGS}
                    labels={SEVERITY_COLORS_LABEL}
                    value={severityColors}
                    onChange={(next) => updateSettings({ labels: { ...settings.labels, severityColors: next } })}
                />
            </Setting>
            {LABEL_KINDS.map((kind) => {
                // A search keeps the values whose words match, or every value of a kind whose title matches.
                const shown = matchesSearch(words, labelKindTitle(kind))
                    ? values[kind]
                    : values[kind].filter((value) => matchesSearch(words, labelWords(kind, value), value));

                if (words.length > 0 && shown.length === 0) {
                    return null;
                }

                return (
                    <section key={kind} aria-label={labelKindTitle(kind)}>
                        <h3 className="m-0 px-[var(--work-pad-x)] pt-3 pb-1 text-[0.75rem] font-medium text-muted-foreground">
                            {labelKindTitle(kind)}
                        </h3>
                        {kind === "project" && projects.isError && (
                            <ReadError what="The projects" read={projects} className="px-[var(--work-pad-x)] py-2" />
                        )}
                        {kind === "project" && projects.isPending && (
                            <p className="m-0 px-[var(--work-pad-x)] py-2 text-[0.75rem] text-muted-foreground">
                                Reading the projects
                            </p>
                        )}
                        <ul className="m-0 list-none border-t border-[var(--work-hairline)] p-0">
                            {shown.map((value) => (
                                <LabelRow
                                    key={value}
                                    kind={kind}
                                    value={value}
                                    doc={doc}
                                    fill={fill}
                                    severityColors={severityColors}
                                    current={anchor === labelAnchor(kind, value)}
                                />
                            ))}
                        </ul>
                    </section>
                );
            })}
        </div>
    );
}

function LabelRow({
    kind,
    value,
    doc,
    fill,
    severityColors,
    current,
}: {
    kind: LabelKind;
    value: string;
    doc: LabelsDoc;
    fill: LabelFill;
    severityColors: SeverityColors;
    current: boolean;
}) {
    const saved = savedLabel(doc, kind, value);
    const style = resolveLabelStyle(doc, kind, value, fill);
    const paint = labelPaint(doc, kind, value, style.color, severityColors);
    const picked = pickedColor(doc, kind, value, severityColors);
    // The theme's own colour of this severity is none of the label colours, so it gets a swatch of its own.
    const severity =
        kind === "severity" && severityColors === "shared" ? SEVERITIES.find((name) => name === value) : undefined;
    const words = labelWords(kind, value);
    const change = (patch: LabelOverride): void => {
        void labelsStore().update((now) => setLabelOverride(now, kind, value, patch));
    };
    const reset = (): void => {
        const before = saved;
        void labelsStore().update((now) => putLabelOverride(now, kind, value, undefined));
        pushUndo({
            label: `${words} takes its generated look again`,
            undo: async () => {
                let kept: string[] = [];
                await labelsStore().update((now) => {
                    // A look chosen since the reset stays.
                    const back = putBack({ written: undefined, before, current: savedLabel(now, kind, value) });
                    kept = back.kept.map((part) => `${words} ${part}`.trim());
                    return putLabelOverride(now, kind, value, parseOverride(back.value));
                });
                return { kept };
            },
        });
    };

    return (
        <li
            id={labelAnchor(kind, value)}
            // The focus a link's landing gives the row; the row is no stop of the Tab order.
            tabIndex={-1}
            className="flex min-h-9 items-center gap-2 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-1 outline-none"
            data-anchored={current ? "" : undefined}
            aria-current={current ? "true" : undefined}
            data-label-row={`${kind}:${value}`}
        >
            <span className="flex min-w-0 flex-1 items-center gap-2">
                <LabelChipView style={style} value={value} words={words} paint={paint} />
                <span className="flex-none text-[0.75rem] text-muted-foreground">
                    {saved === undefined ? "Generated" : "Your own"}
                </span>
            </span>
            <Pick label={`The colour of ${words}`} face={<Swatch css={paint} />}>
                {(close) => (
                    <div className="grid grid-cols-6 gap-1" role="group" aria-label={`Colours for ${words}`}>
                        {severity !== undefined && (
                            <button
                                type="button"
                                className={OPTION}
                                aria-label="Severity colour"
                                title="Severity colour"
                                aria-pressed={picked === "theme"}
                                onClick={() => {
                                    close();
                                    void labelsStore().update((now) => {
                                        const kept = { ...savedLabel(now, kind, value), color: undefined };
                                        return putLabelOverride(now, kind, value, parseOverride(kept));
                                    });
                                }}
                            >
                                <Swatch css={severityColorCss(emptyLabelsDoc(), severity)} large />
                            </button>
                        )}
                        {LABEL_COLORS.map((color) => (
                            <button
                                key={color.id}
                                type="button"
                                className={OPTION}
                                aria-label={color.label}
                                title={color.label}
                                aria-pressed={picked === color.id}
                                onClick={() => {
                                    close();
                                    change({ color: color.id });
                                }}
                            >
                                <Swatch css={color.css} large />
                            </button>
                        ))}
                    </div>
                )}
            </Pick>
            <Pick label={`The icon of ${words}`} face={<IconFace style={style} value={value} />}>
                {(close) => (
                    <div className="flex flex-col gap-2">
                        <div className="grid grid-cols-8 gap-1" role="group" aria-label={`Icons for ${words}`}>
                            {LABEL_GLYPHS.map((glyph) => {
                                const Glyph = glyph.icon;
                                return (
                                    <button
                                        key={glyph.id}
                                        type="button"
                                        className={OPTION}
                                        aria-label={glyph.id.replaceAll("-", " ")}
                                        title={glyph.id.replaceAll("-", " ")}
                                        aria-pressed={style.icon === glyph.id}
                                        onClick={() => {
                                            close();
                                            change({ icon: glyph.id });
                                        }}
                                    >
                                        <Glyph aria-hidden="true" className="size-3.5" />
                                    </button>
                                );
                            })}
                        </div>
                        <div className="flex flex-wrap gap-1" role="group" aria-label={`Other marks for ${words}`}>
                            {LABEL_ICON_MARKS.map((mark) => (
                                <button
                                    key={mark.id}
                                    type="button"
                                    className={cn(OPTION, "w-auto px-2 text-[0.75rem]")}
                                    aria-pressed={style.icon === mark.id}
                                    onClick={() => {
                                        close();
                                        change({ icon: mark.id });
                                    }}
                                >
                                    {mark.id === "letters" ? `${mark.label} (${labelLetters(value)})` : mark.label}
                                </button>
                            ))}
                        </div>
                    </div>
                )}
            </Pick>
            <Pick label={`The background of ${words}`} face={<span>{LABEL_FILL_LABEL[style.fill]}</span>}>
                {(close) => (
                    <div className="flex flex-col gap-1" role="group" aria-label={`Backgrounds for ${words}`}>
                        {LABEL_FILLS.map((option) => (
                            <button
                                key={option}
                                type="button"
                                className={cn(OPTION, "h-8 w-full justify-start gap-3 px-2")}
                                aria-pressed={style.fill === option}
                                onClick={() => {
                                    close();
                                    change({ fill: option });
                                }}
                            >
                                <span className="w-14 text-start text-[0.75rem]">{LABEL_FILL_LABEL[option]}</span>
                                <LabelChipView
                                    style={{ ...style, fill: option }}
                                    value={value}
                                    words={words}
                                    paint={paint}
                                />
                            </button>
                        ))}
                    </div>
                )}
            </Pick>
            <IconButton
                size="sm"
                aria-label={`Give ${words} its generated look again`}
                tip="Back to the generated one"
                icon={<RotateCcw className="size-3.5" />}
                disabled={saved === undefined}
                onClick={reset}
            />
        </li>
    );
}

const OPTION =
    "inline-flex size-7 items-center justify-center rounded hover:bg-[var(--work-wash)] aria-pressed:bg-[var(--work-wash-strong)]";

function Swatch({ css, large = false }: { css: string; large?: boolean }) {
    return (
        <span
            aria-hidden="true"
            className={cn("flex-none rounded-full", large ? "size-3.5" : "size-2.5")}
            style={{ background: css }}
        />
    );
}

function IconFace({ style, value }: { style: LabelStyle; value: string }) {
    const glyph = LABEL_GLYPHS.find((entry) => entry.id === style.icon);

    if (glyph !== undefined) {
        const Glyph = glyph.icon;
        return <Glyph aria-hidden="true" className="size-3.5" />;
    }

    if (style.icon === "letters") {
        return <span className="font-mono text-[0.625rem] font-medium">{labelLetters(value)}</span>;
    }

    return <span>{LABEL_ICON_MARKS.find((mark) => mark.id === style.icon)?.label}</span>;
}

/** One small picker of the row: its face and a chevron; the choices in a popover that closes on a pick. */
function Pick({
    label,
    face,
    children,
}: {
    label: string;
    face: ReactNode;
    children: (close: () => void) => ReactNode;
}) {
    const [open, setOpen] = useState(false);

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <button
                    type="button"
                    className="inline-flex h-7 flex-none items-center gap-1 rounded px-1.5 text-[0.75rem] text-muted-foreground hover:bg-[var(--work-wash)] hover:text-foreground"
                    aria-label={label}
                    title={label}
                >
                    {face}
                    <ChevronDown aria-hidden="true" className="size-3" />
                </button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-auto max-w-80 p-2">
                {children(() => setOpen(false))}
            </PopoverContent>
        </Popover>
    );
}
