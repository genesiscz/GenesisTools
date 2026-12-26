import { formatCount } from "@genesiscz/utils/format";
import { type MicrophoneOwner, microphoneOwner } from "@genesiscz/utils/meetings/record";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { FACT_BASES } from "../identity/GroupNaming";
import type { WitnessId } from "../identity/witnesses/registry";
import type { VoiceFact, VoiceFinding } from "./finding";

interface Told {
    readonly person: string;
    /** The person who reads the sentence. */
    readonly self: boolean;
    /** ` for 12 minutes`, or nothing when the fact has no length. */
    readonly long: string;
    readonly owner: MicrophoneOwner;
}

const FACT_WORDS: Record<WitnessId, (fact: Told) => string> = {
    "one-speaker": ({ person, long }) =>
        `The call marked ${person}${long} while this voice spoke, and nearly nobody else.`,
    "mostly-one-speaker": ({ person, long }) => `The call mostly marked ${person}${long} while this voice spoke.`,
    alone: ({ person, self, long, owner }) =>
        `This is the only voice at ${owner.whose} microphone${long}${self ? "" : `, and only ${person} sat there`}.`,
    "call-of-two": ({ person, owner }) =>
        `Only ${owner.who} and ${person} were in the call, and this is the only voice of the call.`,
    "owner-label": ({ owner: { whose } }) =>
        `The transcript gives ${whose} name to this voice, and to no other voice at ${whose} microphone.`,
    transcript: ({ person }) => `The transcript calls this voice ${person}.`,
    muted: ({ person, long }) => `${person} was muted${long} while this voice spoke.`,
    "not-here": ({ person, long }) => `${person} was not in the call${long} while this voice spoke.`,
    "left-over": ({ person }) => `${person} is the only person of the call without a voice.`,
};

function longText(seconds: number | undefined): string {
    if (seconds === undefined) {
        return "";
    }

    return ` for ${seconds < 90 ? formatCount(Math.round(seconds), "second") : formatCount(Math.round(seconds / 60), "minute")}`;
}

/**
 * What each fact of the meeting says of a voice, one sentence for each. `self` is the person at the microphone, and
 * `owner` how the sentences name that person: "you" unless somebody else recorded the meeting.
 */
export function factSentences(
    facts: readonly VoiceFact[],
    { self, owner = microphoneOwner() }: { self?: string; owner?: MicrophoneOwner } = {}
): string[] {
    return facts.map(({ witness, person, seconds }) =>
        FACT_WORDS[witness]({
            person,
            self: self !== undefined && sameName(person, self),
            long: longText(seconds),
            owner,
        })
    );
}

/** The people whom the facts of the meeting name for a voice, each once. */
export function peopleOfFacts({ facts = [] }: Pick<VoiceFinding, "facts">): string[] {
    const names = facts.flatMap((fact) => (fact.says === "is" ? [fact.person] : []));
    return names.filter((name, at) => names.findIndex((other) => sameName(other, name)) === at);
}

/** Whether the facts alone give the name that the sound shows, so that no saved voice sounds like it. */
export function namedByFacts(finding: VoiceFinding | undefined): boolean {
    return finding?.sound !== undefined && FACT_BASES.has(finding.sound.basis) && peopleOfFacts(finding).length > 0;
}
