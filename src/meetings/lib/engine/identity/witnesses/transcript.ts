import { isAnonymousSpeaker } from "@genesiscz/utils/transcribe/apply";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { VoiceGroups } from "../../../voice-names";
import type { GroupName } from "../GroupNaming";
import type { VoiceWitness } from "./types";

/**
 * When a source's name names a whole voice (ADR 0088, item 12). In 26 meetings the source's name was the right one for
 * all 17 voices that pass, 12 of them judged by ear. With the last share under 0.7 it was right for 2 of 6: a source
 * that gives one name to two voices is wrong about one of them.
 */
export const TRANSCRIPT_NAME = {
    /** The fewest lines with the name. */
    lines: 5,
    /** Its share of the lines of the voice that hold any name. A numbered speaker is the source that does not know. */
    ofNamed: 0.8,
    /** Its share of all lines of the voice. */
    ofVoice: 0.5,
    /** The voice's share of all lines on which the source writes this name. */
    ofName: 0.7,
    /** One source alone never says more than this. */
    most: 0.85,
} as const;

/**
 * Names voices after the name that the source program wrote on their lines. The owner's name never counts: a source
 * writes it on every line it takes for the owner's microphone, whoever speaks there.
 */
export function nameGroupsByTranscript(options: {
    groups: VoiceGroups;
    /** The source's label of each line. */
    transcript: ReadonlyArray<{ readonly speaker: string }>;
    /** The voices that nobody named yet. */
    open: ReadonlySet<string>;
    /** The person a label stands for, or undefined when the label is nobody, the owner or no person at all. */
    personOf: (label: string) => string | undefined;
    /** The record's renames of the source's labels. */
    labels?: Readonly<Record<string, string>>;
}): GroupName[] {
    const counts = new Map<string, Map<string, number>>();
    const written = new Map<string, number>();
    const size = new Map<string, { lines: number; named: number }>();
    for (const [index, group] of options.groups.lines) {
        const label = options.transcript[index]?.speaker ?? "";
        const own = size.get(group) ?? { lines: 0, named: 0 };
        own.lines += 1;
        const shown = writtenLabel(options.labels ?? {}, label);
        own.named += shown && !isAnonymousSpeaker(shown) ? 1 : 0;
        size.set(group, own);
        const person = options.personOf(label);
        if (person === undefined) {
            continue;
        }

        const names = counts.get(group) ?? new Map<string, number>();
        names.set(person, (names.get(person) ?? 0) + 1);
        counts.set(group, names);
        written.set(person, (written.get(person) ?? 0) + 1);
    }

    return [...counts].flatMap(([group, names]): GroupName[] => {
        const [top, next] = [...names].sort((a, b) => b[1] - a[1]);
        const { lines, named } = size.get(group)!;
        if (
            !options.open.has(group) ||
            !top ||
            top[1] < TRANSCRIPT_NAME.lines ||
            top[1] < named * TRANSCRIPT_NAME.ofNamed ||
            top[1] < lines * TRANSCRIPT_NAME.ofVoice ||
            top[1] < written.get(top[0])! * TRANSCRIPT_NAME.ofName
        ) {
            return [];
        }

        return [
            {
                group,
                person: top[0],
                cosine: 0,
                normalised: 0,
                lead: (top[1] - (next?.[1] ?? 0)) / named,
                confidence: Math.min(TRANSCRIPT_NAME.most, (top[1] + 1) / (named + 2)),
                outcome: "guess",
                basis: "transcript",
            },
        ];
    });
}

/** What a line's label says after the record's renames. */
function writtenLabel(labels: Readonly<Record<string, string>>, label: string): string {
    return Object.hasOwn(labels, label) ? labels[label]! : label.trim();
}

/** A source's draft calls whoever speaks at the microphone this. */
const DRAFT_SELF = /^me$/iu;

/** Whether the source calls the owner on this line. */
export function ownerLabelOf(options: {
    labels: Readonly<Record<string, string>>;
    selfName?: string;
    personName: (name: string) => string;
}): (label: string) => boolean {
    const { labels, selfName, personName } = options;
    const self = selfName === undefined ? undefined : personName(selfName);
    return (label) => {
        const written = writtenLabel(labels, label);
        return (
            DRAFT_SELF.test(written) || (self !== undefined && written !== "" && sameName(personName(written), self))
        );
    };
}

/** Reads a source's label as a person: a label the record renamed is that person, and the owner is nobody here. */
export function transcriptPerson(options: {
    labels: Readonly<Record<string, string>>;
    selfName?: string;
    excluded: (name: string) => boolean;
    personName: (name: string) => string;
}): (label: string) => string | undefined {
    const { labels, selfName, personName } = options;
    const self = selfName === undefined ? undefined : personName(selfName);
    return (label) => {
        const written = writtenLabel(labels, label);
        if (!written || isAnonymousSpeaker(written) || DRAFT_SELF.test(written) || options.excluded(written)) {
            return undefined;
        }

        const person = personName(written);
        return self !== undefined && sameName(person, self) ? undefined : person;
    };
}

/** The name that the source program wrote on the lines of one voice, and on no other voice. */
export const transcript: VoiceWitness = {
    testify({ groups, transcript, labelPerson, labels }) {
        return nameGroupsByTranscript({
            groups,
            transcript,
            open: new Set(groups.voices.keys()),
            personOf: labelPerson,
            labels,
        }).map(({ group, person, confidence }) => ({ voice: group, person: person!, says: "is", confidence }));
    },
};
