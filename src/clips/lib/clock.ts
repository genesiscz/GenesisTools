import { timeToUs } from "@genesiscz/utils/recording-editor/plan";
import { applyOp, type EditOp, type EditProject } from "@genesiscz/utils/recording-editor/project";
import { z } from "zod";
import type { Proposal } from "./proposals";

/**
 * What plays, and how fast. A cut, a freeze and a replay change it, and none of them leaves an item that could be taken
 * out by its name. So each change remembers what played before it, and to take one out the later ones are made again.
 */

const partSchema = z.object({ fromUs: z.number(), toUs: z.number(), speed: z.number() });
export const clockStepSchema = z.object({
    /** The proposal that changed it. */
    id: z.string(),
    before: z.array(partSchema),
    after: z.array(partSchema),
    ops: z.array(z.unknown()),
});
export type ClockStep = z.infer<typeof clockStepSchema>;
type Part = z.infer<typeof partSchema>;

const CLOCK_OPS: ReadonlySet<EditOp["op"]> = new Set(["speed", "cut", "keep"]);
export const isClock = (op: EditOp) => CLOCK_OPS.has(op.op);
const clockOf = (proposal: Pick<Proposal, "ops">) => proposal.ops.filter(isClock);

const partsOf = (edit: EditProject): Part[] => edit.clips.map(({ fromUs, toUs, speed }) => ({ fromUs, toUs, speed }));
/** The editor moves a cut to the next frame when it saves, so a few milliseconds are no change. */
const NEAR_US = 40_000;
const samePart = (a: Part, b: Part) =>
    Math.abs(a.fromUs - b.fromUs) < NEAR_US &&
    Math.abs(a.toUs - b.toUs) < NEAR_US &&
    Math.abs(a.speed - b.speed) < 0.001;
const same = (a: readonly Part[], b: readonly Part[]) =>
    a.length === b.length && a.every((part, index) => samePart(part, b[index]));

const after = (edit: EditProject, ops: readonly EditOp[]) => ops.reduce((now, op) => applyOp(now, op), edit);
const playing = (edit: EditProject, parts: readonly Part[]): EditProject =>
    after(edit, [{ op: "reset", clips: [...parts] }]);

/** The operations that a step made. They were checked when the proposal was. */
const opsOf = (step: ClockStep) => step.ops as EditOp[];

/**
 * The operations that take proposals out of what plays. The steps that came later are made again on what is left.
 * Empty when none of them changed it, or when nobody remembers what played before.
 */
export function withoutClock(remove: readonly Proposal[], steps: readonly ClockStep[], edit: EditProject): EditOp[] {
    const gone = new Set(remove.filter((proposal) => clockOf(proposal).length > 0).map((proposal) => proposal.id));
    const first = steps.findIndex((step) => gone.has(step.id));

    if (first < 0) {
        return [];
    }

    if (!same(steps.at(-1)?.after ?? [], partsOf(edit))) {
        throw new Error(
            "The cuts of this clip were changed in the editor since then, so this one cannot be taken out by itself. Undo in the editor first."
        );
    }

    const later = steps.slice(first).filter((step) => !gone.has(step.id));
    return [{ op: "reset", clips: steps[first].before }, ...later.flatMap(opsOf)];
}

interface Range {
    fromUs: number;
    toUs: number;
}

const isRange = ({ fromUs, toUs }: Range) => toUs - fromUs >= NEAR_US;

/** What is left of ranges when others are taken out of them. */
const minus = (ranges: readonly Range[], others: readonly Range[]): Range[] =>
    others.reduce<Range[]>(
        (left, { fromUs, toUs }) =>
            left.flatMap((range) =>
                [
                    { fromUs: range.fromUs, toUs: Math.min(range.toUs, fromUs) },
                    { fromUs: Math.max(range.fromUs, toUs), toUs: range.toUs },
                ].filter(isRange)
            ),
        [...ranges]
    );

/** The seconds of the movie that nothing plays, also before the first part and after the last one. */
const holesOf = (parts: readonly Part[], lengthUs: number): Range[] => minus([{ fromUs: 0, toUs: lengthUs }], parts);

const cutOut = (parts: readonly Part[], range: Range): Part[] =>
    parts.flatMap((part) => minus([part], [range]).map((left) => ({ ...left, speed: part.speed })));

/** Lets a hole play again; parts that play there already stay as they are. */
function filled(parts: readonly Part[], { fromUs, toUs }: Range, lengthUs: number): Part[] {
    if (!holesOf(parts, lengthUs).some((hole) => hole.fromUs - fromUs < NEAR_US && toUs - hole.toUs < NEAR_US)) {
        return [...parts];
    }

    const left = parts.findLastIndex((part) => Math.abs(part.toUs - fromUs) < NEAR_US);
    const right = parts.findIndex((part) => Math.abs(part.fromUs - toUs) < NEAR_US);

    if (left >= 0 && right >= 0 && parts[left].speed === parts[right].speed) {
        const whole = { ...parts[left], toUs: parts[right].toUs };
        return parts.flatMap((part, index) => (index === left ? [whole] : index === right ? [] : [part]));
    }

    return parts.map((part, index) =>
        index === left ? { ...part, toUs } : index === right && left < 0 ? { ...part, fromUs } : part
    );
}

