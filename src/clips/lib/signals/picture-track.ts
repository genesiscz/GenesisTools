import type { Box } from "../facts";
import { usualOf } from "./series";

/** The numbers of one face (GenesisKitVideo/Measure/PictureFrame.swift), as shares of the face's own size. */
export interface FaceNumbers {
    box: Box;
    sure: number;
    yaw?: number;
    pitch?: number;
    roll?: number;
    mouthOpen?: number;
    mouthGap?: number;
    mouthWide?: number;
    corners?: number;
    eyesOpen?: number;
    brows?: number;
}

export interface FrameNumbers {
    atSec: number;
    /** Read for movement only: nobody looked for a face in it, so it says nothing about one. */
    movesOnly?: boolean;
    /** The streamer's window when one is known, and the faces in it, the largest first. */
    window?: Box;
    faces: FaceNumbers[];
    others?: number;
    hands?: number;
    handOnFace?: number;
    handHigh?: number;
    stir?: number;
    bob?: number;
    light?: number;
    dark?: number;
    white?: number;
    color?: number;
    change?: number;
    since?: number;
    words?: Array<{ text: string; box: Box }>;
    /** The lines that were read in the zones of a game, by the zone's id. */
    zones?: Record<string, string[]>;
}

export interface ZoneReading {
    atSec: number;
    lines: string[];
}

/** One place where a face comes back again and again: the corner of the webcam, or the chair in front of a full camera. */
export interface Home {
    /** The usual face there. */
    face: Box;
    /** The faces that were seen there. */
    count: number;
    /** What the camera shows around it. */
    window: Box;
}

const midX = (box: Box) => box.x + box.width / 2;
const midY = (box: Box) => box.y + box.height / 2;
/** Faces are one home while they stand this near each other, in widths of the face. */
const NEAR = 1.1;
const SIZE = 1.8;
/** A home is visited in this share of the frames, and in several parts of the recording. */
const LEAST_SHARE = 0.04;
const LEAST_BLOCKS = 3;
const BLOCK_SEC = 300;
const MOST_HOMES = 4;

const middle = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

function sameHome(a: Box, b: Box): boolean {
    const wide = Math.max(a.width, b.width);
    const apart = Math.hypot(midX(a) - midX(b), (midY(a) - midY(b)) * (a.width / Math.max(0.001, a.height)));
    return apart < NEAR * wide && wide / Math.max(0.001, Math.min(a.width, b.width)) < SIZE;
}

