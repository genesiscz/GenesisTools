import type { Box } from "./brush";
import type { Member, Stage } from "./stage";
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

/**
 * The order of painting: whoever is farther away first, and light before those it falls on; the others stay in the order
 * of the list. The painter and the check share it, so both see the same actor in front.
 */
export function fartherFirst(
    a: { member: Member; state: { depth: number } },
    b: { member: Member; state: { depth: number } }
): number {
    return a.state.depth - b.state.depth || Number(b.member.role.is === "ray") - Number(a.member.role.is === "ray");
}

export function seenAt(stage: Stage, at: number, view: View, size: Size): Seen[] {
    const there = stage.members.map((member) => ({ member, state: stage.stateOf(member, at) }));
    const rank = new Map([...there].sort(fartherFirst).map(({ member }, index) => [member, index]));
    return there.flatMap(({ member, state }) => {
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
                order: (rank.get(member) ?? 0) + (state.behind ? -1000 : 0),
            },
        ];
    });
}
