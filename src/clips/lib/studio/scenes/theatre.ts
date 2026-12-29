import type { Canvas, SKRSContext2D } from "@napi-rs/canvas";
import { newCanvas } from "../paint/canvas";
import { Ray } from "./actors/ray";
import type { State } from "./acts";
import { after, before, showers } from "./effects";
import type { Air, Layer, Time } from "./place";
import type { Member, Stage } from "./stage";
import { onScreen, PLAIN_VIEW, type Size, through, type View, viewOf } from "./view";

/** Paints one moment of a stage: the layers of the place with the actors between them. */

interface Moment {
    stage: Stage;
    view: View;
    at: number;
    time: Time;
    size: Size;
    /** It rains or snows: no sun of the place stands in such a sky. */
    isCloudy: boolean;
}

/** The still layers of the last shots. Each one is as large as the picture, so only a few are kept. */
const stills = new Map<string, Canvas>();
const MOST_STILLS = 4;

function paintStill(context: SKRSContext2D, layer: Layer, name: string, air: Omit<Air, "box">): void {
    let picture = stills.get(name);

    if (!picture) {
        const { size } = air;
        picture = newCanvas(size.width, size.height);
        const inner = picture.getContext("2d");
        through(inner, { view: PLAIN_VIEW, depth: 0, size }, (box) => layer.paint(inner, { ...air, box }));

        for (const old of [...stills.keys()].slice(0, Math.max(0, stills.size + 1 - MOST_STILLS))) {
            stills.delete(old);
        }

        stills.set(name, picture);
    }

    context.drawImage(picture, 0, 0);
}

function paintLayer(context: SKRSContext2D, layer: Layer, { stage, view, at, time, size, isCloudy }: Moment): void {
    const has = (is: string) => isCloudy || stage.roles.some((role) => role.is === is);
    const row = (y: number, depth: number) => onScreen({ x: 0, y }, view, depth, size).y;

    if (layer.isStill) {
        const name = [stage.place.id, time, has("sun"), has("moon"), size.width].join("/");
        paintStill(context, layer, name, { at: 0, time, size, row, has });
        return;
    }

    through(context, { view, depth: layer.depth, size }, (box) =>
        layer.paint(context, { at: at + 3, time, box, size, row, has })
    );
}

function paintActor(
    context: SKRSContext2D,
    member: Member,
    state: State,
    { stage, view, at, time, size }: Moment
): void {
    const near = viewOf(view, state.depth).zoom;
    const { actor } = member;
    through(context, { view, depth: state.depth, size }, (box) => {
        const body = stage.bodyOf(member, state);

        if (actor instanceof Ray) {
            const to = state.beam.to ? stage.pointOf(state.beam.to, at) : null;

            if (to) {
                context.save();
                context.translate(body.x, body.y);
                const { share, scatter, spread } = state.beam;
                actor.beam(context, stage.poseOf(member, state, at, time, near), {
                    x: to.x - body.x,
                    y: to.y - body.y,
                    share,
                    scatter,
                    spread,
                });
                context.restore();
            }

            return;
        }

        // Far outside of the picture he costs time and is not seen.
        if (
            body.right < box.left - 300 ||
            body.left > box.right + 300 ||
            body.bottom < box.top - 300 ||
            body.top > box.bottom + 300
        ) {
            return;
        }

        before(context, stage, member, state, at);
        const pose = stage.poseOf(member, state, at, time, near);
        const count = state.apart > 0.02 ? state.pieces : 1;

        for (let piece = 0; piece < count; piece++) {
            // On the ground they lie in half a circle, because the other half would be in it.
            const angle =
                state.stands > 0.5 && count > 1
                    ? -Math.PI * (piece / (count - 1))
                    : (piece / count) * 2 * Math.PI - Math.PI / 2;
            const far = count > 1 ? state.apart * (body.right - body.left) * (0.42 + count * 0.05) : 0;
            const small = count > 1 ? 1 / count ** 0.42 : 1;
            context.save();
            context.globalAlpha = state.fade * (1 - 0.42 * state.vapor);
            context.translate(body.x + Math.cos(angle) * far, body.y + Math.sin(angle) * far);
            context.rotate(state.turn);
            context.scale(body.wide * small, body.high * small);
            actor.paint(context, { ...pose, at: pose.at + piece, seed: pose.seed + piece });
            context.restore();
        }

        after(context, stage, member, state, at);
    });
}

export function paintStage(context: SKRSContext2D, moment: Moment): void {
    const { stage, at } = moment;
    const there = stage.members
        .map((member) => ({ member, state: stage.stateOf(member, at) }))
        .filter(({ state }) => state.fade > 0.01 && state.size > 0.01)
        // Whoever is farther away is painted first, and light before those it falls on. The others in the order of the list.
        .sort(
            (a, b) =>
                a.state.depth - b.state.depth || Number(b.member.role.is === "ray") - Number(a.member.role.is === "ray")
        );

    for (const layer of stage.place.back) {
        paintLayer(context, layer, moment);
    }

    for (const { member, state } of there) {
        through(context, { view: moment.view, depth: state.depth, size: moment.size }, () =>
            showers(context, stage, member, state, at)
        );
    }

    for (const { member, state } of there.filter(({ state }) => state.behind)) {
        paintActor(context, member, state, moment);
    }

    for (const layer of stage.place.middle) {
        paintLayer(context, layer, moment);
    }

    for (const { member, state } of there.filter(({ state }) => !state.behind)) {
        paintActor(context, member, state, moment);
    }

    for (const layer of stage.place.front) {
        paintLayer(context, layer, moment);
    }
}
