import type { CallNode } from "@genesiscz/utils/meetings/call-reading";

/** A node with its way up, which a plain tree does not have. */
export interface PlacedNode {
    node: CallNode;
    parent?: PlacedNode;
}

/** Every node of the windows, each parent before its children. */
export function placedNodes(windows: readonly CallNode[]): PlacedNode[] {
    const placed: PlacedNode[] = [];
    const open: PlacedNode[] = windows.map((node) => ({ node })).reverse();

    for (let next = open.pop(); next; next = open.pop()) {
        placed.push(next);

        for (const child of [...(next.node.children ?? [])].reverse()) {
            open.push({ node: child, parent: next });
        }
    }

    return placed;
}

export function hasAncestor(placed: PlacedNode, matches: (node: CallNode) => boolean): boolean {
    for (let up = placed.parent; up; up = up.parent) {
        if (matches(up.node)) {
            return true;
        }
    }

    return false;
}

/** The drawn texts under a node, in reading order. */
export function textsIn(node: CallNode): string[] {
    return placedNodes([node]).flatMap(({ node: one }) =>
        one.role === "AXStaticText" && one.value ? [one.value] : []
    );
}

/** A person the window shows: a tile, or a row of the people list. */
export interface ShownPerson {
    at: PlacedNode;
    name: string;
    muted?: boolean;
}

/** How far above a mark its tile may be. Past this, a mark belongs to the window and not to a person. */
const MARK_CLIMB = 8;

/**
 * Whose marks these are. The mark may sit on a tile, inside it, or on a box around it, because each app update moves
 * it: the smallest box around the mark that holds a person names them. A box with two people names nobody.
 */
export function markedPeople(
    marks: readonly PlacedNode[],
    people: readonly ShownPerson[]
): { names: string[]; unnamed: number } {
    const namesIn = new Map<CallNode, Set<string>>();

    for (const person of people) {
        for (let up: PlacedNode | undefined = person.at; up; up = up.parent) {
            const names = namesIn.get(up.node) ?? new Set<string>();
            names.add(person.name);
            namesIn.set(up.node, names);
        }
    }

    const names = new Set<string>();
    let unnamed = 0;

    for (const mark of marks) {
        let up: PlacedNode | undefined = mark;

        for (let climbed = 0; up && climbed < MARK_CLIMB && !namesIn.has(up.node); climbed += 1) {
            up = up.parent;
        }

        const found = up ? [...(namesIn.get(up.node) ?? [])] : [];

        if (found.length === 1) {
            names.add(found[0]!);
        } else {
            unnamed += 1;
        }
    }

    return { names: [...names], unnamed };
}

/** Each person once, and muted when any node that shows them says so. */
export function peopleByName(people: readonly ShownPerson[]): { names: string[]; muted: string[] } {
    const muted = new Map<string, boolean>();

    for (const person of people) {
        muted.set(person.name, (muted.get(person.name) ?? false) || person.muted === true);
    }

    return { names: [...muted.keys()], muted: [...muted].flatMap(([name, isMuted]) => (isMuted ? [name] : [])) };
}

/** A class name that marks a speaker, and when it was last seen to do so. A new mark is one more row. */
export interface SpeakerMark {
    className: string;
    seen: string;
}

export function markedNodes(placed: readonly PlacedNode[], marks: readonly SpeakerMark[]): PlacedNode[] {
    const known = new Set(marks.map((mark) => mark.className));
    return placed.filter(({ node }) => node.classes?.some((name) => known.has(name)));
}
