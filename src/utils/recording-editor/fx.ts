import { SafeJSON } from "@genesiscz/utils/json";
import { ownValue } from "@genesiscz/utils/object";
import { z } from "zod";
import { hexColor } from "./hex-color";
import { recordingItemId } from "./item-ids";
import { sourceTimeSchema, timeToUs } from "./plan";
import { lookIdSchema } from "./text-look";
import {
    CUT_LOOK,
    type EditTransitions,
    type JoinTransition,
    keptLooks,
    kindOfLook,
    lookIdOf,
    lookOf,
    lookOfKind,
    playsNothing,
    TRANSITION_KINDS,
    TRANSITION_SOUNDS,
    type TransitionKind,
    transitionSchema,
    transitionsSchema,
} from "./transition-data";
import { TRANSITIONS, type TransitionLook, transitionLookSchema } from "./transitions";

export { type EditTransitions, TRANSITION_KINDS, type TransitionKind, transitionsSchema };

/**
 * The render effects of round 4 (agent fx-render): transitions at the joins of two clips, the magnifier lens, and
 * the 3D tilt of the framed picture. Each is one object of the edit (`transitions`, `lens`, `tilt`); absent is off,
 * so an older edit loads unchanged. The editor window draws them (Render/RenderFx.swift), and so does every export.
 */

/** The id a lens op may give a new lens (a window's own id); the service makes one when it is absent. */
const NEW_LENS_ID = /^[A-Za-z0-9_-]{1,40}$/;

/** One loupe over a SOURCE range: it follows the pointer the viewer sees (the smooth or drawn cursor, else the recorded one), or stays at `x`/`y` (0...1 of the source picture). The drawn pointer keeps its size inside it. */
export const lensItemSchema = z.object({
    id: z.string(),
    startUs: z.number().int().nonnegative(),
    endUs: z.number().int().positive(),
    /** As a fraction of the picture's short side. */
    radius: z.number().min(0.04).max(0.4).default(0.12),
    magnification: z.number().min(1.5).max(4).default(2),
    /** Follows the recorded cursor; a movie without a cursor track holds x and y. */
    follow: z.boolean().default(true),
    x: z.number().min(0).max(1).default(0.5),
    y: z.number().min(0).max(1).default(0.5),
    ring: hexColor.default("#FFFFFF"),
});
export type EditLens = z.infer<typeof lensItemSchema>;

export const lensSchema = z.object({ items: z.array(lensItemSchema).default([]) });

/** A slight perspective tilt of the framed picture (and its shadow), drifting slowly, tilting in and out. */
export const tiltSchema = z.object({
    strength: z.number().min(0).max(1).default(0.5),
    drift: z.boolean().default(true),
    tiltIn: z.boolean().default(true),
    tiltOut: z.boolean().default(true),
    inMs: z.number().int().min(100).max(5000).default(1200),
    outMs: z.number().int().min(100).max(5000).default(1200),
});
export type EditTilt = z.infer<typeof tiltSchema>;

const point = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict();

/** The ops, appended to `editOpSchema` in project.ts. */
export const fxOpSchemas = [
    /**
     * The transition at the joins: without `clip` the edit-wide default, with `clip` the one join where that clip
     * starts (`kind: "default"` drops the override). `look` is a library transition's id or a whole look of its own;
     * `kind` is the older name of the first four. info().transitions.joins lists every join.
     */
    z
        .object({
            op: z.literal("transition"),
            kind: z.enum([...TRANSITION_KINDS, "default"]).optional(),
            look: z.union([lookIdSchema, transitionLookSchema]).optional(),
            ms: z.number().int().min(50).max(2000).optional(),
            clip: z.string().optional(),
            sound: z.enum(TRANSITION_SOUNDS).optional(),
        })
        .strict(),
    /** A magnifier lens from `from` to `to` (SOURCE seconds); it follows the cursor unless `at` or follow: false. */
    z
        .object({
            op: z.literal("lens"),
            /** The new lens's id, so a window that made one keeps its id; absent: the service makes one. */
            id: z.string().regex(NEW_LENS_ID).optional(),
            from: sourceTimeSchema,
            to: sourceTimeSchema,
            radius: z.number().min(0.04).max(0.4).optional(),
            magnification: z.number().min(1.5).max(4).optional(),
            follow: z.boolean().optional(),
            at: point.optional(),
            ring: hexColor.optional(),
        })
        .strict(),
    /** Changes a lens that exists; `at` also stops it following the cursor unless `follow` says. */
    z
        .object({
            op: z.literal("setLens"),
            id: z.string(),
            from: sourceTimeSchema.optional(),
            to: sourceTimeSchema.optional(),
            radius: z.number().min(0.04).max(0.4).optional(),
            magnification: z.number().min(1.5).max(4).optional(),
            follow: z.boolean().optional(),
            at: point.optional(),
            ring: hexColor.optional(),
        })
        .strict(),
    z.object({ op: z.literal("unlens"), id: z.string() }).strict(),
    /** The 3D tilt camera; enabled: false removes it. */
    z
        .object({
            op: z.literal("tilt"),
            enabled: z.boolean().optional(),
            strength: z.number().min(0).max(1).optional(),
            drift: z.boolean().optional(),
            tiltIn: z.boolean().optional(),
            tiltOut: z.boolean().optional(),
            inMs: z.number().int().min(100).max(5000).optional(),
            outMs: z.number().int().min(100).max(5000).optional(),
        })
        .strict(),
] as const;

