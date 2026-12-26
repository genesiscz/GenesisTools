import type { WordsWitnessName } from "@genesiscz/utils/meetings/config";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { ModelScope } from "../../models/types";
import type { LineLabel } from "../../speaker-labels/types";
import type { VoiceGroups } from "../../voice-names";
import type { MicrophoneVoice } from "../evidence/SharedMicrophone";
import { type AnsweredVoice, CONTESTED_MOST, refusedFor, withAnsweredVoices } from "../identity/AnsweredVoices";
import { FACT_BASES, type GroupName, groupBand, SURE_CONFIDENCE } from "../identity/GroupNaming";
import { mainVoiceConfidence } from "../identity/MainVoice";
import type { Said } from "../identity/witnesses/verdict";
import { type JoinedName, joinWitnesses, soundName } from "./agreement";
import { type VoiceFinding, voiceFinding } from "./finding";
import type { PossiblePeople } from "./people";
import { rulesWitness } from "./rules";
import type { WordsInput, WordsName, WordsPerson, WordsWitness } from "./types";

/** One voice of a recording with what both witnesses say about it. */
export interface NamedVoice {
    readonly voice: string;
    readonly name: JoinedName;
    readonly finding: VoiceFinding;
    /** The speech the grouping gave the voice. */
    readonly seconds: number;
    /** What the voice is called when nothing decided in this meeting counts, and whether that name is sure. */
    readonly withoutAnswers?: { readonly name: JoinedName; readonly sure: boolean };
    /**
     * The facts of the meeting name the person, or lines that somebody named here do, and no saved voice is theirs yet:
     * one answer gives the first.
     */
    readonly firstSample?: boolean;
    /** Whom a person took off the voice. No rule may show them on its lines again. */
    readonly refused?: readonly string[];
    /** How many answers disagreed with `name` about a line that does not sound like this voice. */
    readonly contested?: number;
}

export interface VoiceNames {
    readonly voices: ReadonlyMap<string, NamedVoice>;
    /** The voice of each line: its own group, else its main voice. */
    readonly lines: ReadonlyMap<number, string>;
    /** Everybody who may be in the meeting: the other choices of a question. */
    readonly people: readonly string[];
    /** The person who recorded the meeting. */
    readonly self?: string;
}

export interface NameVoicesInput {
    readonly witness: Exclude<WordsWitnessName, "off">;
    readonly language: string;
    readonly people: PossiblePeople;
    readonly profiled: readonly WordsPerson[];
    readonly transcript: ReadonlyArray<{ readonly text: string }>;
    readonly groups: VoiceGroups;
    readonly sound: readonly GroupName[];
    /** The sound's names from the samples of other meetings and from the call alone. */
    readonly withoutAnswers?: readonly GroupName[];
    /** Whose each voice at the microphone is, while no seat says who sits there. */
    readonly microphone?: ReadonlyMap<string, MicrophoneVoice>;
    /** What a person said of the voices of this meeting. */
    readonly answered?: ReadonlyMap<string, AnsweredVoice>;
    /** Whether two names are one person. */
    readonly same?: (a: string, b: string) => boolean;
    /** What the facts of the meeting say of each voice, already joined into `sound`. */
    readonly said?: readonly Said[];
    /** Whether a saved voice of the person exists. Absent: nobody asks for a first one. */
    readonly sampled?: (person: string) => boolean;
    readonly scope: ModelScope;
    /** Asked after the rules, and only when `witness` is `model`. */
    readonly model: () => WordsWitness;
}

/** Witnesses that name a voice after the microphone rule left it without a name. */
const AFTER_MICROPHONE: ReadonlySet<GroupName["basis"]> = new Set(["everybody", "transcript", "owner-label"]);

/**
 * The sound's name of a voice at a microphone without seats is the one the microphone rule gives. A voice it leaves
 * open keeps the name of a witness that was asked after it.
 */
function withMicrophoneNames(
    sound: readonly GroupName[],
    microphone: ReadonlyMap<string, MicrophoneVoice> | undefined
): readonly GroupName[] {
    if (!microphone) {
        return sound;
    }

    const heard = new Map(sound.map((name) => [name.group, name]));
    return [
        ...sound.filter(({ group, basis }) => {
            const voice = microphone.get(group);
            return !voice || (!voice.name && AFTER_MICROPHONE.has(basis));
        }),
        ...[...microphone].flatMap(([group, { name }]): GroupName[] => {
            const own = heard.get(group);
            // An answer that shares the name of the sound never makes the voice less certain.
            const agrees = name?.basis === "answered" && own?.basis === "answered" && own.person === name.person;
            return name
                ? [
                      {
                          group,
                          cosine: 0,
                          normalised: 0,
                          lead: 0,
                          outcome: "guess",
                          ...name,
                          ...(agrees ? { confidence: Math.max(name.confidence, own.confidence) } : {}),
                      },
                  ]
                : [];
        }),
    ];
}

