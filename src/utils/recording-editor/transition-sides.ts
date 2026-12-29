import { TRANSITIONS } from "./transitions";
import {
    MAX_HOLD_SHARE,
    type Range,
    SIDE_LIMITS,
    type TransitionEase,
    type TransitionLook,
    type TransitionSide,
} from "./transitions/types";

/**
 * The values of both sides of a transition at one moment. Swift has the same rules (RenderTransitions.swift), and
 * transitions.cases.json holds them to one answer.
 */
export interface SideValues {
    opacity: number;
    scale: number;
    blur: number;
    shiftX: number;
    shiftY: number;
    turn: number;
    /** Where the soft edge of a wipe is, as a share of the way across; absent without a wipe. */
    wipe?: number;
}

export function eased(t: number, ease: TransitionEase): number {
    if (ease === "linear") {
        return t;
    }

    if (ease === "snap") {
        return t < 0.5 ? 16 * t ** 5 : 1 - (-2 * t + 2) ** 5 / 2;
    }

    return t * t * (3 - 2 * t);
}

function at(
    word: keyof typeof SIDE_LIMITS,
    { range, t, share }: { range: Range | undefined; t: number; share: number }
): number {
    if (!range) {
        return word === "opacity" || word === "scale" ? 1 : 0;
    }

    const from = range[0];
    const to = range.length === 3 ? range[2] : range[1];
    const line = from + (to - from) * share;

    if (range.length === 3) {
        // The bell can swing past what the number can be: a blur that only rises late would first fall below zero.
        const [min, max] = SIDE_LIMITS[word];
        return Math.min(max, Math.max(min, line + (range[1] - (from + to) / 2) * Math.sin(Math.PI * t)));
    }

    return line;
}

function values(side: TransitionSide, t: number, ease: TransitionEase): SideValues {
    const share = eased(t, ease);
    const wipe = side.wipe;
    return {
        opacity: at("opacity", { range: side.opacity, t, share }),
        scale: at("scale", { range: side.scale, t, share }),
        blur: at("blur", { range: side.blur, t, share }),
        shiftX: at("shiftX", { range: side.shiftX, t, share }),
        shiftY: at("shiftY", { range: side.shiftY, t, share }),
        turn: at("turn", { range: side.turn, t, share }),
        ...(wipe ? { wipe: share * (1 + 2 * wipe.soft) - wipe.soft } : {}),
    };
}

/**
 * Both sides at `progress` (0 to 1 of the transition). Without `through` both run over the whole length. With it the
 * leaving side runs over the part before the hold, the coming side over the part after it.
 */
export function sidesAt(look: TransitionLook, progress: number): { out: SideValues; in: SideValues } {
    const p = Math.min(1, Math.max(0, progress));

    if (!look.through) {
        return { out: values(look.out, p, look.ease), in: values(look.in, p, look.ease) };
    }

    const hold = Math.min(MAX_HOLD_SHARE, look.through.holdMs / Math.max(1, look.ms));
    const half = (1 - hold) / 2;
    const clamp = (t: number) => Math.min(1, Math.max(0, t));
    return {
        out: values(look.out, clamp(p / half), look.ease),
        in: values(look.in, clamp((p - (1 - half)) / half), look.ease),
    };
}

/** The moments the shared cases hold: both ends, the quarters and the join. */
export const CASE_MOMENTS = [0, 0.25, 0.5, 0.75, 1] as const;

const round = (side: SideValues): SideValues =>
    Object.fromEntries(
        Object.entries(side).map(([key, value]) => [key, Math.round(value * 1e6) / 1e6 + 0])
    ) as unknown as SideValues;

/**
 * transitions.cases.json: for each library row its numbers and what both sides draw at five moments. Swift reads the
 * numbers from here and must get the same values. Written by scripts/recorder/write-protocol-fixtures.ts.
 */
export function transitionCases() {
    return {
        about: "sidesAt (transition-sides.ts). Swift: TransitionLook.values (RenderTransitions.swift).",
        moments: CASE_MOMENTS,
        cases: TRANSITIONS.map((row) => ({
            id: row.id,
            look: row.look,
            values: CASE_MOMENTS.map((at) => {
                const sides = sidesAt(row.look, at);
                return { at, out: round(sides.out), in: round(sides.in) };
            }),
        })),
    };
}
