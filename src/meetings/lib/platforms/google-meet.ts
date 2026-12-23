import type { CallFacts, CallObserver } from "@genesiscz/utils/meetings/call-reading";
import type { MeetingPlatform } from "@genesiscz/utils/meetings/platform";
import {
    ICON_WORDS,
    markedNodes,
    markedPeople,
    type PlacedNode,
    peopleByName,
    placedNodes,
    type ShownPerson,
    type SpeakerMark,
    textsIn,
} from "./call-nodes";

/** The class Meet puts on a tile's voice indicator while that person speaks. Meet renames its classes at will. */
const MEET_MARKS: readonly SpeakerMark[] = [{ className: "kssMZb", seen: "2026-12-22" }];

/** The people panel, when somebody opened it. This reader never opens it. */
const PEOPLE_PANEL = /^(?:participants|contributors|in (?:the )?(?:call|meeting)|účastníci|přispěvatelé|v hovoru)$/iu;
const LEAVE = /^(?:leave call|end call|opustit hovor|ukončit hovor)$/iu;
/**
 * A person's microphone button says what a press would do, so "Unmute" is on a muted person. Like the words of Teams,
 * these are not proven on a real call yet.
 */
const MUTED_BUTTON = /unmute|zrušit ztlumení|zapnout mikrofon/iu;
const UNMUTED_BUTTON = /\bmute\b|ztlumit|vypnout mikrofon/iu;
/** The buttons over a tile name its person. */
const TILE_BUTTONS = [
    /^(?:pin|unpin) (.+?)(?: (?:to|from) your main screen)?$/iu,
    /^more options for (.+)$/iu,
    /^mute (.+?)['’]s microphone$/iu,
    /^you can['’]t (?:remotely )?(?:unmute|mute) (.+?)(?:['’]s microphone)?$/iu,
];
/**
 * Meet draws its icons as the words of an icon font ("mic_off"). An icon that the list does not have yet has mostly
 * this form, and it must not become a speaker's name.
 */
const UNKNOWN_ICON = /^[a-z]+(?:_[a-z0-9]+)+$/;
const isIcon = (text: string) => ICON_WORDS.has(text) || UNKNOWN_ICON.test(text);
/** How far above a mark its tile may be, when only a drawn text names the person. */
const TEXT_CLIMB = 6;

function panelPeople(placed: readonly PlacedNode[]): ShownPerson[] {
    return placed.flatMap((one) => {
        const { node } = one;
        const inList = one.parent?.node.role === "AXList" && PEOPLE_PANEL.test(one.parent.node.label ?? "");

        if (!inList || !node.label) {
            return [];
        }

        const buttons = placedNodes([node]).flatMap(({ node: inner }) =>
            inner.role === "AXButton" && inner.label ? [inner.label] : []
        );
        const muted = buttons.some((label) => MUTED_BUTTON.test(label));
        const unmuted = !muted && buttons.some((label) => UNMUTED_BUTTON.test(label));
        return [{ at: one, name: node.label, ...(muted || unmuted ? { muted } : {}) }];
    });
}

function tilePeople(placed: readonly PlacedNode[]): ShownPerson[] {
    return placed.flatMap((one) => {
        const label = one.node.role === "AXButton" ? one.node.label : undefined;
        const name = label && TILE_BUTTONS.map((words) => words.exec(label)?.[1]).find(Boolean);
        return name ? [{ at: one, name }] : [];
    });
}

/** The person of a mark whose tile has no button: the first drawn text beside it that is no icon. */
function textPerson(mark: PlacedNode): ShownPerson | undefined {
    let up: PlacedNode | undefined = mark;

    for (let climbed = 0; up && climbed <= TEXT_CLIMB; climbed += 1) {
        const name = textsIn(up.node).find((text) => text.trim().length > 1 && !isIcon(text));

        if (name) {
            return { at: up, name };
        }

        up = up.parent;
    }

    return undefined;
}

export const googleMeetObserver: CallObserver = {
    bundleIds: ["com.google.Chrome", "com.brave.Browser", "com.microsoft.edgemac", "company.thebrowser.Browser"],
    url: /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}/,

    read(tree): CallFacts | null {
        if (!tree.url || !this.url?.test(tree.url)) {
            return null;
        }

        const placed = placedNodes(tree.windows);
        // A panel row repeats a person of a tile, so a mark in the panel names them too.
        const listed = [...panelPeople(placed), ...tilePeople(placed)];
        const marks = markedNodes(placed, MEET_MARKS);
        const inCall = placed.some(({ node }) => node.role === "AXButton" && LEAVE.test(node.label ?? ""));

        if (!inCall && marks.length === 0) {
            return null;
        }

        if (!tree.complete) {
            return { speaking: null, muted: null, people: null, reason: "partial-tree" };
        }

        const named = markedPeople(marks, listed);
        const texts = named.unnamed === 0 ? [] : marks.filter((mark) => markedPeople([mark], listed).unnamed > 0);
        const byText = texts.map(textPerson);
        const speaking = [...new Set([...named.names, ...byText.flatMap((person) => (person ? [person.name] : []))])];
        const { names, muted } = peopleByName(listed);

        return {
            // A part of the speakers would read as all of them, and one of them as the only one.
            ...(byText.includes(undefined) ? { speaking: null, reason: "partial-tree" as const } : { speaking }),
            muted: listed.some((person) => person.muted !== undefined) ? muted : null,
            people: names.length > 0 ? names : null,
        };
    },
};

/**
 * Google Meet in a browser. Wispr reads its speaking indicator (measured 2026-11-02: 64 to 878 readings per meeting),
 * but nothing on this Mac keeps who joined or left when.
 */
export const googleMeetPlatform: MeetingPlatform = {
    id: "google-meet",
    label: "Google Meet",
    capabilities: { attendance: "none", speaking: true },
    sourceNames: ["google_meet"],
    observer: googleMeetObserver,

    async attendance() {
        return null;
    },
};