type FxOpSchema = (typeof fxOpSchemas)[number];
export type FxOp = z.infer<FxOpSchema>;
export const FX_OP_NAMES: ReadonlyArray<FxOp["op"]> = ["transition", "lens", "setLens", "unlens", "tilt"];

/** What fx needs of an edit; project.ts's EditProject has these fields. */
export interface FxProject {
    source: { durationUs: number };
    clips: ReadonlyArray<{ id: string; fromUs: number; toUs: number; speed: number; joinSound?: "cut" }>;
    transitions?: EditTransitions;
    lens?: { items: EditLens[] };
    tilt?: EditTilt;
}

export function isFxOp(op: { op: string }): op is FxOp {
    return (FX_OP_NAMES as readonly string[]).includes(op.op);
}

export interface TransitionJoin {
    /** The clip that starts at the join. */
    clip: string;
    /** Output microseconds of the join. */
    atUs: number;
    kind: TransitionKind;
    look: string;
    /** The length asked for; `halfUs` is what plays. */
    ms: number;
    /** Half the transition that plays: ms / 2, held inside half of each neighbouring clip; 0 for a cut. */
    halfUs: number;
    /** True when the join has its own transition, not the default. */
    own: boolean;
    /** Set when the sound changes at once here; absent, it crosses over with the transition. */
    sound?: "cut";
}

/**
 * Every join of the edit: the start of a clip whose source does not continue the clip before it (a split alone joins
 * nothing). The Swift side has the same rule and the same `halfUs` (RenderFx.swift, `TransitionLook.joins`), and it
 * leaves out the joins whose halfUs is 0.
 */
export function transitionJoins(project: FxProject): TransitionJoin[] {
    const joins: TransitionJoin[] = [];
    const base = transitionsSchema.parse(project.transitions ?? {});
    let at = 0;
    let previous: { toUs: number; outUs: number } | undefined;

    for (const clip of project.clips) {
        const length = Math.max(0, clip.toUs - clip.fromUs);

        if (length === 0) {
            continue;
        }

        const outUs = Math.round(length / clip.speed);

        const own = base.joins?.[clip.id];

        // A join is where the source does not go on from the piece before (a split alone joins nothing, so the default
        // stays out of it), or where the piece has a transition of its own: in a joined movie the next part starts
        // exactly where the last one ends. Swift has the same rule (RenderTransitions.swift).
        if (previous && (previous.toUs !== clip.fromUs || own !== undefined)) {
            const chosen = own ?? base.default;
            const look = lookIdOf(chosen);
            const halfUs = playsNothing(lookOf(base, look))
                ? 0
                : Math.min(chosen.ms * 500, Math.floor(previous.outUs / 2), Math.floor(outUs / 2));
            const kind = kindOfLook(look);
            // The join's own word wins, then the words cut out before the piece, then the edit's default.
            const cutBefore = previous.toUs !== clip.fromUs ? clip.joinSound : undefined;
            const sound = (own?.sound ?? cutBefore ?? base.default.sound) === "cut" ? { sound: "cut" as const } : {};
            joins.push({
                clip: clip.id,
                atUs: at,
                kind,
                look,
                ms: chosen.ms,
                halfUs,
                own: own !== undefined,
                ...sound,
            });
        }

        at += outUs;
        previous = { toUs: clip.toUs, outUs };
    }

    return joins;
}

/** True when a lens shows at some moment of the SOURCE range `fromUs`..`toUs` (a point when they are equal). */
export function lensShowsAt(project: FxProject, fromUs: number, toUs = fromUs): boolean {
    return (project.lens?.items ?? []).some((item) => item.startUs <= toUs && item.endUs > fromUs);
}

/**
 * The join whose transition plays at some moment of the OUTPUT range `fromUs`..`toUs` (a point when they are equal):
 * a transition plays `halfUs` on each side of its join; kind none plays nothing.
 */
