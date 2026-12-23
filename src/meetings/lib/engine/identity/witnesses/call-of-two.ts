import type { VoiceWitness } from "./types";

/**
 * Two people are in the call, and one voice lasts on each side. The voice of the call is then the other person. It says
 * nothing about the microphone: that is `alone`, which needs the seats.
 */
export const callOfTwo: VoiceWitness = {
    testify({ voices, people }) {
        const lasting = (seat: "mic" | "call") => voices.filter((voice) => voice.seat === seat && voice.lasting);
        const [other, ...rest] = people.people.filter((person) => !person.self);
        const [call, ...more] = lasting("call");
        const listed = people.from === "seats" || people.from === "attendance";
        return call && other && listed && !rest.length && !more.length && lasting("mic").length === 1
            ? [{ voice: call.voice, person: other.name, says: "is", seconds: call.seconds }]
            : [];
    },
};
