import { shownAudience } from "../audience/shown";
import { reopenProposals } from "../clip-proposals";
import { type ClipState, openClip, type Plan } from "../clip-state";
import { editWith } from "../clip-still";
import { EFFECTS } from "../director";
import type { EffectReport } from "../explain";
import type { ClipLook } from "../look";
import type { EffectParam, ParamValues } from "../params";
import type { Proposal } from "../proposals";
import { shownLook } from "../service/tune-handlers";
import { change, effectOf, explainClip, planAdd, planLook, planTune, planWhen, tryWhen } from "../tune";
import { choose, parseChoice } from "../variants";
import { playsAt } from "./clock";

const round = (value: number) => Math.round(value * 100) / 100;

/** A control of an effect as an agent reads it: its value now, and what it takes. */
export interface Control {
    is: ParamValues[string];
    label: string;
    takes: string;
}

const UNITS = { percent: " (a share)", seconds: " s", times: " times", count: "" } as const;

function takes(param: EffectParam, proposal?: Proposal): string {
    switch (param.kind) {
        case "number":
            return `${param.min} to ${param.max}${UNITS[param.unit]}`;
        case "choice":
            return (proposal?.options?.[param.id] ?? param.options).map((option) => `"${option.id}"`).join(" | ");
        case "switch":
            return "true | false";
        case "text":
            return `a text of at most ${param.maxChars} letters`;
        case "lines":
            return "[{ fromSec, toSec, text }], only the lines that you write yourself; an empty text takes a line out";
        case "color":
            return '"#rrggbb"';
        case "place":
            return "{ x, y }, its middle in the finished picture, 0 to 1";
        case "box":
            return `{ x, y, width, height } of the ${param.of === "source" ? "stream's own" : "finished"} picture, 0 to 1`;
        case "span":
            return "{ fromSec, toSec } of the clip";
        case "look":
            return "a whole text look, as a style of the library has it";
    }
}

export function controlsOf(
    params: readonly EffectParam[],
    values: ParamValues,
    proposal?: Proposal
): Record<string, Control> {
    return Object.fromEntries(
        params.map((param) => [
            param.id,
            { is: values[param.id] ?? param.default, label: param.label, takes: takes(param, proposal) },
        ])
    );
}

const isEffect = (name: string) => EFFECTS.some((effect) => effect.id === name);

/** A proposal by its id, or the one of an effect that is named: in the clip before offered. */
function namedProposal(state: ClipState, name: string): Proposal {
    const known = state.file.proposals.filter((item) => item.state !== "dropped" && item.ops.length > 0);
    const own = known.filter((item) => item.effect === name);
    const taken = own.filter((item) => item.state === "accepted");
    const single = taken.length === 1 ? taken[0] : own.length === 1 ? own[0] : undefined;
    const found = known.find((item) => item.id === name) ?? single;

    if (found) {
        return found;
    }

    if (own.length > 1) {
        throw new Error(`${name} is here ${own.length} times: ${own.map((item) => item.id).join(", ")}`);
    }

    throw new Error(
        isEffect(name)
            ? `"${effectOf(name).title}" is not in this clip and not offered. why("${name}") says why; add("${name}", { at: 12 }) puts it in by hand`
            : `No effect ${name} here. In the clip or offered: ${known.map((item) => item.id).join(", ") || "none"}`
    );
}

const effectNamed = (state: ClipState, name: string) =>
    effectOf(isEffect(name) ? name : namedProposal(state, name).effect);

/** One effect of the clip with everything that can be set. */
export async function effectInfo(movie: string, name: string) {
    const state = await openClip(movie);
    const proposal = namedProposal(state, name);
    const effect = effectOf(proposal.effect);
    return {
        id: proposal.id,
        what: effect.title,
        about: effect.about,
        from: round(proposal.atSec),
        to: round(proposal.toSec),
        state: proposal.state === "accepted" ? "in the clip" : "offered",
        why: proposal.reason,
        ...(proposal.variants ? { versions: proposal.variants.map((item) => `${proposal.id}:${item.id}`) } : {}),
        set: controlsOf(effect.params ?? [], proposal.values ?? {}, proposal),
    };
}

