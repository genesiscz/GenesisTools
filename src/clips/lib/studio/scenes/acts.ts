import type { Mood } from "../paint/figures";
import { clamp01, jolt, mixed, spring } from "../paint/motion";
import { soft } from "./clock";
import type { Act, ActName } from "./data";
import type { Arms } from "./limbs";

/** Where somebody is, in the world. */
export interface Where {
    x: number;
    y: number;
    depth: number;
    scale: number;
    /** 1: his feet are at y. 0: his middle is. */
    stands: number;
    /** 1: he goes up and down with the water. */
    floats: number;
    behind: boolean;
    /** The name of the spot, while he is at one. */
    spot: string | null;
}

/** Everything of an actor at one moment. */
export interface State extends Where {
    size: number;
    wide: number;
    high: number;
    turn: number;
    fade: number;
    mood: Mood;
    arms: Arms;
    facing: 1 | -1;
    walked: number | null;
    melt: number;
    shine: number;
    strain: number;
    grown: number;
    shut: boolean;
    lookAt: string | null;
    /** 0..1: he is vapor and no water any more. */
    vapor: number;
    /** He is so many pieces, and how far they are apart (0..1). */
    pieces: number;
    apart: number;
    beam: { to: string | null; share: number; scatter: number; spread: number };
}

/** One act with its moments in seconds. */
export interface TimedAct extends Act {
    from: number;
    until: number;
}

export interface Doing {
    act: TimedAct;
    /** Seconds since it began, and 0..1 of it. */
    since: number;
    share: number;
    /** Where its `to` is now, seen from him. */
    target: Where | null;
    /** The way there when the place has one. */
    way: ReadonlyArray<{ x: number; y: number }> | null;
}

export interface ActRule {
    /** For the writer. */
    says: string;
    seconds: number;
    /** What it cannot do without. */
    needs?: "to";
    /** He leaves his place, so nobody carries him any more. */
    moves?: true;
    sound?: { name: "pop" | "thud" | "whoosh" | "burst"; loud: number; at: "start" | "end" };
    change(state: State, doing: Doing): void;
}

function moved(state: State, target: Where, share: number): void {
    state.x = mixed(state.x, target.x, share);
    state.y = mixed(state.y, target.y, share);
    state.depth = mixed(state.depth, target.depth, share);
    state.scale = mixed(state.scale, target.scale, share);
    state.stands = mixed(state.stands, target.stands, share);
    state.floats = mixed(state.floats, target.floats, share);
    // He goes behind the edge of the water only when he is near it, so that he falls in front of a cloud.
    state.behind = share < 0.55 ? state.behind : target.behind;
    state.spot = share < 1 ? null : target.spot;
}

/** A point on a way of several corners, by its share of the length. */
function alongWay(way: ReadonlyArray<{ x: number; y: number }>, share: number): { x: number; y: number } {
    const parts = way
        .slice(1)
        .map((point, index) => Math.hypot(point.x - (way[index]?.x ?? 0), point.y - (way[index]?.y ?? 0)));
    let left = parts.reduce((sum, part) => sum + part, 0) * share;

    for (const [index, part] of parts.entries()) {
        const [from, to] = [way[index], way[index + 1]];

        if (from && to && (left <= part || index === parts.length - 1)) {
            const own = part > 0 ? Math.min(1, left / part) : 1;
            return { x: mixed(from.x, to.x, own), y: mixed(from.y, to.y, own) };
        }

        left -= part;
    }

    return way[0] ?? { x: 0, y: 0 };
}

const turnTo = (state: State, target: Where) => {
    if (Math.abs(target.x - state.x) > 20) {
        state.facing = target.x > state.x ? 1 : -1;
    }
};

