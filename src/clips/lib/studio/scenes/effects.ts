import type { SKRSContext2D } from "@napi-rs/canvas";
import { chance, clamp01 } from "../paint/motion";
import type { State } from "./acts";
import { glow } from "./brush";
import type { Member, Stage } from "./stage";

/** What an act leaves around an actor: splashes, dust, vapor, chips, sweat and rain. All in the units of the world. */

type Body = ReturnType<Stage["bodyOf"]>;

function splash(context: SKRSContext2D, x: number, y: number, since: number, size: number): void {
    if (since < 0 || since > 0.9) {
        return;
    }

    context.fillStyle = "#e9fbff";
    context.beginPath();

    for (let drop = 0; drop < 14; drop++) {
        const angle = -Math.PI / 2 + (drop / 13 - 0.5) * 2.2;
        const speed = (430 + 330 * chance(drop)) * size;
        const [dx, dy] = [
            Math.cos(angle) * speed * since,
            Math.sin(angle) * speed * since + 1150 * size * since * since,
        ];
        const radius = (7 + 12 * chance(drop + 20)) * size * (1 - since / 0.95);
        context.moveTo(x + dx + radius, y + dy);
        context.arc(x + dx, y + dy, radius, 0, 7);
    }

    context.fill();
    context.strokeStyle = "#ffffff";
    context.lineWidth = 10 * (1 - since / 0.9);
    context.beginPath();
    context.ellipse(x, y + 12, (70 + 330 * since) * size, (14 + 40 * since) * size, 0, 0, 7);
    context.stroke();
}

function dust(context: SKRSContext2D, x: number, y: number, since: number, size: number): void {
    if (since < 0 || since > 0.6) {
        return;
    }

    const share = since / 0.6;
    context.fillStyle = "#ffffff";
    context.globalAlpha = 0.7 * (1 - share);
    context.beginPath();

    for (const side of [-1, 1]) {
        for (let puff = 0; puff < 4; puff++) {
            const far = side * (60 + (40 + 50 * puff) * share ** 0.5) * size;
            const radius = (16 + 20 * share + 6 * chance(puff)) * size;
            context.moveTo(x + far + radius, y - 8);
            context.arc(x + far, y - 8 - 18 * share * puff * size, radius, 0, 7);
        }
    }

    context.fill();
    context.globalAlpha = 1;
}

/** Vapor winds up around him, in soft balls that grow. */
function vapor(context: SKRSContext2D, body: Body, at: number, strength: number): void {
    if (strength <= 0) {
        return;
    }

    const wide = body.right - body.left;
    context.fillStyle = "#ffffff";

    for (let puff = 0; puff < 9; puff++) {
        const share = (at * 0.7 + puff / 9) % 1;
        context.globalAlpha = 0.42 * strength * Math.sin(Math.PI * share);
        context.beginPath();
        context.arc(
            body.x + (chance(puff) - 0.5) * wide * 1.1 + 22 * Math.sin(at * 3 + puff),
            body.bottom + wide * (0.75 - 1.1 * share),
            wide * (0.1 + 0.14 * share),
            0,
            7
        );
        context.fill();
    }

    context.globalAlpha = 1;
}

function chips(context: SKRSContext2D, body: Body, since: number, long: number): void {
    if (since < 0 || since > long + 0.8) {
        return;
    }

    for (let chip = 0; chip < 16; chip++) {
        const own = since - (chip / 16) * long;

        if (own < 0 || own > 0.95) {
            continue;
        }

        const side = chance(chip) - 0.5;
        const size = (12 + 18 * chance(chip + 9)) * Math.max(0.5, body.wide);
        context.save();
        context.translate(
            body.x + side * (body.right - body.left) * 0.8 + side * 260 * own,
            body.top + (body.bottom - body.top) * 0.3 - 210 * own + 1250 * own * own
        );
        context.rotate(own * 7 * (chip % 2 ? 1 : -1));
        context.globalAlpha = 1 - clamp01((own - 0.7) / 0.25);
        context.fillStyle = chip % 3 === 0 ? "#ffffff" : chip % 3 === 1 ? "#b7b4c8" : "#83819a";
        context.fillRect(-size / 2, -size / 2, size, size);
        context.restore();
    }
}

