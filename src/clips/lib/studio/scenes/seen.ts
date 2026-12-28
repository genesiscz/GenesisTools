import type { Box } from "./brush";
import type { Stage } from "./stage";
import { onScreen, type Point, type Size, type View, viewOf } from "./view";

/** What a viewer sees of an actor at one moment, in the picture. For the places of the words and for the check. */
export interface Seen {
    id: string;
    is: string;
    body: Box;
    face: Box | null;
    middle: Point;
    /** Who stands in front of whom: later ones are in front. */
    order: number;
}

/** From this size on a face is one that a viewer looks at; the small ones of a crowd are not. */
const FACE_COUNTS = 34;

export function seenAt(stage: Stage, at: number, view: View, size: Size): Seen[] {
    return stage.members.flatMap((member, order) => {
        const state = stage.stateOf(member, at);

        if (state.fade < 0.3 || state.size < 0.05 || member.role.is === "ray") {
            return [];
        }

        const body = stage.bodyOf(member, state);
        const near = viewOf(view, state.depth).zoom;
        const middle = onScreen(body, view, state.depth, size);
        const boxOf = (own: Box): Box => ({
            left: middle.x + own.left * body.wide * near,
            right: middle.x + own.right * body.wide * near,
            top: middle.y + own.top * body.high * near,
            bottom: middle.y + own.bottom * body.high * near,
        });
        const { face } = member.actor;
        // He may be turned to the other side.
        const turned =
            face && state.facing < 0 && Math.abs(face.left + face.right) > 40
                ? { ...face, left: -face.right, right: -face.left }
                : face;
        const seen = turned ? boxOf(turned) : null;
        return [
            {
                id: member.role.id,
                is: member.role.is,
                body: boxOf(member.actor.body),
                face: seen && seen.right - seen.left > FACE_COUNTS ? seen : null,
                middle,
                order: order + (state.behind ? -1000 : 0),
            },
        ];
    });
}
