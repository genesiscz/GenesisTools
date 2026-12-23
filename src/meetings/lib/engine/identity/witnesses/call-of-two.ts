import { LASTING_SECONDS } from "../../evidence/SharedMicrophone";
import type { VoiceWitness } from "./types";

/**
 * Two people are in the call, and one voice lasts on the call's side. That voice is then the other person. Somebody must
 * speak at the microphone, or the owner can be the voice of the call. Two voices that last there mean a person in the
 * room whom the list does not hold. It says nothing about the microphone: that is `alone`, which needs the seats.
 */
export const callOfTwo: VoiceWitness = {
    testify({ voices, people }) {
        const lasting = (seat: "mic" | "call") => voices.filter((voice) => voice.seat === seat && voice.lasting);
        const [other, ...rest] = people.people.filter((person) => !person.self);
        const [call, ...more] = lasting("call");
        const listed = people.from === "seats" || people.from === "attendance";
        const answered = voices.some((voice) => voice.seat === "mic" && voice.seconds >= LASTING_SECONDS);
        return call && other && listed && !rest.length && !more.length && answered && lasting("mic").length < 2
            ? [{ voice: call.voice, person: other.name, says: "is", seconds: call.seconds }]
            : [];
    },
};