function sweat(context: SKRSContext2D, body: Body, at: number, strength: number): void {
    if (strength < 0.4) {
        return;
    }

    const size = body.wide;
    context.fillStyle = "#c8f2ff";

    for (const side of [-1, 1]) {
        for (let drop = 0; drop < 2; drop++) {
            const share = (at * 1.3 + drop * 0.5 + (side > 0 ? 0.25 : 0)) % 1;
            const x = body.x + side * ((body.right - body.left) * 0.36 + 80 * share * size);
            const y = body.top + (body.bottom - body.top) * 0.18 + (150 * share * share - 70 * share) * size;
            context.globalAlpha = strength * Math.sin(Math.PI * share);
            context.beginPath();
            context.ellipse(x, y, 9 * size, 14 * size, side * -0.6, 0, 7);
            context.fill();
        }
    }

    context.globalAlpha = 1;
}

/** Three short lines over the head of somebody who is surprised. */
function lines(context: SKRSContext2D, body: Body, since: number): void {
    if (since < 0 || since > 0.7) {
        return;
    }

    const [far, size] = [clamp01(since / 0.16), Math.max(0.5, body.wide)];
    context.strokeStyle = "#fff27a";
    context.lineCap = "round";
    context.lineWidth = 13 * size;
    context.globalAlpha = 1 - clamp01((since - 0.45) / 0.25);
    context.beginPath();

    for (const turn of [-0.62, 0, 0.62]) {
        const [x, y] = [body.x + Math.sin(turn) * 90 * size, body.top - 26 * size - (Math.cos(turn) - 1) * -50 * size];
        context.moveTo(x, y);
        context.lineTo(x + Math.sin(turn) * 64 * far * size, y - Math.cos(turn) * 64 * far * size);
    }

    context.stroke();
    context.globalAlpha = 1;
}

/** Rain out of one cloud, down to a height. */
function shower(context: SKRSContext2D, body: Body, at: number, strength: number, ground: number): void {
    if (strength <= 0) {
        return;
    }

    const wide = (body.right - body.left) * 0.8;
    const way = Math.max(200, ground - body.bottom);
    context.strokeStyle = "#6cc8fa";
    context.lineCap = "round";
    context.lineWidth = 9 * Math.max(0.6, body.wide);
    context.globalAlpha = 0.9;
    context.beginPath();

    for (let drop = 0; drop < 24; drop++) {
        const share = (at * (900 / way) * (0.9 + 0.3 * chance(drop)) + chance(drop + 40)) % 1;

        if (share > strength * 1.6) {
            continue;
        }

        const x = body.x + (chance(drop + 7) - 0.5) * wide;
        const y = body.bottom - 10 + share * way;
        context.moveTo(x, y);
        context.lineTo(x - 4, y + 40);
    }

    context.stroke();
    context.globalAlpha = 1;
}

/** The light of the sun as a wide beam onto something. */
function sunbeam(context: SKRSContext2D, body: Body, to: { x: number; y: number }, share: number, at: number): void {
    const [dx, dy] = [to.x - body.x, to.y - body.y];
    const long = Math.hypot(dx, dy) * share;

    if (long < 20) {
        return;
    }

    context.save();
    context.translate(body.x, body.y);
    context.rotate(Math.atan2(dy, dx));
    const light = context.createLinearGradient(0, 0, Math.max(long, 1), 0);
    light.addColorStop(0, "#fff3a8d0");
    light.addColorStop(1, "#fff3a838");
    context.fillStyle = light;
    context.beginPath();
    context.moveTo(60, -90 * body.wide);
    context.lineTo(long, -190 - 12 * Math.sin(at * 3));
    context.lineTo(long, 190 + 12 * Math.sin(at * 3.4));
    context.lineTo(60, 90 * body.wide);
    context.closePath();
    context.fill();
    context.restore();
}