/**
 * The steps under a clip that somebody cut beside them: a person in the editor, or an answer that was lost while its cut
 * stayed in the movie. What only he changed is brought under every step, so each effect can still be taken out by itself.
 */
export function clockUnder(steps: readonly ClockStep[], edit: EditProject): ClockStep[] {
    const now = partsOf(edit);
    const last = steps.at(-1)?.after;

    if (!last || same(last, now)) {
        return [...steps];
    }

    const lengthUs = edit.source.durationUs;
    const [then, is] = [holesOf(last, lengthUs), holesOf(now, lengthUs)];
    const moved = (parts: readonly Part[]) =>
        minus(then, is).reduce(
            (left, range) => filled(left, range, lengthUs),
            minus(is, then).reduce(cutOut, [...parts])
        );
    const under = steps.map((step) => ({ ...step, before: moved(step.before), after: moved(step.after) }));
    return same(under.at(-1)?.after ?? [], now) ? under : [...steps];
}

interface EffectCut extends Range {
    /** The accepted proposal that took it out. */
    id: string;
}

/** What does not play in a clip, by who took it out: an accepted effect, or nobody that the list knows, so the person. */
export function cutsOf(
    { steps, accepted }: { steps: readonly ClockStep[]; accepted: readonly Proposal[] },
    edit: EditProject
): { effects: EffectCut[]; own: Range[] } {
    const lengthUs = edit.source.durationUs;
    const holes = holesOf(partsOf(edit), lengthUs);
    const known = new Set(steps.map((step) => step.id));
    const ofSteps = steps.flatMap(({ id, before, after: then }) =>
        minus(holesOf(then, lengthUs), holesOf(before, lengthUs)).map((range) => ({ id, ...range }))
    );
    // A clip of before the steps were remembered: the operations say what the effect took out.
    const ofOps = accepted
        .filter((proposal) => !known.has(proposal.id))
        .flatMap(({ id, ops }) =>
            ops.flatMap((op) =>
                op.op === "cut" ? [{ id, fromUs: timeToUs(op.from) - NEAR_US, toUs: timeToUs(op.to) + NEAR_US }] : []
            )
        );
    const claimed = [...ofSteps, ...ofOps];
    // Only what is still out: a person can have brought a part of it back.
    const effects = claimed.flatMap(({ id, ...range }) =>
        minus([range], minus([range], holes)).map((part) => ({ id, ...part }))
    );
    return { effects, own: minus(holes, claimed) };
}

/**
 * The steps after the ends of the clip moved. What played before each step is brought to the new ends, so a step can
 * still be taken out by itself. A cut inside the clip is no matter of the ends.
 */
export function clockAfterTrim(steps: readonly ClockStep[], before: EditProject, after: EditProject): ClockStep[] {
    const starts = (edit: EditProject) => Math.min(...edit.clips.map((part) => part.fromUs));
    const ends = (edit: EditProject) => Math.max(...edit.clips.map((part) => part.toUs));
    const [oldStart, start, oldEnd, end] = [starts(before), starts(after), ends(before), ends(after)];
    const startMoved = Math.abs(start - oldStart) >= NEAR_US;
    const endMoved = Math.abs(end - oldEnd) >= NEAR_US;
    const moved = (parts: readonly Part[]) => {
        // Only the outermost part goes on to a new end: a short one can have a neighbour as near to the old end.
        const head = Math.min(...parts.map((part) => part.fromUs));
        const tail = Math.max(...parts.map((part) => part.toUs));
        return parts.flatMap((part) => {
            // The part that reached an old end goes on to the new one; every part stops at the new ends.
            const fromUs = startMoved
                ? part.fromUs === head && part.fromUs - oldStart < NEAR_US
                    ? start
                    : Math.max(part.fromUs, start)
                : part.fromUs;
            const toUs = endMoved
                ? part.toUs === tail && oldEnd - part.toUs < NEAR_US
                    ? end
                    : Math.min(part.toUs, end)
                : part.toUs;
            return toUs - fromUs < NEAR_US ? [] : [{ ...part, fromUs, toUs }];
        });
    };

    return steps.map((step) => ({ ...step, before: moved(step.before), after: moved(step.after) }));
}

/** The steps after a change: without the ones that went out, and with the ones that came. */
export function clockAfter({
    steps,
    remove,
    add,
    edit,
}: {
    steps: readonly ClockStep[];
    remove: readonly Proposal[];
    add: readonly Proposal[];
    /** Before the change. */
    edit: EditProject;
}): ClockStep[] {
    const gone = new Set(remove.map((proposal) => proposal.id));
    const kept = steps.filter((step) => !gone.has(step.id));
    const fresh = add.flatMap((proposal) => {
        const ops = clockOf(proposal);
        return ops.length > 0 ? [{ id: proposal.id, ops }] : [];
    });

    if (kept.length === steps.length && fresh.length === 0) {
        return [...steps];
    }

    let now = steps.length > 0 && kept.length < steps.length ? playing(edit, steps[0].before) : edit;
    const again = kept.length < steps.length ? kept : [];
    const made = [...again.map((step) => ({ id: step.id, ops: opsOf(step) })), ...fresh].map(
        ({ id, ops }): ClockStep => {
            const before = partsOf(now);
            now = after(now, ops);
            return { id, ops, before, after: partsOf(now) };
        }
    );
    return [...(again.length > 0 ? [] : kept), ...made];
}