export function transitionPlayingAt(project: FxProject, fromUs: number, toUs = fromUs): TransitionJoin | undefined {
    return transitionJoins(project).find(
        (join) => join.halfUs > 0 && join.atUs - join.halfUs <= toUs && join.atUs + join.halfUs > fromUs
    );
}

function seconds(us: number): number {
    return Math.round(us / 1000) / 1000;
}

/**
 * info()'s view of the three effects: seconds, every join with its transition, null where an effect is off. A join's
 * `ms` is the length asked for (the transition op sets it), `playsMs` the length the export plays, and `shortened`
 * marks a join where a short neighbouring clip cuts the transition.
 */
export function describeFx(project: FxProject) {
    const transitions = transitionsSchema.parse(project.transitions ?? {});
    return {
        transitions: {
            default: transitions.default,
            joins: transitionJoins(project).map((join) => {
                const playsMs = Math.round(join.halfUs / 500);
                return {
                    clip: join.clip,
                    at: seconds(join.atUs),
                    kind: join.kind,
                    look: join.look,
                    ms: join.ms,
                    playsMs,
                    ...(join.look !== CUT_LOOK && playsMs < join.ms ? { shortened: true } : {}),
                    ...(join.own ? { own: true } : {}),
                    ...(join.sound ? { sound: join.sound } : {}),
                };
            }),
        },
        lenses: (project.lens?.items ?? []).map((lens) => ({
            id: lens.id,
            from: seconds(lens.startUs),
            to: seconds(lens.endUs),
            radius: lens.radius,
            magnification: lens.magnification,
            follow: lens.follow,
            at: { x: lens.x, y: lens.y },
            ring: lens.ring,
        })),
        tilt: project.tilt ?? null,
    };
}

function lensRange(project: FxProject, from: number, to: number): { startUs: number; endUs: number } {
    const startUs = from;
    const endUs = Math.min(project.source.durationUs, to);

    if (startUs >= project.source.durationUs) {
        throw new RangeError(
            `from (${seconds(startUs)} s) is past the end of the ${seconds(project.source.durationUs)} s movie`
        );
    }

    if (endUs - startUs < 100_000) {
        throw new RangeError(
            `a lens needs at least 0.1 s; from ${seconds(startUs)} s to ${seconds(endUs)} s is shorter`
        );
    }

    return { startUs, endUs };
}

type TransitionOp = Extract<FxOp, { op: "transition" }>;

/** The id the op's look gets in the edit, with the look's copy added. */
function namedLook(
    transitions: EditTransitions,
    look: string | TransitionLook
): { id: string; added: EditTransitions } {
    if (typeof look === "string") {
        const found = lookOf(transitions, look);

        if (!found) {
            const known = TRANSITIONS.map((row) => row.id).join(", ");
            throw new RangeError(`no transition look ${look}; looks: ${known}`);
        }

        return { id: look, added: { ...transitions, looks: { ...transitions.looks, [look]: found } } };
    }

    const base = lookIdSchema.safeParse(look.from?.style).data ?? "custom";
    let id = base;

    for (
        let n = 2;
        ownValue(transitions.looks, id) && SafeJSON.stringify(transitions.looks?.[id]) !== SafeJSON.stringify(look);
        n++
    ) {
        id = `${base}-${n}`;
    }

    return { id, added: { ...transitions, looks: { ...transitions.looks, [id]: look } } };
}

/**
 * `join` with what the op changes. A new look brings its own length unless the op gives one. `sound` is what the place
 * says about the sound: one join keeps "fade" too, because it wins over a piece that starts at once.
 */
function changedJoin(
    join: JoinTransition,
    op: TransitionOp,
    chosen: { id: string; added: EditTransitions } | undefined,
    sound: JoinTransition["sound"]
): JoinTransition {
    const own = chosen ? lookOf(chosen.added, chosen.id) : undefined;
    const newLook = chosen !== undefined && chosen.id !== lookIdOf(join);
    const ms = op.ms ?? (newLook && own && own.ms > 0 ? Math.max(50, own.ms) : join.ms);
    const id = chosen?.id ?? lookIdOf(join);
    return transitionSchema.parse({ look: id, kind: kindOfLook(id), ms, ...(sound ? { sound } : {}) });
}