/**
 * The voices in the order they first speak, which gives an unnamed one its number (`Person 1`). A voice that owns no
 * line and only leads mixed ones comes after them.
 */
function firstHeard(groups: VoiceGroups): string[] {
    const byLine = ([a]: [number, unknown], [b]: [number, unknown]) => a - b;
    const lines = [...groups.lines].sort(byLine).map(([, voice]) => voice);
    const mains = [...(groups.mains ?? [])].sort(byLine).map(([, { group }]) => group);
    return [...new Set([...lines, ...mains])];
}

/**
 * Names whole voices with two witnesses: the sound (`sound`, the group names of the voice pass) and the words. The
 * rules always run first; a model sees only the voices the two leave open. The result is a guess for every voice, and
 * a voice nobody can name has a number instead of a blank.
 */
export async function nameVoices(
    input: NameVoicesInput
): Promise<{ names: VoiceNames; notes: string[]; calls: string[] }> {
    const { groups, people, microphone, answered, same = sameName } = input;
    const refused = refusedFor(answered, same);
    const sound = withAnsweredVoices(withMicrophoneNames(input.sound, microphone), answered, {
        same,
        ownRule: (voice) => microphone?.has(voice) ?? false,
    });
    const words: WordsInput = {
        language: input.language,
        people: input.profiled,
        open: people.from === "voices",
        lines: input.transcript.map(({ text }, line) => {
            const voice = groups.lines.get(line);
            const side = (voice === undefined ? undefined : groups.voices.get(voice)?.seat) ?? "call";
            return { line, side, text, ...(voice === undefined ? {} : { voice }) };
        }),
        ...(microphone ? { microphone: new Map([...microphone].map(([voice, heard]) => [voice, heard.voice])) } : {}),
    };
    const isOwner = (name: string) => people.people.some((person) => person.self && sameName(person.name, name));
    const order = firstHeard(groups);
    const said = new Map<string, WordsName>();
    const by = new Map<string, WordsWitnessName>();
    const hear = (names: readonly WordsName[], witness: WordsWitnessName) => {
        for (const name of names) {
            // The sound heard somebody else there, and a model does not know that.
            const other = microphone?.get(name.voice)?.voice === "other";
            if (name.person !== undefined && ((other && isOwner(name.person)) || refused(name.voice, name.person))) {
                continue;
            }

            said.set(name.voice, name);
            by.set(name.voice, witness);
        }
    };
    const joined = () => new Map(joinWitnesses(sound, [...said.values()]).map((name) => [name.voice, name]));
    const notes: string[] = [];
    const calls: string[] = [];
    hear((await rulesWitness.name(words, input.scope)).names, "rules");
    let result = joined();
    if (input.witness === "model") {
        // A voice that owns no line has no words to show a model.
        const speaking = new Set(groups.lines.values());
        const open = new Set(order.filter((voice) => speaking.has(voice) && result.get(voice)?.agreement !== "agreed"));
        if (open.size > 0) {
            const reading = await input.model().name(words, input.scope, open);
            hear(reading.names, "model");
            result = joined();
            notes.push(...(reading.note ? [reading.note] : []));
            calls.push(...(reading.call ? [reading.call] : []));
        }
    }

    const heard = new Map(sound.map((name) => [name.group, name]));
    const alone = new Map((input.withoutAnswers ?? []).map((name) => [name.group, soundName(name)]));
    const joinedAlone = new Map(
        joinWitnesses(input.withoutAnswers ?? [], [...said.values()]).map((name) => [name.voice, name])
    );
    const withoutAnswers = (voice: string): Pick<NamedVoice, "withoutAnswers"> => {
        const name = joinedAlone.get(voice);
        const own = alone.get(voice);
        const sure =
            name?.agreement === "agreed" ||
            (name?.agreement === "voice-only" && own !== undefined && groupBand(own) === "sure");
        return name ? { withoutAnswers: { name, sure } } : {};
    };
    const facts = Map.groupBy(input.said ?? [], (one) => one.voice);
    const voices = new Map<string, NamedVoice>();
    let unnamed = 0;
    for (const voice of order) {
        const joinedName = result.get(voice) ?? { voice, agreement: "neither" as const, confidence: 0 };
        const { unproven, refused: names = [] } = answered?.get(voice) ?? {};
        const { person: shown } = joinedName;
        const contested = unproven && shown !== undefined && names.some((one) => same(one, shown)) && unproven.answers;
        const name = contested
            ? {
                  ...joinedName,
                  agreement: "conflict" as const,
                  confidence: Math.min(CONTESTED_MOST, joinedName.confidence),
              }
            : joinedName;
        const shownAs = name.person === undefined ? `Person ${++unnamed}` : undefined;
        const own = heard.get(voice);
        const candidates = [own?.person, said.get(voice)?.person];
        const byFacts = own?.witnessed === true && FACT_BASES.has(own.basis) && name.agreement === "voice-only";
        // A name that a person gave to single lines names the voice here, and may have taught no sound at all.
        const byAnswers =
            own?.basis === "answered" &&
            own.person !== undefined &&
            name.person !== undefined &&
            sameName(own.person, name.person);
        const first = (byFacts || byAnswers) && input.sampled?.(own!.person!) === false;
        voices.set(voice, {
            voice,
            name,
            seconds: groups.voices.get(voice)?.seconds ?? 0,
            ...withoutAnswers(voice),
            ...(first ? { firstSample: true } : {}),
            ...(names.length > 0 && !unproven ? { refused: names } : {}),
            ...(contested ? { contested } : {}),
            finding: voiceFinding({
                joined: name,
                sound: own,
                // Who it is not matters only where somebody was named: a long meeting rules many people out.
                said: facts
                    .get(voice)
                    ?.filter(
                        (one) =>
                            one.says === "is" ||
                            candidates.some((person) => person !== undefined && sameName(person, one.person))
                    ),
                words: said.get(voice),
                by: by.get(voice) ?? "rules",
                people: people.from,
                ...(shownAs ? { shownAs } : {}),
            }),
        });
    }

    const lines = new Map<number, string>();
    for (const [line, { group }] of groups.mains ?? []) {
        lines.set(line, group);
    }

    for (const [line, voice] of groups.lines) {
        lines.set(line, voice);
    }

    const self = people.people.find((person) => person.self)?.name;
    return {
        names: {
            voices,
            lines,
            people: people.people.map((person) => person.name),
            ...(self === undefined ? {} : { self }),
        },
        notes,
        calls,
    };
}

