import type { VoiceWitness } from "./types";

/**
 * One person sits at the microphone, and one voice lasts there. The person comes from the seats: the channel alone says
 * only that a line came from the microphone, and never who sat there (ADR 0090).
 */
export const alone: VoiceWitness = {
    testify({ voices, room }) {
        const lasting = voices.filter((voice) => voice.seat === "mic" && voice.lasting);
        const [only] = lasting;
        const [person] = room ?? [];
        return only && person && lasting.length === 1 && room?.length === 1
            ? [{ voice: only.voice, person, says: "is", seconds: only.seconds }]
            : [];
    },
};
