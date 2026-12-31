/**
 * How the dashboard shows each state, type and severity: a label, a glyph and a tone. The values come from the
 * store's own lists; a value this table does not know renders in a neutral tone, so a new one appears without a
 * change here.
 */
import type { ItemState, ItemType, Severity } from "@genesiscz/utils/work/model/vocab";
import {
    ArrowRightLeft,
    Brush,
    Bug,
    ChevronDown,
    ChevronsUp,
    ChevronUp,
    Circle,
    CircleCheck,
    CircleDashed,
    CircleDot,
    CircleSlash,
    ClipboardList,
    Equal,
    FlaskConical,
    Gauge,
    Layers,
    Lightbulb,
    ListChecks,
    Puzzle,
    RotateCcw,
    Siren,
    StickyNote,
    TriangleAlert,
    UserRoundCheck,
} from "lucide-react";
import type { ComponentType } from "react";

export type Tone = "neutral" | "muted" | "info" | "progress" | "success" | "warn" | "danger";

export interface VocabFace {
    label: string;
    tone: Tone;
    icon: ComponentType<{ className?: string }>;
}

const STATES: Record<ItemState, VocabFace> = {
    spotted: { label: "Spotted", tone: "muted", icon: CircleDashed },
    open: { label: "Open", tone: "neutral", icon: Circle },
    active: { label: "Active", tone: "progress", icon: CircleDot },
    fixed: { label: "Fixed", tone: "info", icon: UserRoundCheck },
    done: { label: "Done", tone: "success", icon: CircleCheck },
    dropped: { label: "Dropped", tone: "muted", icon: CircleSlash },
    reopened: { label: "Reopened", tone: "warn", icon: RotateCcw },
};

const TYPES: Record<ItemType, VocabFace> = {
    epic: { label: "Epic", tone: "info", icon: Layers },
    handoff: { label: "Handoff", tone: "info", icon: ArrowRightLeft },
    feature: { label: "Feature", tone: "neutral", icon: Puzzle },
    bug: { label: "Bug", tone: "danger", icon: Bug },
    incident: { label: "Incident", tone: "danger", icon: Siren },
    task: { label: "Task", tone: "neutral", icon: ClipboardList },
    test: { label: "Test", tone: "neutral", icon: FlaskConical },
    cleanup: { label: "Cleanup", tone: "muted", icon: Brush },
    check: { label: "Check", tone: "neutral", icon: ListChecks },
    idea: { label: "Idea", tone: "muted", icon: Lightbulb },
    risk: { label: "Risk", tone: "warn", icon: TriangleAlert },
    limit: { label: "Limit", tone: "warn", icon: Gauge },
    todo: { label: "Todo", tone: "neutral", icon: StickyNote },
};

const SEVERITY: Record<Severity, VocabFace> = {
    critical: { label: "Critical", tone: "danger", icon: ChevronsUp },
    high: { label: "High", tone: "warn", icon: ChevronUp },
    medium: { label: "Medium", tone: "neutral", icon: Equal },
    low: { label: "Low", tone: "muted", icon: ChevronDown },
};

/** How a severity reads where the list is split by it: with its priority code ("P1 High") or plain ("High"). */
export const SEVERITY_WORDINGS = ["priority", "plain"] as const;
export type SeverityWording = (typeof SEVERITY_WORDINGS)[number];

const PRIORITY_CODE: Record<Severity, string> = { critical: "P0", high: "P1", medium: "P2", low: "P3" };

export function severityLabel(severity: Severity, wording: SeverityWording): string {
    const { label } = SEVERITY[severity];
    return wording === "priority" ? `${PRIORITY_CODE[severity]} ${label}` : label;
}

function sentence(value: string): string {
    return value.length === 0 ? value : value[0].toUpperCase() + value.slice(1).replaceAll("-", " ");
}

function faceOf(table: Record<string, VocabFace>, value: string): VocabFace {
    return Object.hasOwn(table, value) ? table[value] : { label: sentence(value), tone: "neutral", icon: Circle };
}

export function stateFace(state: string): VocabFace {
    return faceOf(STATES, state);
}

export function typeFace(type: string): VocabFace {
    return faceOf(TYPES, type);
}

/** Absent means "not judged": there is no face for it. */
export function severityFace(severity: string | undefined): VocabFace | undefined {
    return severity === undefined ? undefined : faceOf(SEVERITY, severity);
}

/** The class that paints a tone. The colours are in `styles.css`, from theme tokens. */
export function toneClass(tone: Tone): string {
    return `work-tone-${tone}`;
}