/** The part of the picture to look at for a face that sits there: his head, his shoulders and some room to move. */
function windowAround(face: Box): Box {
    const left = Math.max(0, midX(face) - 2 * face.width);
    const top = Math.max(0, midY(face) - 1.3 * face.height);
    const right = Math.min(1, midX(face) + 2 * face.width);
    const bottom = Math.min(1, midY(face) + 1.9 * face.height);
    return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * Where the streamer sits. A face of a game or of a video he watches is somewhere else a minute later; his own comes back
 * to the same place for hours. The most visited place comes first.
 */
export function findHomes({ frames, seenSec }: { frames: readonly FrameNumbers[]; seenSec?: number }): Home[] {
    const lengthSec = seenSec ?? (frames.at(-1)?.atSec ?? 0) - (frames[0]?.atSec ?? 0);
    const leastBlocks = Math.min(LEAST_BLOCKS, Math.max(1, Math.floor(lengthSec / BLOCK_SEC / 2)));
    const homes: Home[] = [];
    let open = [...frames];

    // The next home is looked for only where he sits in none of the ones before: he is not in two places at once, so
    // everybody beside him is somebody else.
    while (homes.length < MOST_HOMES) {
        // A face of one video can be the most seen one; it must not hide the next group, which comes back.
        const best = groupsOf(open)
            .filter(({ blocks }) => blocks.size >= leastBlocks)
            .sort((a, b) => b.frames.size - a.frames.size)[0];

        // Frames and not faces: two faces at one place in one picture are one visit.
        if (!best || best.frames.size < Math.max(3, LEAST_SHARE * frames.length)) {
            break;
        }

        const face = {
            x: middle(best.boxes.map((box) => box.x)),
            y: middle(best.boxes.map((box) => box.y)),
            width: middle(best.boxes.map((box) => box.width)),
            height: middle(best.boxes.map((box) => box.height)),
        };
        homes.push({ face, count: best.boxes.length, window: windowAround(face) });
        open = open.filter((frame) => !frame.faces.some(({ box }) => sameHome(face, box)));
    }

    return homes;
}

interface Group {
    boxes: Box[];
    blocks: Set<number>;
    frames: Set<FrameNumbers>;
}

function groupsOf(frames: readonly FrameNumbers[]): Group[] {
    const groups: Group[] = [];

    for (const frame of frames) {
        for (const { box } of frame.faces) {
            const group = groups.find((item) => sameHome(item.boxes[Math.floor(item.boxes.length / 2)], box));

            if (group) {
                group.boxes.push(box);
                group.blocks.add(Math.floor(frame.atSec / BLOCK_SEC));
                group.frames.add(frame);
            } else {
                groups.push({
                    boxes: [box],
                    blocks: new Set([Math.floor(frame.atSec / BLOCK_SEC)]),
                    frames: new Set([frame]),
                });
            }
        }
    }

    return groups;
}

export type FaceKey = Exclude<keyof FaceNumbers, "box"> | "size";

/** The streamer in one frame. */
export interface Seen {
    atSec: number;
    home: number;
    face: FaceNumbers;
}

/** The picture of a recording: sparse key frames over all of it, and dense stretches where something was heard. */
export class PictureTrack {
    readonly homes: readonly Home[];
    /** His face in each frame of `frames`, or null. */
    readonly seen: ReadonlyArray<Seen | null>;
    private readonly usuals = new Map<string, { usual: number; spread: number; count: number }>();

    /** In the order of their time. */
    readonly frames: readonly FrameNumbers[];
    private readonly sparse: readonly FrameNumbers[];
    private readonly texts: readonly FrameNumbers[];

    constructor({
        frames,
        sparse = frames,
        homes,
        texts = [],
    }: {
        /** In the order of their time. */
        frames: readonly FrameNumbers[];
        /** The frames that stand for the whole recording, for what is usual. */
        sparse?: readonly FrameNumbers[];
        homes?: readonly Home[];
        /** Moments of which only the zones of a game were read. */
        texts?: readonly FrameNumbers[];
    }) {
        this.frames = frames;
        this.sparse = sparse;
        this.texts = texts;
        this.homes = homes ?? findHomes({ frames: sparse });
        this.seen = frames.map((frame) => this.find(frame));
    }

    private find(frame: FrameNumbers): Seen | null {
        // First a face that sits as it always does: in front of a full camera his window is most of the picture, and the
        // film that he watches in the next scene has faces in it as well.
        return (
            this.faceOf(frame, ({ face }, box) => sameHome(face, box)) ??
            this.faceOf(frame, ({ window }, box) => frame.window !== undefined && inside(box, window))
        );
    }

    private faceOf(frame: FrameNumbers, isHis: (home: Home, box: Box) => boolean): Seen | null {
        for (const [home, own] of this.homes.entries()) {
            const face = frame.faces.find(({ box }) => isHis(own, box));

            if (face) {
                return { atSec: frame.atSec, home, face };
            }
        }

        return null;
    }

    static read(face: FaceNumbers, key: FaceKey): number | null {
        return key === "size" ? face.box.height : (face[key] ?? null);
    }

    /** What is usual for this number while he sits in this place. */
    usual(key: FaceKey, home: number): { usual: number; spread: number; count: number } {
        const id = `${key} ${home}`;
        const known = this.usuals.get(id);

        if (known) {
            return known;
        }

        const values = this.sparse.flatMap((frame) => {
            const seen = this.find(frame);
            const value = seen?.home === home ? PictureTrack.read(seen.face, key) : null;
            return value === null ? [] : [value];
        });
        const found = usualOf(values);
        this.usuals.set(id, found);
        return found;
    }

    /** How far a number of his face stands above his usual, in robust units; null when it was not read. */
    z({ seen, key, floor }: { seen: Seen; key: FaceKey; floor: number }): number | null {
        const value = PictureTrack.read(seen.face, key);
        const { usual, spread, count } = this.usual(key, seen.home);
        return value === null || count < 20 ? null : (value - usual) / Math.max(floor, spread);
    }

    /** Whether the text of this zone was read at all. */
    hasZone(id: string): boolean {
        return [this.frames, this.texts].some((frames) => frames.some(({ zones }) => zones?.[id] !== undefined));
    }

    /** What was read in a zone of the game, in the order of time. An empty reading is one too: nothing stood there. */
    zone(id: string): ZoneReading[] {
        return [this.frames, this.texts]
            .flatMap((frames) =>
                frames.flatMap(({ atSec, zones }) => (zones?.[id] ? [{ atSec, lines: zones[id] }] : []))
            )
            .sort((a, b) => a.atSec - b.atSec);
    }

    /** The index of the first frame at or after a second. */
    indexAt(sec: number): number {
        let low = 0;
        let high = this.frames.length;

        while (low < high) {
            const mid = (low + high) >> 1;

            if (this.frames[mid].atSec < sec) {
                low = mid + 1;
            } else {
                high = mid;
            }
        }

        return low;
    }
}

function inside(box: Box, window: Box): boolean {
    return (
        midX(box) >= window.x &&
        midX(box) <= window.x + window.width &&
        midY(box) >= window.y &&
        midY(box) <= window.y + window.height
    );
}
