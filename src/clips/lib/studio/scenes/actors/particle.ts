import type { SKRSContext2D } from "@napi-rs/canvas";
import { face } from "../../paint/figures";
import { Actor, COLORS, faceBox, type Pose, TINTS } from "../actor";
import { ball } from "./molecule";

export class Particle extends Actor {
    readonly id = "particle";
    readonly about = "one small ball of any color with a face: dust, an ion, a grain, a photon; use count for many";
    readonly body = { left: -62, right: 62, top: -62, bottom: 62 };
    readonly face = faceBox(0, -2, 32);
    override readonly plays = 1.4;
    override readonly colors = COLORS.filter((color) => color !== "rainbow");

    paint(context: SKRSContext2D, { mood, look, shut, color, scale }: Pose): void {
        context.drawImage(ball(color === "own" || color === "rainbow" ? "#ff7fb2" : TINTS[color]), -65, -65, 130, 130);

        if (scale > 0.3) {
            face(context, 0, -2, 32, { mood, look, shut });
        }
    }
}
