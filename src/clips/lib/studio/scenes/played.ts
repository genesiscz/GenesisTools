import { cameraAt, ENTER_SEC, movingFrom } from "./camera";
import type { Clock } from "./clock";
import type { SceneValues } from "./data";
import { type PlacedLabel, placeLabels } from "./labels";
import type { Place } from "./place";
import { PLACES } from "./places";
import { Stage } from "./stage";
import type { Size, View } from "./view";

export interface Shown {
    stage: Stage;
    viewAt(at: number): View;
    labels: readonly PlacedLabel[];
}

/** One scene with everything that is worked out once for its shot. */
export class Played {
    readonly outside: Shown;
    /** What the camera sees after it went into something. */
    readonly inside: Shown | null;
    /** When the picture changes from outside to inside. */
    readonly entersAt: number;

    constructor(
        readonly values: SceneValues,
        readonly clock: Clock,
        readonly size: Size
    ) {
        const { place, into, actors, camera, labels } = values;
        const [out, inner] = [PLACES[place], camera.move === "enter" && into ? PLACES[into] : null];
        const isInside = ({ at }: { at: string }) => inner !== null && !(at in out.spots) && at in inner.spots;
        const outer = new Stage(
            out,
            actors.filter((actor) => !isInside(actor)),
            clock
        );
        this.outside = this.shown(outer, labels, (at) => cameraAt(camera, outer, at));
        this.entersAt = inner ? movingFrom(camera, outer).from + ENTER_SEC * 0.8 : Number.POSITIVE_INFINITY;
        this.inside = inner ? this.insideOf(inner, actors.filter(isInside)) : null;
    }

    private insideOf(place: Place, actors: SceneValues["actors"]): Shown {
        const stage = new Stage(place, actors, this.clock);
        // It is still moving when it arrives, and comes to rest there.
        return this.shown(stage, this.values.labels, (at) => {
            const left = Math.exp(-Math.max(0, at - this.entersAt) * 2.6);
            return { x: 540 + 14 * Math.sin(at * 0.55), y: 960, zoom: 1 - 0.3 * left };
        });
    }

    private shown(stage: Stage, labels: SceneValues["labels"], viewAt: (at: number) => View): Shown {
        const own = labels.filter(({ on }) => stage.roles.some(({ id }) => id === on) || on in stage.place.spots);
        return { stage, viewAt, labels: placeLabels({ stage, labels: own, size: this.size, viewAt }) };
    }
}
