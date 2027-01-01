import { blinks, chance, jolt, mixed } from "../paint/motion";
import type { Actor, Pose } from "./actor";
import { ACTORS } from "./actors";
import { ACTS, type State, type TimedAct, type Where } from "./acts";
import { type Clock, secondOf, soft } from "./clock";
import type { SceneActor } from "./data";
import type { Place } from "./place";
import { type Seen, seenAt } from "./seen";
import type { Point, Size, View } from "./view";

/** Works out where everybody is and what he does at any moment. Nothing is kept between two pictures. */

export interface Member {
    role: SceneActor;
    actor: Actor;
    /** Which one of a crowd, and his place in it while it floats and while it stands. */
    index: number;
    places: { loose: Point; heap: Point; size: number };
    seed: number;
}

interface Ride {
    carrier: string;
    from: number;
    until: number;
}

/** Those of a crowd do the same a moment after each other. */
const STAGGER_SEC = 0.07;
/** He follows a carrier who follows a carrier; more than that is a circle. */
const DEEPEST = 4;
const RIDE_UP_SEC = 0.45;

/** A crowd on the ground is a heap, one in the air or in the water is a loose cloud. */
function crowd({ body }: Actor, count: number): Member["places"][] {
    if (count === 1) {
        return [{ loose: { x: 0, y: 0 }, heap: { x: 0, y: 0 }, size: 1 }];
    }

    const [wide, tall] = [body.right - body.left, body.bottom - body.top];
    const places: Point[] = [];
    const foot = count <= 3 ? count : Math.ceil((Math.sqrt(8 * count + 1) - 1) / 2);

    for (let row = 0; places.length < count; row++) {
        const inRow = Math.max(1, foot - row);

        for (let index = 0; index < inRow && places.length < count; index++) {
            places.push({ x: (index - (inRow - 1) / 2) * wide * 0.82, y: -row * tall * 0.72 });
        }
    }

    return places.map((heap, index) => {
        // The angle of a sunflower spreads them evenly, whatever their number is.
        const far = Math.sqrt(index + 0.3) * Math.hypot(wide, tall) * 0.6;
        const loose = { x: Math.cos(index * 2.39996) * far * 1.1, y: Math.sin(index * 2.39996) * far * 0.92 };
        return { loose, heap, size: 0.88 + 0.24 * chance(index) };
    });
}

/** How far one of a crowd is from its middle now. */
function besideOf({ places, role, actor }: Member, { stands, floats, scale }: State): Point {
    const isHeap = floats > 0 ? 0 : stands;
    const size = role.size * actor.plays * scale;
    return {
        x: mixed(places.loose.x, places.heap.x, isHeap) * size,
        y: mixed(places.loose.y, places.heap.y, isHeap) * size,
    };
}

export class Stage {
    readonly members: readonly Member[];
    private readonly acts = new Map<string, readonly TimedAct[]>();
    private readonly rides = new Map<string, readonly Ride[]>();

    constructor(
        readonly place: Place,
        readonly roles: readonly SceneActor[],
        readonly clock: Clock
    ) {
        for (const role of roles) {
            const timed = role.acts.map((act): TimedAct => {
                const from = secondOf(act.at, clock);
                return { ...act, from, until: from + (act.for ?? ACTS[act.do].seconds) };
            });
            this.acts.set(
                role.id,
                timed.sort((a, b) => a.from - b.from)
            );
        }

        for (const { id } of roles) {
            this.rides.set(id, this.ridesOf(id));
        }

        this.members = roles.flatMap((role, place) => {
            const actor = ACTORS[role.is];
            return crowd(actor, role.count).map((places, index) => ({
                role,
                actor,
                index,
                places,
                seed: place * 13 + index * 3.7 + 1,
            }));
        });
    }

    actsOf(id: string): readonly TimedAct[] {
        return this.acts.get(id) ?? [];
    }

    private ridesOf(id: string): Ride[] {
        return this.roles.flatMap(({ id: carrier }) =>
            this.actsOf(carrier)
                .filter((act) => act.do === "carry" && act.to === id && carrier !== id)
                .map(({ from }) => {
                    const leaves = this.actsOf(id).find((act) => ACTS[act.do].moves && act.from > from)?.from;
                    const put = this.actsOf(carrier).find((act) => act.do === "let-go" && act.from > from)?.from;
                    return {
                        carrier,
                        from,
                        until: Math.min(leaves ?? Number.POSITIVE_INFINITY, put ?? Number.POSITIVE_INFINITY),
                    };
                })
        );
    }