const flat = (report: EffectReport) => ({
    effect: report.effect,
    what: report.title,
    came: report.came,
    why: report.why,
    ...(report.when ? { comes: report.when.say } : {}),
    ...(report.notByHand ? { notByHand: report.notByHand } : {}),
});

/** So many effects with one reason are one line: most of them simply find nothing in a clip. */
const SAME_REASON = 3;

/** Every effect in as few lines as say it: those that came, those with a reason of their own, and the rest by reason. */
function overview(reports: readonly EffectReport[]) {
    const byReason = Map.groupBy(
        reports.filter((report) => !report.came),
        (report) => report.why
    );
    const isShared = ({ why }: EffectReport) => (byReason.get(why)?.length ?? 0) >= SAME_REASON;
    const line = ({ effect, why }: EffectReport) => ({ effect, why });
    return {
        came: reports.filter((report) => report.came).map(line),
        not: reports.filter((report) => !report.came && !isShared(report)).map(line),
        others: [...byReason]
            .filter(([, group]) => group.length >= SAME_REASON)
            .map(([why, group]) => ({ why, effects: group.map((report) => report.effect).join(", ") })),
        /** What add() can put at a second that you choose. */
        byHand: reports
            .filter((report) => !report.notByHand)
            .map((report) => report.effect)
            .join(", "),
    };
}

const momentRow = (moment: EffectReport["moments"][number]) => ({
    from: round(moment.fromSec),
    to: round(moment.toSec),
    strong: round(moment.score),
    what: moment.say,
    came: moment.came,
    ...(moment.why ? { why: moment.why } : {}),
});

/** Every effect with the reason why it came or not; one of them with each moment that it looked at. */
export async function whyOf(movie: string, name?: string) {
    if (!name) {
        return overview(await explainClip(movie));
    }

    const { id } = effectNamed(await openClip(movie), name);
    const [report] = await explainClip(movie, id);
    return { ...flat(report), moments: report.moments.map(momentRow) };
}

/** When an effect comes by itself, with other numbers when they are given. Nothing is written. */
export async function whenIs(movie: string, name: string, values: ParamValues = {}) {
    const state = await openClip(movie);
    const effect = effectNamed(state, name);

    const { when, moments } = tryWhen(state, effect.id, values);
    return {
        effect: effect.id,
        comes: when.say,
        set: controlsOf(when.params, when.values),
        moments: moments.map(momentRow),
    };
}

/** The big switches of the clip: what each one is, what it takes, and why something is not possible. */
export async function lookIs(movie: string) {
    const state = await openClip(movie);
    const { level, levels } = shownAudience(state);
    const audience = { value: level, options: levels.map(({ id }) => ({ id, blocked: null })) };
    return Object.fromEntries(
        Object.entries({ ...shownLook(state.look, state), audience }).map(([part, { value, options }]) => {
            const blocked = options.flatMap((option) => (option.blocked ? [`${option.id}: ${option.blocked}`] : []));
            return [
                part,
                {
                    is: value,
                    takes: options.filter((option) => !option.blocked).map((option) => option.id),
                    ...(blocked.length > 0 ? { not: blocked } : {}),
                },
            ];
        })
    );
}

const MOST_TRIES = 120;
const MOST_RANGES = 4;

/** Where an effect can stand, the nearest places first: whoever is refused at one second tries the next one blindly. */
function roomFor(state: ClipState, effect: string, values: ParamValues, wanted: number): string | null {
    const lengthSec = state.edit.source.durationUs / 1e6;
    const step = Math.max(0.5, lengthSec / MOST_TRIES);
    const ranges: Array<{ from: number; to: number }> = [];

    for (let sec = 0; sec < lengthSec; sec += step) {
        const stands = playsAt(state.edit, sec) !== null && canStand(state, effect, values, sec);
        const last = ranges.at(-1);

        if (stands && last && sec - last.to < step * 1.5) {
            last.to = sec;
        } else if (stands) {
            ranges.push({ from: sec, to: sec });
        }
    }

    const away = ({ from, to }: { from: number; to: number }) => Math.max(0, from - wanted, wanted - to);
    const near = ranges.sort((a, b) => away(a) - away(b)).slice(0, MOST_RANGES);
    return near.length > 0 ? near.map(({ from, to }) => `${round(from)} to ${round(to)} s`).join(", ") : null;
}