/** Samples of the same side or answers in this meeting name the voice for sure, and the words do not contradict them. */
export function soundIsSure({ name, finding }: Pick<NamedVoice, "name" | "finding">): boolean {
    return name.agreement === "voice-only" && finding.sound !== undefined && groupBand(finding.sound) === "sure";
}

/**
 * A label that names its line by itself, or cuts it at its voice turns, says more about that line than its voice. Not
 * when a person took that name off the voice, or doubted it: the same saved samples stand behind both.
 */
function standsAlone(label: LineLabel, voice: NamedVoice): boolean {
    const { person } = label;
    const doubted =
        person !== undefined &&
        ((voice.refused ?? []).some((name) => sameName(name, person)) ||
            (voice.contested !== undefined && voice.name.person !== undefined && sameName(voice.name.person, person)));
    return label.turns !== undefined || (person !== undefined && !label.reviewOnly && !doubted);
}

/**
 * The labels of the voice pass with the name of each whole voice: every line of a voice takes the voice's guess and
 * what both witnesses said. A label that names its line by itself stays. No label from here applies a name.
 */
export function voiceLabels(labels: readonly LineLabel[], names: VoiceNames, groups: VoiceGroups): LineLabel[] {
    const byLine = new Map(labels.map((label) => [label.index, label]));
    for (const [index, voice] of names.lines) {
        const old = byLine.get(index);
        const named = names.voices.get(voice);
        const seat = groups.voices.get(voice)?.seat;
        if (!named || !seat || (old && standsAlone(old, named))) {
            continue;
        }

        const main = groups.lines.has(index) ? undefined : groups.mains?.get(index);
        const { person, agreement } = named.name;
        const heard = main ?? groups.own?.get(index);
        const score = heard ? mainVoiceConfidence(named.name.confidence, heard) : named.name.confidence;
        const answered = named.finding.sound?.basis === "answered";
        const sure = agreement === "agreed" || soundIsSure(named);
        byLine.set(index, {
            labeler: "voice",
            index,
            seat,
            ...(person === undefined ? {} : { person, score, voiceConfidence: named.name.confidence }),
            band: sure && score >= SURE_CONFIDENCE ? "sure" : "check",
            voiceGroup: voice,
            ...(main ? { mainVoice: main.share } : {}),
            ...(main?.channel ? { channel: main.channel } : {}),
            ...(answered ? { groupBasis: "answered" as const } : {}),
            // The line's own sound for another person stays beside the name of the voice.
            ...(old?.voiceGroup === voice && old.next && person !== undefined ? { next: old.next } : {}),
            witnesses: named.finding,
            ...(named.refused ? { refused: named.refused } : {}),
            ...(named.contested === undefined ? {} : { contested: true }),
            reviewOnly: true,
            reason: person === undefined ? "below-gate" : "named",
        });
    }

    return [...byLine.values()].sort((a, b) => a.index - b.index);
}