function transitionsAfter(project: FxProject, op: TransitionOp): EditTransitions {
    const current = transitionsSchema.parse(project.transitions ?? {});
    const asked = op.look ?? (op.kind && op.kind !== "default" ? lookOfKind(op.kind) : undefined);
    const chosen = asked === undefined ? undefined : namedLook(current, asked);
    const base = chosen?.added ?? current;

    if (op.clip === undefined) {
        if (op.kind === "default") {
            throw new RangeError('kind "default" names a join\'s own transition; give clip too');
        }

        const sound = (op.sound ?? current.default.sound) === "cut" ? "cut" : undefined;
        return keptLooks({ ...base, default: changedJoin(current.default, op, chosen, sound) });
    }

    const { [op.clip]: own, ...others } = current.joins ?? {};
    // A key whose clip is gone or first now can still be dropped, so a stale one never sticks.
    const dropsStaleKey = op.kind === "default" && own !== undefined;
    const after = project.clips.filter((clip) => clip.toUs > clip.fromUs).slice(1);

    if (!dropsStaleKey && !after.some((clip) => clip.id === op.clip)) {
        const known = after.map((clip) => clip.id).join(", ") || "none (the edit is one piece)";
        throw new Error(`clip ${op.clip} starts no join; a transition goes on the pieces after the first: ${known}`);
    }

    if (op.kind === "default") {
        const { joins: _all, ...rest } = base;
        return keptLooks(Object.keys(others).length ? { ...rest, joins: others } : rest);
    }

    const changed = changedJoin(own ?? current.default, op, chosen, op.sound ?? own?.sound);
    return keptLooks({ ...base, joins: { ...others, [op.clip]: changed } });
}

/** One fx op on an edit; project.ts's applyOp sends these here. */
export function applyFxOp<P extends FxProject>(project: P, op: FxOp): P {
    switch (op.op) {
        case "transition":
            return { ...project, transitions: transitionsAfter(project, op) };
        case "lens": {
            const items = project.lens?.items ?? [];

            // A Movie made by movies.demo() applies ops it never parsed, so the id's form is checked here too; a lens
            // loaded from an older edit keeps whatever id it has.
            if (op.id !== undefined && !NEW_LENS_ID.test(op.id)) {
                throw new RangeError(`a lens id is 1 to 40 letters, digits, _ or -, not "${op.id}"`);
            }

            if (op.id !== undefined && items.some((lens) => lens.id === op.id)) {
                throw new Error(`a lens ${op.id} exists already; lenses: ${items.map((lens) => lens.id).join(", ")}`);
            }

            const range = lensRange(project, timeToUs(op.from), timeToUs(op.to));
            const lens = lensItemSchema.parse({
                id: op.id ?? recordingItemId("l"),
                ...range,
                ...(op.radius === undefined ? {} : { radius: op.radius }),
                ...(op.magnification === undefined ? {} : { magnification: op.magnification }),
                follow: op.follow ?? op.at === undefined,
                ...(op.at ? { x: op.at.x, y: op.at.y } : {}),
                ...(op.ring ? { ring: op.ring.toUpperCase() } : {}),
            });
            return { ...project, lens: { items: [...items, lens] } };
        }
        case "setLens": {
            const items = project.lens?.items ?? [];
            const found = items.find((lens) => lens.id === op.id);

            if (!found) {
                throw new Error(`no lens ${op.id}; lenses: ${items.map((lens) => lens.id).join(", ") || "none"}`);
            }

            const range = lensRange(
                project,
                op.from === undefined ? found.startUs : timeToUs(op.from),
                op.to === undefined ? found.endUs : timeToUs(op.to)
            );
            const changed = lensItemSchema.parse({
                ...found,
                ...range,
                ...(op.radius === undefined ? {} : { radius: op.radius }),
                ...(op.magnification === undefined ? {} : { magnification: op.magnification }),
                ...(op.at ? { x: op.at.x, y: op.at.y, follow: false } : {}),
                ...(op.follow === undefined ? {} : { follow: op.follow }),
                ...(op.ring ? { ring: op.ring.toUpperCase() } : {}),
            });
            return { ...project, lens: { items: items.map((lens) => (lens.id === op.id ? changed : lens)) } };
        }
        case "unlens": {
            const items = project.lens?.items ?? [];

            if (!items.some((lens) => lens.id === op.id)) {
                throw new Error(`no lens ${op.id}; lenses: ${items.map((lens) => lens.id).join(", ") || "none"}`);
            }

            const rest = items.filter((lens) => lens.id !== op.id);

            if (rest.length > 0) {
                return { ...project, lens: { items: rest } };
            }

            return { ...project, lens: undefined };
        }
        case "tilt": {
            const { op: _op, enabled, ...change } = op;

            if (enabled === false) {
                return { ...project, tilt: undefined };
            }

            return { ...project, tilt: tiltSchema.parse({ ...project.tilt, ...change }) };
        }
    }
}
