import type { CallFacts, CallNode, CallObserver } from "@genesiscz/utils/meetings/call-reading";
import {
    hasAncestor,
    markedNodes,
    markedPeople,
    type PlacedNode,
    peopleByName,
    placedNodes,
    type ShownPerson,
    type SpeakerMark,
    textsIn,
} from "./call-nodes";

/** The class Teams puts on the frame of a tile while that person speaks. */
const TEAMS_MARKS: readonly SpeakerMark[] = [{ className: "vdi-frame-occlusion", seen: "2026-12-22" }];

/** DOM ids of the controls that only a running call has. */
const CALL_CONTROL = /^(?:hangup-button|callingButtons-showMoreBtn|microphone-button|video-button|roster-button)$/;

/**
 * The words Teams writes after a name in a tile's or a row's label ("Bob Example, muted, Context menu is available"),
 * in English and Czech. They are not proven on a real call yet: `tools meetings call-window --dump` shows them.
 */
const MUTED =
    /^(?:muted|(?:microphone|mic)(?: is)? (?:off|muted)|ztlumen[ýáoí]?|mikrofon(?: je)? (?:vypnut[ýo]?|ztlumen[ýo]?))$/iu;
const UNMUTED = /^(?:unmuted|(?:microphone|mic)(?: is)? on|neztlumen[ýáoí]?|mikrofon(?: je)? zapnut[ýo]?)$/iu;
const OTHER_STATES =
    /^(?:context menu(?: is)? available|has context menu|(?:video|camera)(?: is)? (?:on|off)|(?:co-)?organi[sz]er|presenter|attendee|guest|external|unfamiliar|raised hand|hand raised|pinned|spotlighted|místní nabídka je k dispozici|(?:video|kamera)(?: je)? (?:zapnut[éýao]?|vypnut[éýao]?)|organizátor(?:ka)?|prezentující|účastní(?:k|ce)|host|externí|zvednutá ruka)$/iu;
const isState = (words: string) => MUTED.test(words) || UNMUTED.test(words) || OTHER_STATES.test(words);

const ROSTER = /attendees|participants|people|účastníci|lidé/iu;
/** A tile is a picture of a person; an entry of an open menu has the same role and is one text line high. */
const TILE_MIN_HEIGHT = 60;

/** The name and the state words of a label. A name can hold a comma itself ("Example, Bob"). */
function labelParts(label: string, node: CallNode): { name: string; states: string[] } {
    const parts = label.split(/,\s*/).map((part) => part.trim());
    const firstState = parts.findIndex(isState);
    const written = (firstState === -1 ? parts : parts.slice(0, firstState)).join(", ");
    // The tile's own name tag is the name without any word this table does not know.
    const tag = textsIn(node)
        .filter((text) => text.length > 1 && label.startsWith(text) && !isState(text))
        .sort((a, b) => b.length - a.length)[0];
    return { name: tag ?? written, states: firstState === -1 ? [] : parts.slice(firstState) };
}

function inRoster(placed: PlacedNode): boolean {
    return hasAncestor(placed, (node) => node.role === "AXOutline" && ROSTER.test(node.label ?? ""));
}

function isTile({ node }: PlacedNode): boolean {
    return node.role === "AXMenuItem" && (node.frame?.[3] ?? 0) >= TILE_MIN_HEIGHT;
}

function personAt(placed: PlacedNode): ShownPerson | undefined {
    const { node } = placed;

    if (!node.label) {
        return undefined;
    }

    const isRow = node.role === "AXRow";

    if (!isRow && node.role !== "AXMenuItem" && node.role !== "AXGroup") {
        return undefined;
    }

    const { name, states } = labelParts(node.label, node);
    const muted = states.some((words) => MUTED.test(words));
    const voiceKnown = muted || states.some((words) => UNMUTED.test(words));

    if (!name || isState(name)) {
        return undefined;
    }

    if (isRow) {
        // The list also has people who were invited and are not in the call. Only a person in the call has a microphone.
        return inRoster(placed) && voiceKnown ? { at: placed, name, muted } : undefined;
    }

    // A label with state words and no "muted" is a person who is not muted. Without any, nothing was read.
    return states.length > 0 || isTile(placed)
        ? { at: placed, name, ...(states.length > 0 ? { muted } : {}) }
        : undefined;
}

const UNREAD = { speaking: null, muted: null, people: null };

export const teamsObserver: CallObserver = {
    bundleIds: ["com.microsoft.teams2"],

    read(tree): CallFacts | null {
        const placed = placedNodes(tree.windows);
        const marks = markedNodes(placed, TEAMS_MARKS);

        if (marks.length === 0 && !placed.some(({ node }) => node.id && CALL_CONTROL.test(node.id))) {
            return null;
        }

        const people = placed.flatMap((one) => personAt(one) ?? []);

        if (!tree.complete || people.length === 0) {
            return { ...UNREAD, reason: "partial-tree" };
        }

        const { names, muted } = peopleByName(people);
        const speaking = markedPeople(marks, people, placed.filter(isTile));

        return {
            // Somebody speaks and the window does not say who: that is not "nobody", and a part of the speakers
            // would read as all of them.
            ...(speaking.unnamed > 0
                ? { speaking: null, reason: "partial-tree" as const }
                : { speaking: speaking.names }),
            muted,
            people: names,
        };
    },
};
