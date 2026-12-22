import { TRANSCRIPT_NAME } from "./transcript";
import type { VoiceWitness } from "./types";

/**
 * Several voices last at the microphone, and the source program gives the owner's name to one of them and to nearly no
 * other. A source that hears only the channel gives his name to all of them, and then this says nothing (ADR 0090).
 */
export const ownerLabel: VoiceWitness = {
    testify({ voices, people, transcript, isOwnerLabel, labelPerson }) {
        const self = people.people.find((person) => person.self)?.name;
        const here = voices.filter((voice) => voice.seat === "mic");
        const lasting = here.filter((voice) => voice.lasting);
        if (self === undefined || lasting.length < 2) {
            return [];
        }

        const labels = (lines: readonly number[]) => lines.map((line) => transcript[line]?.speaker ?? "");
        const written = labels(here.flatMap((voice) => voice.lines)).filter(isOwnerLabel).length;
        return lasting.flatMap(({ voice, lines }) => {
            const all = labels(lines);
            const own = all.filter(isOwnerLabel).length;
            const named = own + all.filter((label) => labelPerson(label) !== undefined).length;
            return own >= TRANSCRIPT_NAME.lines &&
                own >= named * TRANSCRIPT_NAME.ofNamed &&
                own >= all.length * TRANSCRIPT_NAME.ofVoice &&
                own >= written * TRANSCRIPT_NAME.ofName
                ? [{ voice, person: self, says: "is" }]
                : [];
        });
    },
};