/** Rain out of a cloud, behind everybody, so that it runs over no face. */
export function showers(context: SKRSContext2D, stage: Stage, member: Member, state: State, at: number): void {
    const rains = stage.actsOf(member.role.id).find((act) => act.do === "rain");

    if (rains && at > rains.from && state.fade > 0) {
        shower(context, stage.bodyOf(member, state), at, clamp01((at - rains.from) / 0.7), stage.place.rainsTo);
    }
}

/** Under and behind the actor. */
export function before(context: SKRSContext2D, stage: Stage, member: Member, state: State, at: number): void {
    const body = stage.bodyOf(member, state);
    const { is } = member.role;

    if (state.stands > 0.5 && is !== "level" && state.fade > 0) {
        const wide = (body.right - body.left) * 0.42;
        context.fillStyle = "#0a143c2e";
        context.beginPath();
        context.ellipse(state.x, state.y - 2, wide, wide * 0.13, 0, 0, 7);
        context.fill();
    }

    if (is === "sun" && state.beam.to) {
        const to = stage.pointOf(state.beam.to, at);

        if (to) {
            sunbeam(context, body, to, state.beam.share, at);
        }
    }

    if (state.vapor > 0) {
        glow(context, {
            x: body.x,
            y: body.y,
            radius: (body.right - body.left) * 0.95,
            color: "#ffffff",
            strength: 0.5 * state.vapor * state.fade,
        });
    }
}

/** In front of the actor. */
export function after(context: SKRSContext2D, stage: Stage, member: Member, state: State, at: number): void {
    const body = stage.bodyOf(member, state);
    const now = at;
    vapor(context, body, at, state.vapor * state.fade);

    if (state.mood === "strain") {
        sweat(context, body, at, state.strain);
    }

    for (const act of stage.actsOf(member.role.id)) {
        const since = now - act.from;

        if (act.do === "fall" && act.to) {
            const spot = stage.place.spots[act.to];
            const landed = now - act.until;

            if (spot?.floats) {
                splash(context, body.x, spot.y, landed, 0.6 + 0.5 * body.wide);
            } else if (spot?.stands || !spot) {
                dust(context, state.x, state.y, landed, Math.max(0.4, body.wide));
            }
        }

        if (act.do === "crumble") {
            chips(context, body, since, act.until - act.from);
        }

        if (act.do === "surprise") {
            lines(context, body, since);
        }
    }
}

/** Rain or snow over the whole picture, in the units of the picture. */
export function weather(
    context: SKRSContext2D,
    kind: "rain" | "snow",
    at: number,
    { width, height }: { width: number; height: number }
): void {
    const isRain = kind === "rain";
    context.fillStyle = isRain ? "#1f335f3c" : "#dfeaff26";
    context.fillRect(0, 0, width, height);
    context.strokeStyle = "#d8f1ff";
    context.fillStyle = "#ffffff";
    context.lineCap = "round";

    for (const [near, count] of [
        [0.55, 34],
        [1, 26],
    ] as const) {
        context.globalAlpha = isRain ? 0.3 + 0.35 * near : 0.9;
        context.lineWidth = 6 * near;
        context.beginPath();

        for (let drop = 0; drop < count; drop++) {
            const speed = isRain ? 1900 * near : 210 * near;
            const way = height + 200;
            const y = ((chance(drop + near * 90) * way + at * speed * (0.9 + 0.2 * chance(drop))) % way) - 100;
            const x = chance(drop + 300 * near) * (width + 200) - 100 + (isRain ? -y * 0.09 : 30 * Math.sin(at + drop));

            if (isRain) {
                context.moveTo(x, y);
                context.lineTo(x - 8 * near, y + 90 * near);
            } else {
                context.moveTo(x + 13 * near, y);
                context.arc(x, y, 13 * near, 0, 7);
            }
        }

        if (isRain) {
            context.stroke();
        } else {
            context.fill();
        }
    }

    context.globalAlpha = 1;
}
