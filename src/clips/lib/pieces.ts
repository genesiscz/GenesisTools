import { openProject } from "@app/recorder/lib/edit";
import type { EditOp, EditProject } from "@genesiscz/utils/recording-editor/project";
import { onClip } from "./clip-line";
import { clockUnder, cutsOf } from "./clock";
import { readProposals } from "./proposals";
import { writeOps } from "./write-ops";

/**
 * A clip that was cut inside: its pieces, one after the other, and what lies between them. A person and an agent cut with
 * the same operations, and every other second keeps its number.
 */
export interface Piece {
    id: string;
    fromSec: number;
    toSec: number;
    /** Its place in what plays, from 1. Only when the pieces play in another order than the recording has them. */
    plays?: number;
}

type Part = EditProject["clips"][number];

/** About a frame. Less than that between two parts is no hole. */
const SAME_US = 20_000;
/** A shorter piece could not be taken with the pointer again. */
const SHORTEST_SEC = 0.1;

/** The parts of the movie that play for the first time. A hook at the start or a replay shows a part once more. */
export function mainParts(project: EditProject): Part[] {
    const known = [...project.clips].sort((a, b) => a.fromUs - b.fromUs || b.toUs - a.toUs);
    return known.filter((part, index) => !known.slice(0, index).some((early) => early.toUs >= part.toUs));
}

/** The parts of each piece. An effect that changes the speed divides the edit too, and that is no cut. */
function pieceParts(project: EditProject): Part[][] {
    const pieces: Part[][] = [];

    for (const part of mainParts(project)) {
        const last = pieces.at(-1)?.at(-1);

        if (last && part.fromUs - last.toUs < SAME_US && part.speed !== last.speed) {
            pieces.at(-1)?.push(part);
        } else {
            pieces.push([part]);
        }
    }

    return pieces;
}

const pieceOf = (parts: Part[]): Piece => ({
    id: parts[0].id,
    fromSec: parts[0].fromUs / 1e6,
    toSec: parts[parts.length - 1].toUs / 1e6,
});

export function piecesOf(project: EditProject): Piece[] {
    const pieces = pieceParts(project).map(pieceOf);
    const played = project.clips.map(({ id }) => id).filter((id) => pieces.some((piece) => piece.id === id));
    const isInOrder = pieces.every((piece, index) => played[index] === piece.id);
    return isInOrder ? pieces : pieces.map((piece) => ({ ...piece, plays: played.indexOf(piece.id) + 1 }));
}

export const cutOps = (fromSec: number, toSec: number): EditOp[] => [{ op: "cut", from: fromSec, to: toSec }];

export function splitOps(project: EditProject, atSec: number): EditOp[] {
    const piece = piecesOf(project).find((one) => one.fromSec < atSec && atSec < one.toSec);

    if (!piece || atSec - piece.fromSec < SHORTEST_SEC || piece.toSec - atSec < SHORTEST_SEC) {
        throw new Error("There is a cut at this second already.");
    }

    return [{ op: "split", at: atSec }];
}

/** Moves one end of a piece at a cut. It goes as far as the next piece, and what was taken out comes back. */
export function edgeOps(
    project: EditProject,
    { piece: id, fromSec, toSec }: { piece: string; fromSec?: number; toSec?: number }
): EditOp[] {
    const pieces = pieceParts(project);
    const index = pieces.findIndex((parts) => parts[0].id === id);
    const parts = pieces[index];

    if (!parts) {
        throw new Error("This piece is not in the clip any more.");
    }

    const now = pieceOf(parts);
    const before = pieces[index - 1];
    const after = pieces[index + 1];
    const ops: EditOp[] = [];

    if (fromSec !== undefined && before) {
        const from = Math.min(now.toSec - SHORTEST_SEC, Math.max(pieceOf(before).toSec, fromSec));
        ops.push(
            from > now.fromSec ? { op: "cut", from: now.fromSec, to: from } : { op: "trim", clip: parts[0].id, from }
        );
    }

    if (toSec !== undefined && after) {
        const to = Math.max(now.fromSec + SHORTEST_SEC, Math.min(pieceOf(after).fromSec, toSec));
        ops.push(
            to < now.toSec
                ? { op: "cut", from: to, to: now.toSec }
                : { op: "trim", clip: parts[parts.length - 1].id, to }
        );
    }

    return ops;
}

