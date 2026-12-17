/**
 * What the board says when a drop does not move a card (V-11): the item by its title, why in a person's words, and
 * what to do instead. The store's own reason follows only where the board has no words of its own for the case.
 */
import { namedByTitle, quotedTitle } from "@app/work/ui/lib/refusal";
import { stateFace } from "@app/work/ui/lib/vocab";
import { OPEN_STATES } from "@genesiscz/utils/work/model/vocab";

export interface StateMove {
    ref: string;
    title: string;
    /** The state the card was in. */
    from: string;
    /** The state column it was dropped on. */
    to: string;
    /** The store's lines when it refused the move; empty when the board refuses it itself. */
    said: readonly string[];
}

/** True for a state that is still open work (the store's open states). */
function isOpen(state: string): boolean {
    return OPEN_STATES.some((open) => open === state);
}

function column(state: string): string {
    return stateFace(state).label;
}

/** A drop on a column that no action leads into: Spotted, Fixed. */
export function noWayWords(title: string, to: string): string[] {
    const name = quotedTitle(title);

    if (to === "spotted") {
        return [
            `${name} cannot go back to Spotted: an item is spotted once, when it is reported, and nothing moves it back. To set it aside, open it and snooze it or drop it.`,
        ];
    }

    if (to === "fixed") {
        return [
            `${name} cannot be put in Fixed by a drag: an item is fixed when an agent finishes work that only the owner may close. To close it yourself, drag it to Done and give its proof.`,
        ];
    }

    return [`${name} cannot be moved to ${column(to)} by a drag. Open it to change its state there.`];
}

/** A move the store refused: the board's words for the known cases, else the store's reason with the item's title. */
export function refusedMoveWords(move: StateMove): string[] {
    const name = quotedTitle(move.title);
    const into = column(move.to);
    const now = column(move.from).toLowerCase();

    if (move.from === "fixed" && move.to !== "done" && move.to !== "reopened") {
        return [
            `${name} waits for its owner to confirm it, so it cannot move to ${into}. Drag it to Done to confirm it, or to Reopened to send it back with a reason.`,
        ];
    }

    if (!isOpen(move.from) && move.to !== "reopened") {
        return [`${name} is ${now}, so it cannot move to ${into}. Drag it to Reopened first and say why.`];
    }

    if (isOpen(move.from) && move.to === "reopened") {
        return [`${name} is ${now}, so there is nothing to reopen: only a done, dropped or fixed item reopens.`];
    }

    const said = move.said.map((line) => namedByTitle(line, move.ref, move.title));
    const instead =
        move.to === "done" ? " Open it and click Finish, with its proof." : " Open it to see what it needs.";
    return [`${name} cannot move to ${into}.`, ...said, instead.trim()];
}

/** A move the store took and changed nothing with. `claimedBy`: who holds the claim, in words, for a give-back. */
export function unchangedMoveWords(move: StateMove & { claimedBy?: string }): string[] {
    const name = quotedTitle(move.title);

    if (move.said.length > 0) {
        return move.said.map((line) => namedByTitle(line, move.ref, move.title));
    }

    if (move.from === "active" && move.to === "open") {
        return move.claimedBy === undefined
            ? [`Nobody has claimed ${name}, so there is no claim to give back.`]
            : [
                  `${name} is claimed by ${move.claimedBy}. The board gives back only a claim it made itself: ask them to give it back, or open the item.`,
              ];
    }

    return [`Moving ${name} to ${column(move.to)} changed nothing, so it stays in ${column(move.from)}.`];
}

/** A drop between two columns of a field the board cannot write that way. */
export type FixedField = "worker" | "due" | "severity";

export function fieldMoveWords(title: string, field: FixedField): string[] {
    const name = quotedTitle(title);

    if (field === "worker") {
        return [
            `${name} goes to a worker when a session claims it, so a drop cannot hand it to another one. Open it and use "Give it to a session".`,
        ];
    }

    if (field === "due") {
        return [
            `A due column holds many days, so a drop cannot give ${name} one day. Open it and set its due day, or plan it on the calendar.`,
        ];
    }

    return [
        `${name} keeps its severity once it is judged, and nothing clears one. Drop it on another severity instead.`,
    ];
}