    private spotWhere(name: string): Where | null {
        const spot = this.place.spots[name];
        return spot
            ? {
                  x: spot.x,
                  y: spot.y,
                  depth: spot.depth ?? 1,
                  scale: spot.scale ?? 1,
                  // On the water his feet are in it and his face is above it.
                  stands: spot.stands ? 1 : spot.floats ? 0.62 : 0,
                  floats: spot.floats ? 1 : 0,
                  behind: spot.behind ?? false,
                  spot: name,
              }
            : null;
    }

    /** The middle of an actor and the edges of his body in the world. */
    bodyOf({ actor, places }: Pick<Member, "actor" | "places">, state: State) {
        const size = state.size * state.scale * places.size;
        const [wide, high] = [size * state.wide, size * state.high];
        const { left, right, top, bottom } = actor.body;
        const middle = state.y - (actor.hasFeet ? state.stands * bottom * high : 0);
        return {
            x: state.x,
            y: middle,
            left: state.x + left * wide,
            right: state.x + right * wide,
            top: middle + top * high,
            bottom: middle + bottom * high,
            wide,
            high,
        };
    }

    /** The place an act leads to: a spot, or beside, on top of or inside another actor. */
    private targetOf(act: TimedAct, state: State, at: number, depth: number): Where | null {
        if (!act.to) {
            return null;
        }

        const spot = this.spotWhere(act.to);

        if (spot) {
            return spot;
        }

        const other = this.members.find(({ role }) => role.id === act.to);

        if (!other || depth >= DEEPEST) {
            return null;
        }

        const there = this.stateOf(other, at, depth + 1);
        const body = this.bodyOf(other, there);
        const { x, depth: far, scale, stands, floats, behind } = there;
        const base = { x, y: body.y, depth: far, scale, stands: 0, floats: 0, behind, spot: null };

        switch (act.do) {
            case "fall":
                return { ...base, y: body.top + (body.bottom - body.top) * 0.12, stands: 1 };
            case "go":
            case "push":
                return { ...base, x: state.x < x ? body.left - 80 : body.right + 80, y: there.y, stands, floats };
            default:
                return base;
        }
    }

    stateOf(member: Member, at: number, depth = 0): State {
        const { role, index, seed } = member;
        const now = at - index * STAGGER_SEC;
        const start = this.spotWhere(role.at) ?? {
            x: 540,
            y: 640,
            depth: 1,
            scale: 1,
            stands: 0,
            floats: 0,
            behind: false,
            spot: null,
        };
        const acts = this.actsOf(role.id);
        const state: State = {
            ...start,
            size: role.size * member.actor.plays,
            wide: 1,
            high: 1,
            turn: 0,
            fade: acts.find((act) => act.do === "appear" && act.from > now) ? 0 : 1,
            mood: role.mood,
            arms: "rest",
            facing: start.x > 600 ? -1 : 1,
            walked: null,
            melt: 0,
            shine: 0,
            strain: 0,
            // A glass that builds up its layer is empty until then.
            grown: acts.some((act) => act.do === "grow") ? 0 : 1,
            shut: false,
            lookAt: null,
            vapor: 0,
            pieces: 1,
            apart: 0,
            beam: { to: null, share: 0, scatter: 0, spread: 0 },
        };
        const rides = this.rides.get(role.id) ?? [];
        const events = [...acts, ...rides].sort((a, b) => a.from - b.from);

        for (const event of events) {
            if (now < event.from) {
                break;
            }

            if ("carrier" in event) {
                this.ride(member, state, event, now, depth);
                continue;
            }

            const target = this.targetOf(event, state, at, depth);
            const share = Math.min(1, (now - event.from) / Math.max(0.01, event.until - event.from));
            const way = state.spot && event.to ? this.place.way(state.spot, event.to) : null;
            ACTS[event.do].change(state, { act: event, since: now - event.from, share, target, way });

            // Vapor that reaches a cloud is a part of it from then on.
            if (event.do === "evaporate" && target && !target.spot) {
                state.fade *= 1 - soft(share, 0.82, 1);
            }
        }

        this.pushed(role.id, state, now, depth);
        const beside = besideOf(member, state);
        state.x += beside.x;
        state.y += beside.y;
        this.live(member, state, at, seed);
        return state;
    }