/** What each act does to an actor. A new act is a name in data.ts and an entry here. */
export const ACTS: Readonly<Record<ActName, ActRule>> = {
    appear: {
        says: "pops up at his spot; before it he is not there",
        seconds: 0.6,
        sound: { name: "pop", loud: 0.6, at: "start" },
        change: (state, { since }) => {
            const enter = spring(since + 0.03, { hz: 2.3, damp: 0.42 });
            state.size *= Math.max(0.001, enter);
        },
    },
    leave: {
        says: "shrinks and is gone",
        seconds: 0.45,
        change: (state, { share }) => {
            state.size *= Math.max(0.001, 1 - soft(share, 0, 1));
            state.fade = share >= 1 ? 0 : state.fade;
        },
    },
    go: {
        says: "goes, swims or floats to a spot or to another actor; on a river he follows its bends",
        seconds: 1.4,
        needs: "to",
        moves: true,
        change: (state, { share, target, way }) => {
            if (!target) {
                return;
            }

            const from = { x: state.x, y: state.y };
            turnTo(state, target);
            const done = soft(share, 0, 1);
            moved(state, target, done);

            if (way) {
                Object.assign(state, alongWay([from, ...way, target], done));
            }

            if (share < 1) {
                state.walked = Math.hypot(state.x - from.x, state.y - from.y);
                state.turn += state.stands > 0.5 ? 0 : 0.1 * state.facing * Math.sin(share * Math.PI);
            }
        },
    },
    fall: {
        says: "falls to a spot, faster and faster, and lands with a bounce or a splash",
        seconds: 0.75,
        needs: "to",
        moves: true,
        sound: { name: "thud", loud: 0.7, at: "end" },
        change: (state, { share, since, act, target }) => {
            if (!target) {
                return;
            }

            const [x, y] = [state.x, state.y];
            moved(state, target, share >= 1 ? 1 : share ** 2);
            state.x = mixed(x, target.x, share);
            state.y = mixed(y, target.y, share ** 2);
            const after = jolt(since - (act.until - act.from), { hz: 2.6, damp: 0.24 });
            state.high *= (share < 1 ? 1 + 0.16 * share : 1) - 0.2 * after;
            state.wide *= (share < 1 ? 1 - 0.1 * share : 1) + 0.18 * after;

            if (share < 1) {
                state.arms = "up";
                state.mood = "scared";
            }
        },
    },
    rise: {
        says: "floats up (or a layer grows up) to a spot, slowly",
        seconds: 2,
        needs: "to",
        moves: true,
        change: (state, { share, target }) => {
            if (!target) {
                return;
            }

            moved(state, target, soft(share, 0, 1));
            state.x += Math.sin(share * Math.PI * 3) * 26 * (1 - share) * (state.stands > 0.5 ? 0 : 1);
        },
    },
    evaporate: {
        says: "becomes pale vapor and rises to a spot or into a cloud",
        seconds: 2.2,
        needs: "to",
        moves: true,
        sound: { name: "whoosh", loud: 0.4, at: "start" },
        change: (state, { share, target }) => {
            if (!target) {
                return;
            }

            state.vapor = soft(share, 0, 0.3);
            const [x, y] = [state.x, state.y];
            moved(state, target, soft(share, 0.12, 1));
            state.behind = false;
            state.x = mixed(x, target.x, soft(share, 0.2, 1)) + Math.sin(share * Math.PI * 4) * 34 * (1 - share);
            state.y = mixed(y, target.y, soft(share, 0.1, 1));
            state.size *= 1 - 0.25 * state.vapor;
            state.arms = "wide";
            state.mood = "happy";
        },
    },
    carry: {
        says: "takes another actor on his back and keeps him there, also while he goes",
        seconds: 0.5,
        needs: "to",
        sound: { name: "pop", loud: 0.5, at: "start" },
        change: (state, { since }) => {
            state.arms = "hold";
            state.high *= 1 - 0.1 * jolt(since - 0.35, { hz: 2.4, damp: 0.25 });
        },
    },
    "let-go": {
        says: "puts down whom he carries, where he is now",
        seconds: 0.3,
        change: (state) => {
            state.arms = "rest";
        },
    },
    push: {
        says: "leans against another actor and moves him a little away",
        seconds: 1.4,
        needs: "to",
        sound: { name: "whoosh", loud: 0.4, at: "start" },
        change: (state, { share, target, since }) => {
            if (!target) {
                return;
            }

            turnTo(state, target);
            const work = Math.sin(Math.PI * clamp01(share));
            state.x += state.facing * (60 * soft(share, 0, 0.3) + 130 * soft(share, 0.25, 1));
            state.turn += state.facing * 0.14 * work;
            state.arms = "push";
            state.strain = work;
            state.mood = share < 1 ? "strain" : "happy";
            state.walked = share < 1 ? since * 200 : null;
        },
    },
    reach: {
        says: "jumps after another actor or a spot with his arms up, does not get there and falls back: he has to stay behind",
        seconds: 1.8,
        needs: "to",
        change: (state, { share, target }) => {
            if (target) {
                turnTo(state, target);
            }

            const hop = Math.abs(Math.sin(share * Math.PI * 3)) * (1 - 0.35 * share);
            state.y -= share < 1 ? 105 * hop : 0;
            state.high *= 1 + 0.1 * (hop - 0.4) * (share < 1 ? 1 : 0);
            state.arms = share < 1 ? "up" : "hang";
            state.mood = share < 0.75 ? "strain" : "sad";
        },
    },
    melt: {
        says: "gets lower and lies there as a puddle at last",
        seconds: 2.4,
        change: (state, { share }) => {
            state.melt = soft(share, 0, 1);
            state.mood = "scared";
        },
    },
    crumble: {
        says: "small pieces break off and fall down, and he gets a little smaller",
        seconds: 2,
        sound: { name: "burst", loud: 0.5, at: "start" },
        change: (state, { share, since }) => {
            state.size *= 1 - 0.24 * soft(share, 0, 1);
            state.x += share < 1 ? 5 * Math.sin(since * 46) * Math.sin(Math.PI * share) : 0;
            state.mood = share < 1 ? "scared" : "sad";
        },
    },
    split: {
        says: "breaks into `by` equal pieces (2 to 12) that move apart",
        seconds: 0.7,
        sound: { name: "burst", loud: 0.9, at: "start" },
        change: (state, { act, since }) => {
            state.pieces = Math.round(Math.min(12, Math.max(2, act.by ?? 4)));
            state.apart = spring(since, { hz: 1.5, damp: 0.5 });
        },
    },
    join: {
        says: "his pieces come together again",
        seconds: 0.8,
        sound: { name: "pop", loud: 0.7, at: "end" },
        change: (state, { share, since, act }) => {
            state.apart *= 1 - soft(share, 0, 1);
            state.pieces = share >= 1 ? 1 : state.pieces;
            state.size *= 1 + 0.12 * jolt(since - (act.until - act.from), { hz: 2.4, damp: 0.25 });
        },
    },
    grow: {
        says: "gets `by` times as large (1.6 without it); a glass builds up its layer",
        seconds: 1,
        sound: { name: "pop", loud: 0.5, at: "start" },
        change: (state, { act, share, since }) => {
            const enter = share >= 1 && since > 2 ? 1 : spring(since, { hz: 1.4, damp: 0.5 });
            state.size *= mixed(1, act.by ?? (state.grown < 1 ? 1 : 1.6), enter);
            state.grown = soft(share, 0, 1);
        },
    },
    shrink: {
        says: "gets `by` times as large (0.5 without it)",
        seconds: 1,
        change: (state, { act, share }) => {
            state.size *= mixed(1, act.by ?? 0.5, soft(share, 0, 1));
        },
    },
    heavy: {
        says: "gets heavy: he sinks a little, sweats and works hard; a cloud gets dark",
        seconds: 1,
        sound: { name: "thud", loud: 0.6, at: "start" },
        change: (state, { share, since }) => {
            const load = soft(share, 0, 1);
            state.strain = load;
            state.y += 46 * load * (1 - state.stands);
            state.high *= 1 - 0.1 * load + 0.015 * Math.sin(since * 14) * load;
            state.wide *= 1 + 0.08 * load;
            state.mood = "strain";
        },
    },
    rain: {
        says: "a cloud gets dark and rains down",
        seconds: 1,
        change: (state, { share }) => {
            state.strain = Math.max(state.strain, 0.75 * soft(share, 0, 1));
        },
    },
    shine: {
        says: "the sun shines strongly, with `to` onto a spot or an actor; a ray goes to its `to`",
        seconds: 1.2,
        change: (state, { act, share }) => {
            state.shine = soft(share, 0, 0.6);
            state.beam = { ...state.beam, to: act.to ?? null, share: soft(share, 0, 1) };
        },
    },
    scatter: {
        says: "only a ray: at its end it is thrown into `by` directions",
        seconds: 0.9,
        sound: { name: "burst", loud: 0.6, at: "start" },
        change: (state, { act, since }) => {
            state.beam = { ...state.beam, scatter: act.by ?? 6, spread: spring(since, { hz: 1.3, damp: 0.7 }) };
        },
    },
    look: {
        says: "looks at a spot or another actor from now on",
        seconds: 0.3,
        needs: "to",
        change: (state, { act, target }) => {
            state.lookAt = act.to ?? null;

            if (target) {
                turnTo(state, target);
            }
        },
    },
    surprise: {
        says: "jumps with wide eyes",
        seconds: 1.3,
        sound: { name: "pop", loud: 0.7, at: "start" },
        change: (state, { share, since }) => {
            state.y -= 60 * Math.max(0, jolt(since, { hz: 1.7, damp: 0.3 }));
            state.high *= 1 + 0.1 * jolt(since, { hz: 2.6, damp: 0.25 });
            state.mood = share < 1 ? "scared" : state.mood;
            state.arms = share < 1 ? "up" : state.arms;
        },
    },
    cheer: {
        says: "hops and throws up his arms",
        seconds: 1.8,
        change: (state, { share, since }) => {
            state.y -= share < 1 ? 48 * Math.abs(Math.sin(since * 6)) * (1 - share * 0.5) : 0;
            state.arms = share < 1 ? "up" : "rest";
            state.mood = "happy";
        },
    },
    sad: {
        says: "is sad from now on",
        seconds: 0.5,
        change: (state, { share }) => {
            state.mood = "sad";
            state.arms = "hang";
            state.high *= 1 - 0.05 * soft(share, 0, 1);
        },
    },
    sleep: {
        says: "shuts his eyes from now on",
        seconds: 0.5,
        change: (state) => {
            state.shut = true;
            state.mood = "calm";
            state.arms = "hang";
        },
    },
    wave: {
        says: "waves with one hand",
        seconds: 1.8,
        change: (state, { share }) => {
            state.arms = share < 1 ? "wave" : state.arms;
        },
    },
    shake: {
        says: "shakes himself: no, it does not work",
        seconds: 0.9,
        change: (state, { share, since }) => {
            state.x += share < 1 ? 20 * Math.sin(since * 26) * (1 - share) : 0;
            state.mood = share < 1 ? "strain" : state.mood;
        },
    },
    spin: {
        says: "turns around once",
        seconds: 0.9,
        sound: { name: "whoosh", loud: 0.4, at: "start" },
        change: (state, { share }) => {
            state.turn += soft(share, 0, 1) * 2 * Math.PI;
        },
    },
};