/** A cut that belongs to no effect, in seconds of the movie. */
export interface OwnCut {
    fromSec: number;
    toSec: number;
    /** "0:12 to 0:15 are out". */
    say: string;
}

const clock = (second: number) => `${Math.floor(second / 60)}:${String(Math.floor(second % 60)).padStart(2, "0")}`;

/** A movie ends a frame or two after its last part, and nobody cut that. */
const SHORTEST_CUT_US = 200_000;

export interface ClipCuts {
    ownCuts: OwnCut[];
    /** The stretches that an accepted effect took out, with the id of its proposal. */
    effectCuts: Array<{ id: string; fromSec: number; toSec: number }>;
}

export function clipCuts(movie: string, project: EditProject): ClipCuts {
    const file = readProposals(movie);
    const accepted = file?.proposals.filter((item) => item.state === "accepted") ?? [];
    const steps = clockUnder(file?.clock ?? [], project);
    const { own, effects } = cutsOf({ steps, accepted }, project);
    const isCut = ({ fromUs, toUs }: { fromUs: number; toUs: number }) => toUs - fromUs >= SHORTEST_CUT_US;
    return {
        ownCuts: own.filter(isCut).map(({ fromUs, toUs }) => {
            const [fromSec, toSec] = [fromUs / 1e6, toUs / 1e6];
            const seconds = Math.round((toSec - fromSec) * 10) / 10;
            return { fromSec, toSec, say: `${seconds} s are cut out at ${clock(fromSec)}` };
        }),
        effectCuts: effects
            .filter(isCut)
            .map(({ id, fromUs, toUs }) => ({ id, fromSec: fromUs / 1e6, toSec: toUs / 1e6 })),
    };
}

/** Lets one cut play again. What an effect took out beside it stays out. */
export function backOps(project: EditProject, { fromSec, toSec }: { fromSec: number; toSec: number }): EditOp[] {
    const parts = mainParts(project);
    const [fromUs, toUs] = [fromSec * 1e6, toSec * 1e6];
    const left = parts.findLast((part) => Math.abs(part.toUs - fromUs) < 2 * SAME_US);
    const right = parts.find((part) => Math.abs(part.fromUs - toUs) < 2 * SAME_US);

    if (!left && !right) {
        throw new Error("This cut is not in the clip any more.");
    }

    if (left && right && left.speed === right.speed) {
        return [
            { op: "deleteClip", clip: right.id },
            { op: "trim", clip: left.id, to: right.toUs / 1e6 },
        ];
    }

    return left ? [{ op: "trim", clip: left.id, to: toSec }] : [{ op: "trim", clip: right?.id ?? "", from: fromSec }];
}

/** Closes the cut at a second: what was taken out there plays again, and the two pieces are one. */
export function joinOps(project: EditProject, atSec: number): EditOp[] {
    const pieces = pieceParts(project);
    const index = pieces.findIndex((parts, at) => {
        const next = pieces[at + 1];
        return next && pieceOf(parts).toSec - 0.05 <= atSec && atSec <= pieceOf(next).fromSec + 0.05;
    });

    if (index < 0) {
        throw new Error("There is no cut at this second any more.");
    }

    const left = pieces[index][pieces[index].length - 1];
    const right = pieces[index + 1][0];
    // Two speeds stay two parts of the edit, and without a hole between them they are one piece.
    return left.speed === right.speed
        ? [
              { op: "deleteClip", clip: right.id },
              { op: "trim", clip: left.id, to: right.toUs / 1e6 },
          ]
        : [{ op: "trim", clip: left.id, to: right.fromUs / 1e6 }];
}

/** Writes a change of the pieces as one step that ⌘Z takes back. */
export const changePieces = (movie: string, ops: (project: EditProject) => EditOp[], say: string): Promise<string[]> =>
    onClip(movie, async () => {
        const next = ops((await openProject(movie)).project);
        return next.length === 0 ? [] : await writeOps(movie, next, say);
    });
