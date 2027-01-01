import { type Built, ClipEffect, type Refused } from "../clip-effect";
import { shapeOf } from "../clip-shape";
import { clockAt } from "../clock-text";
import { all, any, inside, layout, type Moment, not, reaction, rule, type Scene, signal } from "../conditions";
import type { ValuesOf } from "../params";
import { zoomBuilt, zoomOn, zoomParams } from "./punch-in";

const SCALE = 1.12;
/** The silence after this long belongs to something else, such as a ride through the game. */
const AFTER_BEST_SEC = 5;
const MOST_SEC = 3.5;
const PARAMS = zoomParams(SCALE, 1.6);

/** The look into the camera after the last sentence of a story. The longer the silence, the better it carries. */
export class SlowPush extends ClipEffect<typeof PARAMS> {
    readonly id = "slow-push";
    readonly title = "Slow push in";
    readonly about = "The camera comes slowly closer in the silence after a sentence.";
    readonly group = "picture";
    readonly size = "large";
    readonly worth = 0.7;
    readonly needs = ["face", "words"] as const;
    readonly params = PARAMS;
    // Beside a zoom on a reaction it is lost, and more than one of it makes a calm clip restless.
    readonly limits = { perClip: 1, apartSec: 5, notWith: ["punch-in"] };
    readonly when = all(
        // The silence after a disaster needs no words before it.
        any(signal("pause").over(0.5).lasting(1.8), signal("quiet-after-loud").over(0.5).lasting(2).helping()),
        layout("stack", "head", "parts"),
        inside(1),
        not(reaction()),
        rule("it follows the best moment", ({ fromSec }, scene) => {
            const best = shapeOf(scene).best?.peakSec;
            // A calm story has no such moment, and its last sentence is what the viewer thinks about.
            const isAfter = best === undefined || (fromSec >= best && fromSec - best <= AFTER_BEST_SEC);
            return scene.context.look.mode === "wild" || isAfter
                ? null
                : "it is far from the best moment, so the camera would move for nothing";
        })
    );

    build(moment: Moment, values: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const fromSec = moment.fromSec + 0.1;
        const zoom = zoomOn(
            {
                fromSec,
                toSec: Math.min(Math.max(moment.toSec, fromSec + 2), fromSec + MOST_SEC),
                atSec: fromSec,
                scale: SCALE,
                easeOutSec: 0.6,
                leastSec: 1.5,
            },
            values,
            scene
        );
        return "refused" in zoom ? zoom : zoomBuilt(zoom, `Come slowly closer to the face at ${clockAt(zoom.from)}`);
    }
}

export const slowPush = new SlowPush();
