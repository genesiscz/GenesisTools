import type { CallNode } from "@genesiscz/utils/meetings/call-reading";

/**
 * The words of the icon font that a web call app draws its buttons with. A closed list, because a person's account name
 * can have the same form ("john_smith").
 */
export const ICON_WORDS: ReadonlySet<string> = new Set(
    `add_reaction apps arrow_back arrow_drop_down auto_awesome back_hand call_end cast celebration chat chat_bubble check
    close closed_caption closed_caption_disabled closed_caption_off computer_arrow_up devices do_not_disturb_on
    domain_disabled error expand_less expand_more frame_person frame_person_off fullscreen fullscreen_exit grid_view
    group groups info keep keep_off keep_public keyboard_arrow_down keyboard_arrow_up lock lock_person meeting_room
    mic mic_external_off mic_none mic_off mood more_horiz more_time more_vert open_in_full open_in_new pan_tool people
    person_add picture_in_picture picture_in_picture_alt present_to_all push_pin radio_button_checked record_voice_over
    remove_circle screen_share search sentiment_satisfied settings shield_person speaker_notes spatial_audio_off
    stop_screen_share video_camera_front videocam videocam_off visibility visibility_off visual_effects volume_off
    volume_up warning`
        .split(/\s+/)
        .filter(Boolean)
);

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

/** The ancestor-or-self of a node that is one of these, the nearest first. */
function nearest(from: PlacedNode, nodes: ReadonlySet<CallNode>): PlacedNode | undefined {
    for (let up: PlacedNode | undefined = from; up; up = up.parent) {
        if (nodes.has(up.node)) {
            return up;
        }
    }

    return undefined;
}

/**
 * Whose marks these are. A mark names the person of the tile it is in, or of the one tile it is drawn around. A person
 * beside it is another tile, also when this mark's own tile shows no name, so then the mark names nobody.
 */
export function markedPeople(
    marks: readonly PlacedNode[],
    people: readonly ShownPerson[],
    /** The tiles of the window, also those that show no name. */
    tiles: readonly PlacedNode[] = []
): { names: string[]; unnamed: number } {
    const namesIn = new Map<CallNode, Set<string>>();
    const ownTiles = new Set([...people.map((person) => person.at), ...tiles].map((tile) => tile.node));
    const named = new Set(people.map((person) => person.at.node));
    const holdsNameless = new Set<CallNode>();

    for (const person of people) {
        for (let up: PlacedNode | undefined = person.at; up; up = up.parent) {
            const names = namesIn.get(up.node) ?? new Set<string>();
            names.add(person.name);
            namesIn.set(up.node, names);
        }
    }

    for (const tile of tiles) {
        for (let up: PlacedNode | undefined = named.has(tile.node) ? undefined : tile; up; up = up.parent) {
            holdsNameless.add(up.node);
        }
    }

    const names = new Set<string>();
    let unnamed = 0;

    for (const mark of marks) {
        const tile = nearest(mark, ownTiles);
        const around = tile?.node ?? (holdsNameless.has(mark.node) ? undefined : mark.node);
        const found = around ? [...(namesIn.get(around) ?? [])] : [];

        if (found.length === 1) {
            names.add(found[0]!);
        } else {
            unnamed += 1;
        }
    }

    return { names: [...names], unnamed };
}

/**
 * Each person once, and muted when any node that shows them says so. Null muted: somebody's microphone was not read, and
 * a list without them would say that they are not muted.
 */
export function peopleByName(people: readonly ShownPerson[]): { names: string[]; muted: string[] | null } {
    const muted = new Map<string, boolean | undefined>();

    for (const person of people) {
        const known = muted.get(person.name);
        muted.set(person.name, person.muted === undefined ? known : known === true || person.muted);
    }

    const isComplete = muted.size > 0 && [...muted.values()].every((one) => one !== undefined);
    return {
        names: [...muted.keys()],
        muted: isComplete ? [...muted].flatMap(([name, isMuted]) => (isMuted ? [name] : [])) : null,
    };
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
