import type { HeldCue, SoundCue } from "./catalog";
import type { CuedText, Manner } from "./read";

/** How an engine writes each part of a text in its own marks. An empty answer leaves the part out. */
export interface MarkWriter {
    pause(seconds: number): string;
    sound(cue: SoundCue): string;
    /** Words between two stars. */
    stress(words: string): string;
    /** A stretch with its stressed words written already. */
    speech(text: string, manner: Manner): string;
}

export function writeMarks({ pieces }: CuedText, marks: MarkWriter): string {
    return pieces
        .map((piece) => {
            if (piece.is === "pause") {
                return marks.pause(piece.seconds);
            }

            if (piece.is === "sound") {
                return marks.sound(piece.cue);
            }

            let text = "";
            let at = 0;

            for (const { from, to } of piece.stressed) {
                text += piece.text.slice(at, from) + marks.stress(piece.text.slice(from, to));
                at = to;
            }

            return marks.speech(text + piece.text.slice(at), piece.manner);
        })
        .filter(Boolean)
        .join(" ");
}

/** How an engine that reads a direction in square brackets names each cue, and what it writes for the rest. */
export interface BracketTags extends Pick<MarkWriter, "pause" | "stress"> {
    tags: Readonly<Record<HeldCue | SoundCue, string>>;
}

export function writeBracketTags(script: CuedText, { tags, pause, stress }: BracketTags): string {
    let last = "";
    return writeMarks(script, {
        pause,
        stress,
        sound: (cue) => `[${tags[cue]}]`,
        speech: (text, manner) => {
            // A tag holds until the delivery changes, so it is written only where it does. Nothing ends one but another.
            const held = Object.values(manner)
                .map(({ cue, strength }) => `[${strength === "plain" ? "" : `${strength} `}${tags[cue]}]`)
                .join(" ");
            const changes = held !== last;
            last = held;
            return [changes ? held || "[normal]" : "", text].filter(Boolean).join(" ");
        },
    });
}