function canStand(state: ClipState, effect: string, values: ParamValues, sec: number): boolean {
    try {
        planAdd(state, effect, sec, values);
        return true;
    } catch {
        return false;
    }
}

/** A change by the controls: it can be shown first, and it is one step of the undo. */
export interface TuningChange {
    did: string;
    plan: (state: ClipState) => Plan;
}

export const tuning = {
    set: (name: string, values: ParamValues, replace = false): TuningChange => ({
        did: `set ${Object.keys(values).join(", ")} of ${name}`,
        plan: (state) => planTune(state, namedProposal(state, name).id, values, { replace }),
    }),
    reset: (name: string): TuningChange => ({
        // To put it back as the director made it is what a reset means, so it needs no second word.
        did: `put ${name} back as the director made it`,
        plan: (state) => planTune(state, namedProposal(state, name).id, {}, { replace: true, reset: true }),
    }),
    add: (effect: string, at: number, values: ParamValues): TuningChange => ({
        did: `added ${effect} at ${at} s`,
        plan: (state) => {
            try {
                return planAdd(state, effect, at, values);
            } catch (error) {
                const free = roomFor(state, effect, values, at);
                throw free && error instanceof Error
                    ? new Error(`${error.message.replace(/\.$/, "")}. It can stand at ${free}`)
                    : error;
            }
        },
    }),
    look: (look: Partial<ClipLook>): TuningChange => ({
        did: `set ${Object.entries(look)
            .map(([part, value]) => `${part} to ${value}`)
            .join(", ")}`,
        plan: (state) => planLook(state, look),
    }),
    when: (name: string, values: ParamValues): TuningChange => ({
        did: `changed when ${name} comes`,
        plan: (state) => planWhen(state, effectNamed(state, name).id, values),
    }),
    /** Effects that would go out; `takeOut` is what writes it. */
    remove: (names: readonly string[]): TuningChange => ({
        did: `took ${names.join(", ")} out`,
        plan: (state) => ({
            remove: names.map((name) => namedProposal(state, name)),
            add: [],
            file: state.file,
            say: "",
        }),
    }),
    /** Offered effects as they would stand in the clip; `acceptProposals` is what writes them. */
    take: (names: readonly string[]): TuningChange => ({
        did: `took ${names.join(", ")}`,
        plan: (state) => {
            const add = names.map((name) => {
                const known = state.file.proposals.some((item) => item.id === name);
                const { id, variant } = known ? { id: name, variant: null } : parseChoice(name);
                return choose(namedProposal(state, id), variant);
            });
            return { remove: [], add, file: state.file, say: "" };
        },
    }),
};

export const previewOf =
    (movie: string, { plan }: TuningChange) =>
    async () => {
        const state = await openClip(movie);
        return editWith(state, plan(state));
    };

export const writeTuning =
    (movie: string, { plan }: TuningChange) =>
    async () =>
        (await change(movie, plan)).warnings;

/** Takes effects out of the clip. They are offered again; one that was put in by hand is gone. */
export async function takeOut(movie: string, names: readonly string[]): Promise<string[]> {
    const state = await openClip(movie);
    const found = names.map((name) => namedProposal(state, name));
    const open = found.find((item) => item.state !== "accepted");

    if (open) {
        throw new Error(`${open.id} is only offered, so there is nothing to take out`);
    }

    const ids = found.map((item) => item.id);
    return (await reopenProposals(movie, ids)).warnings;
}

/** Where an effect stands, for a look at it. */
export async function spanOf(movie: string, name: string): Promise<{ from: number; to: number }> {
    const { atSec, toSec } = namedProposal(await openClip(movie), name);
    return { from: Math.max(0, round(atSec - 0.5)), to: round(toSec + 0.5) };
}
