import { hasWords } from "./screen-lines";
import type { ClipSignal, SignalInput, SignalNeed, SignalSpan } from "./types";

export interface MeasuredSignal {
    signal: ClipSignal;
    /** Why it says nothing: what it reads is not there. Null when it was measured, also when it found nothing. */
    missing: string | null;
    spans: SignalSpan[];
}

const MISSING: Record<SignalNeed, string> = {
    sound: "the sound was not read",
    webcam: "nobody looked at his face, or he shows none",
    picture: "the picture was not read",
    glance: "nobody looked at the smallest picture",
    screen: "the words on the screen were not read",
    words: "there are no words: the site has no captions of it",
    chat: "no chat is saved",
    viewers: "the clips of the viewers were not read",
};

function lacks(input: SignalInput, need: SignalNeed): boolean {
    switch (need) {
        case "sound":
            return !input.tracks?.has("db");
        case "webcam":
            return !input.picture || input.picture.homes.length === 0;
        case "picture":
            return !input.picture && !input.tracks?.has("light");
        case "glance":
            return !input.tracks?.has("light");
        case "screen":
            return !input.picture || !hasWords(input.picture);
        case "words":
        case "chat":
        case "viewers":
            return input[need] === null;
    }
}

/** Why a signal cannot say anything, or null. A zone or a sound that nobody read is not one where nothing happened. */
function missingFor(signal: ClipSignal, input: SignalInput): string | null {
    const need = signal.needs.find((item) => lacks(input, item));

    if (need) {
        return MISSING[need];
    }

    const zone = signal.zones.find(({ id, reads }) =>
        reads === "text" ? !input.picture?.hasZone(id) : !input.tracks?.hasZone(id)
    );

    if (zone) {
        return `the place "${zone.id}" of the game was not read`;
    }

    const sound = signal.sounds.find(({ id }) => !input.tracks?.hasKnown(id));
    return sound ? `nobody listened for the sound "${sound.id}"` : null;
}

/** The signals in an order in which each stands behind the ones that it reads. */
export function inOrder(signals: readonly ClipSignal[]): ClipSignal[] {
    const ordered: ClipSignal[] = [];
    const visit = (signal: ClipSignal, path: readonly string[]) => {
        if (ordered.includes(signal)) {
            return;
        }

        if (path.includes(signal.id)) {
            throw new Error(`The signals wait for each other: ${[...path, signal.id].join(" -> ")}`);
        }

        for (const id of signal.after) {
            const other = signals.find((item) => item.id === id);

            if (other) {
                visit(other, [...path, signal.id]);
            }
        }

        ordered.push(signal);
    };

    for (const signal of signals) {
        visit(signal, []);
    }

    return ordered;
}

/**
 * Runs every signal over what was read. One without its needs is missing with the reason, and never quiet. `known` tells
 * what an earlier and wider look has found for a signal that cannot be read here: the words of the screen are read over a
 * whole recording and not again in each clip of it.
 */
export function measureSignals(
    signals: readonly ClipSignal[],
    input: Omit<SignalInput, "of">,
    known: (id: string) => SignalSpan[] | null = () => null
): MeasuredSignal[] {
    const found = new Map<string, MeasuredSignal>();

    for (const signal of inOrder(signals)) {
        const own: SignalInput = { ...input, of: (id) => found.get(id)?.spans ?? [] };
        const lacking = missingFor(signal, own);
        const before = lacking ? known(signal.id) : null;
        const spans = before ?? (lacking ? [] : signal.measure(own).sort((a, b) => a.fromSec - b.fromSec));
        found.set(signal.id, { signal, missing: before ? null : lacking, spans });
    }

    return signals.flatMap((signal) => found.get(signal.id) ?? []);
}
