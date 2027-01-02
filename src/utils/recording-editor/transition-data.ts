import { ownValue } from "@genesiscz/utils/object";
import { z } from "zod";
import { lookIdSchema } from "./text-look";
import { transitionRow } from "./transitions";
import { type TransitionLook, transitionLookSchema } from "./transitions/types";

/** The transitions of an edit: which look each join plays, and the edit's own copy of every look. */

/** The names older builds know. `look` wins over it; it stays so an older build plays something sensible. */
export const TRANSITION_KINDS = ["none", "crossfade", "zoom", "blur"] as const;
export type TransitionKind = (typeof TRANSITION_KINDS)[number];

export const CUT_LOOK = "cut";

export function lookOfKind(kind: TransitionKind): string {
    return kind === "none" ? CUT_LOOK : kind;
}

/** What an older build plays for a look; a look it does not know becomes a crossfade. */
export function kindOfLook(look: string): TransitionKind {
    if (look === CUT_LOOK) {
        return "none";
    }

    return TRANSITION_KINDS.find((kind) => kind === look) ?? "crossfade";
}

/** What the sound does at a join with a transition: `fade` crosses the two pieces over, `cut` changes it at once. */
export const TRANSITION_SOUNDS = ["fade", "cut"] as const;

export const transitionSchema = z.object({
    kind: z.enum(TRANSITION_KINDS).optional(),
    look: lookIdSchema.optional(),
    /**
     * The whole length asked for, centred on the join: half before it, half after. Each half plays inside at most half
     * of its neighbouring clip, so a short clip next to the join shortens it (`transitionJoins`' `halfUs`).
     */
    ms: z.number().int().min(50).max(2000).default(300),
    /** Absent is `fade`, and only `cut` is written. */
    sound: z.enum(TRANSITION_SOUNDS).optional(),
});
export type JoinTransition = z.infer<typeof transitionSchema>;

/** `default` is every join's; `joins` overrides one join, keyed by the id of the clip that starts there. */
export const transitionsSchema = z.object({
    default: transitionSchema.default({ look: CUT_LOOK, kind: "none", ms: 300 }),
    joins: z.record(z.string(), transitionSchema).optional(),
    /** The edit's copies of the looks its joins name, so a library change never changes an edit. */
    looks: z.record(lookIdSchema, transitionLookSchema).optional(),
});
export type EditTransitions = z.infer<typeof transitionsSchema>;

export function lookIdOf(join: JoinTransition): string {
    return join.look ?? lookOfKind(join.kind ?? "none");
}

/** The edit's copy of a look, else the library's. */
export function lookOf(transitions: EditTransitions, id: string): TransitionLook | undefined {
    return ownValue(transitions.looks, id) ?? transitionRow(id)?.look;
}

/** A look plays nothing when it has no length, or when the edit names one that is not there. */
export function playsNothing(look: TransitionLook | undefined): boolean {
    return !look || look.ms === 0;
}

/** `looks` with a copy of each library look a join names, and without the ones no join names. */
export function keptLooks(transitions: EditTransitions): EditTransitions {
    const named = new Set([transitions.default, ...Object.values(transitions.joins ?? {})].map(lookIdOf));
    const looks: Record<string, TransitionLook> = {};

    for (const id of named) {
        const look = lookOf(transitions, id);

        const library = transitionRow(id)?.look;

        // A copy that plays nothing stays too, unless the library's look says the same: without a copy that switches a
        // library look off, the library's look plays again.
        if (look && (!playsNothing(look) || !library || !playsNothing(library))) {
            looks[id] = look;
        }
    }

    const { looks: _old, ...rest } = transitions;
    return Object.keys(looks).length ? { ...rest, looks } : rest;
}

const oldJoin = z.looseObject({ kind: z.enum(TRANSITION_KINDS), look: z.unknown().optional() });

function withLook(value: unknown): unknown {
    const join = oldJoin.safeParse(value);

    if (!join.success || join.data.look !== undefined) {
        return value;
    }

    return { ...join.data, look: lookOfKind(join.data.kind) };
}

const oldEdit = z.looseObject({
    transitions: z.looseObject({
        default: z.unknown().optional(),
        joins: z.record(z.string(), z.unknown()).optional(),
    }),
});

/**
 * Up to 2026-12-28 a join said only its `kind`. It gets the look of the same id (`none` is `cut`), and the edit gets
 * the copy of that look. A second run changes nothing. An edit the shapes do not fit is left for the schema to refuse.
 */
export function migrateTransitionKinds(raw: unknown): unknown {
    const old = oldEdit.safeParse(raw);

    if (!old.success) {
        return raw;
    }

    const transitions = old.data.transitions;
    const next = {
        ...transitions,
        ...(transitions.default === undefined ? {} : { default: withLook(transitions.default) }),
        ...(transitions.joins
            ? {
                  joins: Object.fromEntries(
                      Object.entries(transitions.joins).map(([clip, join]) => [clip, withLook(join)])
                  ),
              }
            : {}),
    };
    const parsed = transitionsSchema.safeParse(next);
    return { ...old.data, transitions: parsed.success ? keptLooks(parsed.data) : next };
}
