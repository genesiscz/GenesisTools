import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { markedAlone } from "./facts";
import { sharedSeconds } from "./spans";
import type { MeetingFacts, Testimony, VoiceWitness } from "./types";

export const ONE_SPEAKER = {
    /** The fewest seconds of the voice under the mark of the person. A few seconds are a late mark of somebody else. */
    seconds: 15,
    /** The person's part of all the voice's seconds under the mark of one person. */
    ofVoice: 0.85,
    /** From this part on, and under `ofVoice`, the name is only a guess: somebody else may use that account too. */
    mostly: 0.7,
    /** The voice's part of all the person's marked seconds on a voice. Under it several people use that account. */
    ofPerson: 0.7,
} as const;

/** The person that the call window marked alone while a voice of the call spoke, with the person's part of the marks. */
function markedOn(facts: MeetingFacts): Array<Testimony & { readonly ofVoice: number }> {
    const self = facts.people.people.find((person) => person.self)?.name;
    const marks = [...markedAlone(facts)].filter(([person]) => self === undefined || !sameName(person, self));
    const calls = facts.voices.filter((voice) => voice.seat === "call");
    const seconds = calls.map(({ speech }) => marks.map(([, spans]) => sharedSeconds(speech, spans)));
    return calls.flatMap(({ voice, lasting }, row) => {
        const own = seconds[row]!;
        const best = own.indexOf(Math.max(...own));
        const top = own[best] ?? 0;
        const all = own.reduce((sum, value) => sum + value, 0);
        const ofPerson = seconds.reduce((sum, other) => sum + (other[best] ?? 0), 0);
        return lasting && top >= ONE_SPEAKER.seconds && top >= ofPerson * ONE_SPEAKER.ofPerson
            ? [{ voice, person: marks[best]![0], says: "is", seconds: top, ofVoice: top / all }]
            : [];
    });
}

const testimony = ({ voice, person, says, seconds }: Testimony): Testimony => ({ voice, person, says, seconds });

/**
 * While this voice speaks alone, the call window marks one person and nearly nobody else. Only voices of the call: a
 * mark comes late and stays on, so it also falls on whoever answers at the microphone.
 */
export const oneSpeaker: VoiceWitness = {
    testify: (facts) =>
        markedOn(facts)
            .filter(({ ofVoice }) => ofVoice >= ONE_SPEAKER.ofVoice)
            .map(testimony),
};

/** The same with more marks of other people in between. */
export const mostlyOneSpeaker: VoiceWitness = {
    testify: (facts) =>
        markedOn(facts)
            .filter(({ ofVoice }) => ofVoice >= ONE_SPEAKER.mostly && ofVoice < ONE_SPEAKER.ofVoice)
            .map(testimony),
};