    private ride(member: Member, state: State, { carrier, from, until }: Ride, now: number, depth: number): void {
        const all = this.members.filter(({ role }) => role.id === carrier);
        const other = all[member.index % Math.max(1, all.length)];

        if (!other || depth >= DEEPEST) {
            return;
        }

        const there = this.stateOf(other, Math.min(now, until), depth + 1);
        const body = this.bodyOf(other, there);
        const own = this.bodyOf(member, state);
        const share = soft(now, from, from + RIDE_UP_SEC);
        const high = member.actor.body.bottom * own.high;
        // His crowd's place is added later for everybody, so it is taken away here.
        const { x: crowdX, y: crowdY } = besideOf(member, { ...state, stands: 0 });
        const packed = member.role.count > all.length ? 0.45 : 0;
        state.x = mixed(state.x, there.x - crowdX * (1 - packed), share);
        state.y =
            mixed(own.y, body.top - high * 0.86 - crowdY * (1 - packed), share) -
            90 * Math.sin(Math.PI * share) * (share < 1 ? 1 : 0);
        state.stands = 0;
        state.floats = 0;
        state.depth = there.depth;
        state.behind = there.behind;
        state.spot = null;
        state.turn += there.turn * 0.6;
        state.fade = Math.min(state.fade, there.fade);
    }

    private pushed(id: string, state: State, now: number, depth: number): void {
        if (depth >= DEEPEST) {
            return;
        }

        for (const { role } of this.members.filter((member) => member.index === 0)) {
            for (const act of this.actsOf(role.id)) {
                if (act.do !== "push" || act.to !== id || now < act.from) {
                    continue;
                }

                const long = act.until - act.from;
                const from = this.spotWhere(role.at)?.x ?? 0;
                const side = from < state.x ? 1 : -1;
                state.x += side * 150 * soft(now, act.from + long * 0.25, act.until);
                state.turn += side * 0.1 * jolt(now - act.from - long * 0.25, { hz: 1.8, damp: 0.25 });
            }
        }
    }

    /** What nobody has to say: he breathes, floats and swims. */
    private live({ actor }: Member, state: State, at: number, seed: number): void {
        if (actor.id === "level" || actor.id === "ray" || actor.id === "tower" || actor.id === "glass") {
            return;
        }

        const swell = this.place.swell(state.x, at);
        state.y += state.floats * swell;
        state.turn += state.floats * (this.place.swell(state.x + 60, at) - swell) * 0.004;
        const loose = (1 - state.stands) * (1 - state.floats);
        state.y += loose * 11 * Math.sin(at * 1.9 + seed) * Math.min(1, state.size * state.scale * 1.4);
        state.turn += loose * 0.035 * Math.sin(at * 1.3 + seed);
        const breath = 0.014 * Math.sin(at * 3 + seed);
        state.high *= 1 + breath;
        state.wide *= 1 - breath;
    }

    /** Where he looks: at whom he was told, else at whoever does something now, else at the next one. */
    lookOf(member: Member, state: State, at: number): Pose["look"] {
        const { role } = member;
        const busy = this.roles
            .filter(({ id }) => id !== role.id)
            .flatMap(({ id }) =>
                this.actsOf(id)
                    .filter((act) => act.from <= at && at < act.until + 0.5)
                    .map((act) => ({ id, from: act.from }))
            )
            .sort((a, b) => b.from - a.from)[0]?.id;
        const next = this.roles.find(({ id, is }) => id !== role.id && is !== "ray" && is !== "level")?.id;
        const name = state.lookAt ?? state.beam.to ?? busy ?? next;
        const other = name && name !== role.id ? this.pointOf(name, at) : null;

        if (!other) {
            return { x: 0.6 * Math.sin(at * 0.9 + member.seed), y: 0.25 * Math.sin(at * 0.7 + member.seed) };
        }

        const own = this.bodyOf(member, state);
        const [x, y] = [other.x - own.x, other.y - own.y];
        const far = Math.max(140, Math.hypot(x, y));
        return { x: x / far, y: y / far };
    }

    /** What a viewer sees of everybody at a moment. */
    look(at: number, view: View, size: Size): Seen[] {
        return seenAt(this, at, view, size);
    }

    /** The middle of an actor or a spot, in the world. */
    pointOf(name: string, at: number): { x: number; y: number; depth: number } | null {
        const member = this.members.find(({ role }) => role.id === name);

        if (member) {
            const state = this.stateOf(member, at, 1);
            const { x, y } = this.bodyOf(member, state);
            return { x, y, depth: state.depth };
        }

        return this.spotWhere(name);
    }

    poseOf(member: Member, state: State, at: number, time: Pose["time"], near: number): Pose {
        const { role, seed } = member;
        return {
            at: at + seed,
            seed,
            time,
            mood: state.mood,
            look: this.lookOf(member, state, at),
            shut: state.shut || blinks(at, seed),
            arms: state.arms,
            facing: state.facing,
            walked: state.walked !== null && state.stands > 0.5 ? state.walked : null,
            melt: state.melt,
            shine: state.shine,
            strain: state.strain,
            color: role.color,
            amount: role.amount,
            grown: state.grown,
            scale: state.size * state.scale * near,
        };
    }
}
