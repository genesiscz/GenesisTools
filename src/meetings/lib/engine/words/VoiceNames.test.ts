import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import {
    type MeetingItem,
    MeetingStore,
    meetingItemSchema,
    meetingRecordSchema,
    microphoneOwner,
} from "@genesiscz/utils/meetings/record";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import type { VoiceLibrarySnapshot } from "@genesiscz/utils/meetings/voice-library";
import { Storage } from "@genesiscz/utils/storage/storage";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { OpenedMeeting } from "../../opened-meeting";
import { answerQuestion } from "../../question-answers";
import type { QuestionItem } from "../../questions";
import { questionView } from "../../questions";
import { reviewRow } from "../../review-rows";
import { shareQuestion } from "../../shared-voices/evidence";
import { showText } from "../../show-text";
import { saveSourceCopy } from "../../source-copy";
import { sourceRefOf } from "../../sources";
import type { LineLabel } from "../../speaker-labels/types";
import { applySuggestionChanges, type SuggestInputs } from "../../suggest";
import { correctTranscript } from "../../transcript-corrections";
import type { VoiceGroups } from "../../voice-names";
import { OWNER_VOICE_CONFIDENCE } from "../evidence/SharedMicrophone";
import { type AnsweredVoice, answeredVoices, withoutRefusedNames } from "../identity/AnsweredVoices";
import { nameGroupsByCall, withCallNames } from "../identity/CallGroupNames";
import { type GroupName, groupBand } from "../identity/GroupNaming";
import { CHANNEL_CONFIDENCE, type LentVoice } from "../identity/MainVoice";
import { factVoices } from "../identity/witnesses/facts";
import { WITNESS_IDS, WITNESS_LIMITS, type WitnessId, witnesses } from "../identity/witnesses/registry";
import { nameGroupsByTranscript, transcriptPerson } from "../identity/witnesses/transcript";
import type { MeetingFacts } from "../identity/witnesses/types";
import { nameByFacts, type Said } from "../identity/witnesses/verdict";
import type { Hearing } from "../input/RecordingObservations";
import { samePerson } from "../learning/heard-voice";
import { MeetingEngine } from "../MeetingEngine";
import { contradictionOf } from "../review/contradiction";
import { ASK_MIN_SECONDS } from "../review/WholeVoiceQuestions";
import { AGREED_MOST, joinWitnesses, WORDS_MOST } from "./agreement";
import { voiceFindingOf } from "./finding";
import { nameMeetingVoices } from "./MeetingVoices";
import { wordProfiles } from "./ProfileCache";
import { possiblePeople, speechOutputNames } from "./people";
import { PROFILE_MIN_LINES, profileFeatures, wordProfile } from "./profile";
import { voiceReportSchema, voiceReports } from "./report";
import type { WordsName, WordsPerson, WordsRule, WordsWitness } from "./types";
import { type NameVoicesInput, nameVoices, soundIsSure, type VoiceNames, voiceLabels } from "./VoiceNames";
import { factSentences } from "./why";

const OWNER = "Bob Vzorný";
const ALICE = "Alice Příkladová";
const TOMAS = "Tomáš Zkušební";
const START = "2026-03-02T09:00:00Z";

const sound = (group: string, person: string | undefined, rest: Partial<GroupName> = {}): GroupName => ({
    group,
    ...(person ? { person } : {}),
    cosine: 0.6,
    normalised: 3,
    lead: 1,
    confidence: 0.8,
    outcome: person ? "guess" : "unknown",
    ...rest,
});
/** A line that one voice speaks alone from end to end. */
const singleHearing = (line: {
    index: number;
    fromSec: number;
    toSec: number;
    voice: string;
    groups: VoiceGroups;
}): Hearing => ({
    index: line.index,
    fromSec: line.fromSec,
    toSec: line.toSec,
    side: line.groups.voices.get(line.voice)!.seat,
    kind: "single",
    group: line.voice,
    verified: true,
    digest: "",
    samples: 8,
    share: 1,
    seconds: 8,
    intervals: [{ fromSample: 0, toSample: 8, reason: "clean", masks: ["speech"], groups: [line.voice] }],
});
const says = (voice: string, person: string, rule: WordsRule, confidence = 0.8): WordsName => ({
    voice,
    person,
    confidence,
    reasons: [{ rule, lines: [0] }],
});

describe("joinWitnesses", () => {
    const join = (heard: GroupName | undefined, words: WordsName | undefined) =>
        joinWitnesses(heard ? [heard] : [], words ? [words] : [])[0];

    test("two witnesses for one person agree, one alone or two for different people do not", () => {
        const agreed = join(sound("v", ALICE), says("v", ALICE, "answers-a-call"));
        expect(agreed).toMatchObject({ person: ALICE, agreement: "agreed" });
        expect(agreed!.confidence).toBeCloseTo(0.96);
        expect(join(sound("v", ALICE, { confidence: 0.95 }), says("v", ALICE, "own-verbs", 0.9))!.confidence).toBe(
            AGREED_MOST
        );
        expect(join(sound("v", ALICE), undefined)).toMatchObject({ person: ALICE, agreement: "voice-only" });
        expect(join(sound("v", undefined), says("v", ALICE, "word-profile"))).toMatchObject({
            person: ALICE,
            agreement: "words-only",
        });
        expect(join(sound("v", undefined), says("v", ALICE, "answers-a-call", 1))!.confidence).toBe(WORDS_MOST);
        expect(join(sound("v", undefined), undefined)).toEqual({ voice: "v", agreement: "neither", confidence: 0 });
        const conflict = join(sound("v", ALICE, { confidence: 0.6 }), says("v", TOMAS, "answers-a-call", 0.9));
        expect(conflict).toMatchObject({ person: TOMAS, agreement: "conflict" });
        expect(conflict!.confidence).toBeLessThan(0.9);
    });

    test("the owner's microphone is a reason only for the owner's own matched voice", () => {
        const seat = says("v", OWNER, "owner-microphone");
        expect(join(sound("v", OWNER), seat)?.agreement).toBe("agreed");
        // Left over is no match with the owner's samples, and another person's voice is not contradicted by the seat.
        expect(join(sound("v", OWNER, { basis: "elimination" }), seat)?.agreement).toBe("voice-only");
        expect(join(sound("v", ALICE), seat)).toMatchObject({ person: ALICE, agreement: "voice-only" });
    });

    test("lines a person named for the voice outrank the words", () => {
        expect(join(sound("v", ALICE, { basis: "answered" }), says("v", TOMAS, "answers-a-call", 0.95))).toEqual({
            voice: "v",
            person: ALICE,
            agreement: "voice-only",
            confidence: 0.8,
        });
    });
});

describe("the call's display", () => {
    const groups = talk([...Array(8).fill(["C1", "Ano."]), ...Array(6).fill(["R1", "Ne."])]).groups;
    const line = (index: number, speaking: Record<string, number>, rest: Partial<LineEvidence> = {}): LineEvidence => ({
        index,
        startSec: index * 10,
        endSec: index * 10 + 8,
        label: "Speaker",
        text: "Ano.",
        speaking,
        ...rest,
    });
    const named = (lines: LineEvidence[]) =>
        nameGroupsByCall({ groups, lines, selfName: OWNER, personName: (who) => who });

    test("names a call voice from the person shown on most of its lines, never a microphone voice", () => {
        const shown = (count: number, person: string, from = 0) =>
            Array.from({ length: count }, (_, at) => line(from + at, { [person]: 3, [OWNER]: 5 }));
        expect(named([...shown(6, ALICE), ...shown(6, ALICE, 8)])).toMatchObject([
            { group: "C1", person: ALICE, basis: "call", outcome: "guess" },
        ]);
        expect(named(shown(4, ALICE))).toEqual([]);
        expect(named([...shown(5, ALICE), ...shown(3, TOMAS, 5)])).toEqual([]);
        expect(named(shown(6, ALICE).map((one) => ({ ...one, speakingUnknown: true })))).toEqual([]);
    });

    test("fills a voice without a match and never replaces a match or an answer", () => {
        const call = [sound("a", ALICE, { basis: "call", confidence: 0.85 })];
        expect(withCallNames([sound("a", undefined)], call)).toEqual(call);
        expect(withCallNames([sound("a", TOMAS, { basis: "elimination" })], call)).toEqual(call);
        expect(withCallNames([sound("a", TOMAS)], call)).toEqual([sound("a", TOMAS)]);
        expect(withCallNames([sound("a", ALICE)], call)[0]!.confidence).toBe(0.85);
        expect(withCallNames([], call)).toEqual(call);
    });
});

describe("the source's own names", () => {
    const { groups } = talk([...Array(8).fill(["C1", "Ano."]), ...Array(8).fill(["R1", "Ne."])]);
    const named = (labels: string[], open = ["C1", "R1"], renamed: Record<string, string> = {}) =>
        nameGroupsByTranscript({
            groups,
            transcript: labels.map((speaker) => ({ speaker })),
            open: new Set(open),
            personOf: transcriptPerson({
                labels: renamed,
                selfName: OWNER,
                excluded: () => false,
                personName: (who) => who,
            }),
        }).map(({ group, person }) => [group, person]);
    const lines = (...parts: Array<[string, number]>) => parts.flatMap(([label, count]) => Array(count).fill(label));

    test("one name on most lines of a voice names it, and a numbered speaker is no other name", () => {
        expect(named(lines([ALICE, 8], ["Speaker 2", 8]))).toEqual([["C1", ALICE]]);
        expect(named(lines([ALICE, 5], ["Speaker 4", 3], ["Speaker 2", 8]))).toEqual([["C1", ALICE]]);
        expect(named(lines([ALICE, 6], [TOMAS, 2], ["Speaker 2", 8]))).toEqual([]);
        expect(named(lines([ALICE, 4], ["Speaker 2", 12]))).toEqual([]);
        expect(named(lines([ALICE, 8], ["Speaker 2", 8]), ["R1"])).toEqual([]);
    });

    test("a name that the source writes on two voices names neither", () => {
        expect(named(lines([ALICE, 16]))).toEqual([]);
        expect(named(lines([ALICE, 10], ["Speaker 2", 6]))).toEqual([["C1", ALICE]]);
    });

    test("the owner's name and the draft's Me name nobody, and a renamed label is the person", () => {
        expect(named(lines([OWNER, 8], ["Me", 8]))).toEqual([]);
        expect(named(lines(["Ali", 8], ["Speaker 2", 8]), undefined, { Ali: ALICE })).toEqual([["C1", ALICE]]);
    });

    test("a renamed numbered speaker counts as a written name, so a voice split between two people names neither", () => {
        const renamed = { "Speaker 1": ALICE, "Speaker 3": TOMAS };
        const transcript = lines(["Speaker 1", 4], ["Speaker 3", 4], ["Speaker 2", 8]).map((speaker) => ({ speaker }));
        const personOf = transcriptPerson({ labels: renamed, excluded: () => false, personName: (who) => who });
        const open = new Set(["C1"]);
        const found = (part: number) =>
            nameGroupsByTranscript({
                groups,
                transcript: [...Array(part).fill({ speaker: "Speaker 1" }), ...transcript.slice(part)],
                open,
                personOf,
                labels: renamed,
            }).map(({ person }) => person);

        expect(found(5)).toEqual([]);
        expect(found(8)).toEqual([ALICE]);
    });
});

describe("the facts of a meeting", () => {
    const CYRIL = "Cyril Vymyšlený";
    /** Twelve lines of 8 seconds for each voice, one voice after the other, each heard alone from end to end. */
    const meeting = (voices: readonly string[]) => {
        const { groups, transcript } = talk(voices.flatMap((voice) => Array(12).fill([voice, "Ano."])));
        const hearings = transcript.map(({ startSec, endSec }, index) =>
            singleHearing({ index, fromSec: startSec, toSec: endSec, voice: groups.lines.get(index)!, groups })
        );
        return { groups, transcript, voices: factVoices(groups, hearings) };
    };
    const factsOf = (voices: readonly string[], rest: Partial<MeetingFacts> = {}): MeetingFacts => ({
        ...meeting(voices),
        marks: [],
        people: {
            from: "attendance",
            people: [
                { name: OWNER, self: true },
                { name: ALICE, self: false },
                { name: TOMAS, self: false },
            ],
        },
        personOf: (name) => (name === "Room 3" ? undefined : name),
        labelPerson: (label) => (label.startsWith("Speaker") || label === OWNER ? undefined : label),
        isOwnerLabel: (label) => label === OWNER,
        named: new Map(),
        ...rest,
    });
    /** One mark for each line from `from`, by the person it shows. */
    const marks = (from: number, ...parts: Array<[string | string[], number]>) =>
        parts
            .flatMap(([who, count]) => Array<string | string[]>(count).fill(who))
            .map((who, at) => {
                const tSec = (from + at) * 10;
                return { tSec, speaking: [who].flat(), validUntilSec: tSec + 8 };
            });
    const says = (witness: WitnessId, facts: MeetingFacts) =>
        witnesses[witness].witness.testify(facts).map(({ voice, person, says: how }) => [voice, how, person]);
    const labels = (...parts: Array<[string, number]>) =>
        parts.flatMap(([speaker, count]) => Array(count).fill({ speaker, text: "Ano." }));

    test("a line that its own sound took from a voice adds no speech to it", () => {
        const { groups, transcript } = talk(Array(4).fill(["C1", "Ano."]));
        const hearings = transcript.map(({ startSec, endSec }, index) =>
            singleHearing({ index, fromSec: startSec, toSec: endSec, voice: "C1", groups })
        );
        const speech = (rows: typeof hearings) => factVoices(groups, rows)[0]!.speech.length;
        const moved = hearings.map((row, index) => (index === 0 ? row : { ...row, movedFrom: "C1" }));

        const likeNone = hearings.map((row, index) =>
            index === 0 ? row : { ...row, main: { group: "C1", share: 1, seconds: 2, nearness: 0.1 } }
        );

        expect(speech(moved)).toBe(1);
        expect(speech(likeNone)).toBe(1);
        expect(speech(hearings)).toBeGreaterThan(1);
    });

    test("a witness names alone only with enough right voices behind it", () => {
        for (const id of WITNESS_IDS) {
            const { measured, power } = witnesses[id];
            const share = measured.right / measured.judged;
            expect([id, share >= WITNESS_LIMITS.guess]).toEqual([id, true]);
            const enough = measured.judged >= WITNESS_LIMITS.judged && share >= WITNESS_LIMITS.name;
            expect([id, power !== "names" || enough]).toEqual([id, true]);
        }
    });

    test("one person marked while a voice of the call speaks is that voice, and a shared account is nobody", () => {
        const seen = (rows: MeetingFacts["marks"], voices = ["C1", "C2"]) => factsOf(voices, { marks: rows });
        expect(says("one-speaker", seen(marks(0, [ALICE, 12], [TOMAS, 12])))).toEqual([
            ["C1", "is", ALICE],
            ["C2", "is", TOMAS],
        ]);
        // One account on two voices, a mark of two people, a room, and one short late mark.
        expect(says("one-speaker", seen(marks(0, [ALICE, 24])))).toEqual([]);
        expect(says("one-speaker", seen(marks(0, [[ALICE, TOMAS], 12])))).toEqual([]);
        expect(says("one-speaker", seen(marks(0, ["Room 3", 12])))).toEqual([]);
        expect(says("one-speaker", seen(marks(0, [ALICE, 1])))).toEqual([]);
        // The marks of the call also fall on whoever answers at the microphone.
        expect(says("one-speaker", seen(marks(0, [ALICE, 12]), ["R1"]))).toEqual([]);
        // Every fourth mark is somebody else: that is a guess, and no more.
        const mixed = seen(marks(0, [ALICE, 9], [TOMAS, 3]), ["C1"]);
        expect(says("one-speaker", mixed)).toEqual([]);
        expect(says("mostly-one-speaker", mixed)).toEqual([["C1", "is", ALICE]]);
    });

    test("the only voice at the microphone is the one person who sits there, and nobody without the seats", () => {
        expect(says("alone", factsOf(["R1", "C1"], { room: [ALICE] }))).toEqual([["R1", "is", ALICE]]);
        expect(says("alone", factsOf(["R1", "C1"]))).toEqual([]);
        expect(says("alone", factsOf(["R1", "R2"], { room: [ALICE] }))).toEqual([]);
        expect(says("alone", factsOf(["R1"], { room: [ALICE, OWNER] }))).toEqual([]);
        expect(says("alone", factsOf(["R1"], { room: [undefined] }))).toEqual([]);
    });

    test("in a call of two the voice of the call is the other person", () => {
        const two = {
            from: "attendance" as const,
            people: [
                { name: OWNER, self: true },
                { name: ALICE, self: false },
            ],
        };
        expect(says("call-of-two", factsOf(["R1", "C1"], { people: two }))).toEqual([["C1", "is", ALICE]]);
        expect(says("call-of-two", factsOf(["R1", "C1", "C2"], { people: two }))).toEqual([]);
        expect(says("call-of-two", factsOf(["R1", "C1"]))).toEqual([]);
        expect(says("call-of-two", factsOf(["R1", "C1"], { people: { ...two, from: "project" } }))).toEqual([]);

        // Somebody must answer at the microphone. Two voices that last there are one person more than the list holds.
        const beside = (lasting: boolean) => {
            const facts = factsOf(["R1", "R2", "C1"], { people: two });
            return {
                ...facts,
                voices: facts.voices.map((voice) => (voice.seat === "mic" ? { ...voice, lasting } : voice)),
            };
        };
        expect(says("call-of-two", beside(false))).toEqual([["C1", "is", ALICE]]);
        expect(says("call-of-two", beside(true))).toEqual([]);
        expect(says("call-of-two", factsOf(["C1"], { people: two }))).toEqual([]);
    });

    test("the owner's name on one of two voices at the microphone is the owner, and on both it says nothing", () => {
        const written = (...parts: Array<[string, number]>) => factsOf(["R1", "R2"], { transcript: labels(...parts) });
        expect(says("owner-label", written([OWNER, 12], ["Speaker 2", 12]))).toEqual([["R1", "is", OWNER]]);
        expect(says("owner-label", written([OWNER, 24]))).toEqual([]);
        expect(says("owner-label", factsOf(["R1"], { transcript: labels([OWNER, 12]) }))).toEqual([]);
    });

    test("who is muted or away while a voice of the call speaks is not that voice", () => {
        const muted = [{ tSec: 0, speaking: [], muted: [ALICE] }];
        expect(says("muted", factsOf(["C1"], { marks: muted }))).toEqual([["C1", "is-not", ALICE]]);
        // Somebody in the room mutes their own computer and speaks into the owner's microphone.
        expect(says("muted", factsOf(["R1"], { marks: muted }))).toEqual([]);
        // Muted for 40 of its 96 seconds is too small a part, and a voice of 24 seconds is too short.
        const back = [...muted, { tSec: 50, speaking: [], muted: [] }];
        expect(says("muted", factsOf(["C1"], { marks: back }))).toEqual([]);
        const facts = factsOf(["C1"], { marks: muted });
        const short = facts.voices.map((voice) => ({ ...voice, speech: voice.speech.slice(0, 3) }));
        expect(says("muted", { ...facts, voices: short })).toEqual([]);
        const stays = [
            { name: ALICE, fromSec: 100, toSec: 240 },
            { name: TOMAS, fromSec: 0, toSec: 240 },
        ];
        expect(says("not-here", factsOf(["C1", "C2"], { stays }))).toEqual([["C1", "is-not", ALICE]]);
        // A join or a leave that was only seen later says nothing about the time before or after it.
        const seenLate = [{ name: ALICE, fromSec: 100, toSec: 240, joinedAtExact: false }];
        expect(says("not-here", factsOf(["C1", "C2"], { stays: seenLate }))).toEqual([]);
        const leftLate = [{ name: ALICE, fromSec: 0, toSec: 1, leftAtExact: false }];
        expect(says("not-here", factsOf(["C1", "C2"], { stays: leftLate }))).toEqual([]);
    });

    test("the last voice of the call is the last person, unless the call showed somebody else", () => {
        const named = new Map([["C1", ALICE]]);
        expect(says("left-over", factsOf(["C1", "C2"], { named }))).toEqual([["C2", "is", TOMAS]]);
        expect(says("left-over", factsOf(["C1", "C2"], { named: new Map() }))).toEqual([]);
        const guest = [{ tSec: 0, speaking: [CYRIL] }];
        expect(says("left-over", factsOf(["C1", "C2"], { named, marks: guest }))).toEqual([]);
        const away = [{ name: CYRIL, fromSec: 0, toSec: 60 }];
        expect(says("left-over", factsOf(["C1", "C2"], { named, marks: guest, stays: away }))).toEqual([
            ["C2", "is", TOMAS],
        ]);
    });

    test("the last person is only proposed: the voice keeps no name", () => {
        const facts = factsOf(["C1", "C2"], { marks: marks(0, [ALICE, 12]) });
        const { names, said } = nameByFacts({ facts, sound: [], usable: () => true });
        expect(names.map(({ group }) => group)).toEqual(["C1"]);
        expect(said).toContainEqual(expect.objectContaining({ voice: "C2", person: TOMAS, witness: "left-over" }));
    });

    const joined = (facts: MeetingFacts, heard: GroupName[] = []) =>
        nameByFacts({ facts, sound: heard, usable: () => true }).names;
    const marked = factsOf(["C1", "C2"], { marks: marks(0, [ALICE, 12]) });

    test("two facts for one person are surer than each, and two people for one voice name nobody", () => {
        const two = {
            from: "attendance" as const,
            people: [
                { name: OWNER, self: true },
                { name: ALICE, self: false },
            ],
        };
        const callOf = (who: string) =>
            joined(factsOf(["R1", "C1"], { people: two, marks: marks(12, [who, 8], [CYRIL, who === ALICE ? 3 : 0]) }));
        const [both] = callOf(ALICE);
        // `mostly-one-speaker` and `call-of-two` only guess alone.
        expect(both).toMatchObject({ group: "C1", person: ALICE, witnessed: true });
        const [alone] = joined(factsOf(["R1", "C1"], { people: two }));
        expect(alone!.witnessed).toBeUndefined();
        expect(both!.confidence).toBeGreaterThan(alone!.confidence);
        expect(callOf(TOMAS)).toEqual([]);
    });

    test("a fact raises a guess or an answer, never replaces an answer or a sure match, and takes a ruled out guess", () => {
        const guess = (person: string, rest: Partial<GroupName> = {}) =>
            sound("C1", person, { confidence: 0.6, basis: "any-seat", ...rest });
        const first = (heard: GroupName, facts = marked) => joined(facts, [heard]).find(({ group }) => group === "C1");
        expect(first(guess(ALICE))).toMatchObject({ person: ALICE, basis: "any-seat", witnessed: true });
        expect(first(guess(ALICE))!.confidence).toBeGreaterThan(0.9);
        const answer = guess(TOMAS, { basis: "answered" });
        expect(first(answer)).toEqual(answer);
        // An answer about one or two lines and the call that marks the same person are sure together, so nobody is asked.
        const shared = first({ ...answer, person: ALICE });
        expect(shared).toEqual({ ...answer, person: ALICE, confidence: expect.any(Number) });
        expect(shared!.confidence).toBeGreaterThan(0.9);
        expect(groupBand(shared!)).toBe("sure");
        const match = guess(TOMAS, { basis: undefined, confidence: 0.9 });
        expect(first(match)).toEqual(match);
        const silent = factsOf(["C1"], { marks: [{ tSec: 0, speaking: [], muted: [TOMAS] }] });
        expect(first(guess(TOMAS), silent)).toMatchObject({ outcome: "unknown" });
        expect(first(match, silent)).toEqual(match);
        // A fact that rules the guess out leaves the voice to the fact that names somebody.
        const both = factsOf(["C1"], {
            marks: [{ tSec: -1, speaking: [], muted: [TOMAS], validUntilSec: 0 }, ...marks(0, [ALICE, 12])],
        });
        expect(first(guess(TOMAS), both)).toMatchObject({ person: ALICE, basis: "call" });
    });
});

describe("possiblePeople", () => {
    const record = (rest: Record<string, unknown> = {}) =>
        meetingRecordSchema.parse({
            id: "planning",
            title: "Planning",
            start: START,
            createdAt: START,
            createdBy: "new",
            participants: [{ name: OWNER, self: true }],
            items: [],
            ...rest,
        });
    const list = ({
        from,
        project = [],
        voices = [],
        participants = [],
    }: {
        from: ReturnType<typeof record>;
        project?: string[];
        voices?: string[];
        participants?: string[];
    }) =>
        possiblePeople({
            voices,
            record: from,
            participants: participants.map((name) => ({ name })),
            project: project.map((name) => ({ name })),
            excluded: (name) => name === "Mluvící Počítač",
            personName: (name) => name,
        });

    test("takes the first source that names somebody besides the owner", () => {
        const calendar = { calendar: { from: "test", attendees: ["Karel Kalendář"] } };
        expect(
            list({
                from: record({ ...calendar, participants: [{ name: OWNER, self: true }, { name: ALICE }] }),
                project: [TOMAS],
            })
        ).toEqual({
            from: "attendance",
            people: [
                { name: OWNER, self: true },
                { name: ALICE, self: false },
            ],
        });
        expect(list({ from: record(calendar), project: [TOMAS] })).toEqual({
            from: "project",
            people: [
                { name: TOMAS, self: false },
                { name: OWNER, self: true },
            ],
        });
        expect(list({ from: record(calendar) }).from).toBe("calendar");
        expect(list({ from: record() })).toEqual({ from: "nobody", people: [{ name: OWNER, self: true }] });
        // The people the sound recognised come last, and the owner's own voice alone is no list.
        expect(list({ from: record(calendar), voices: [ALICE] }).from).toBe("calendar");
        expect(list({ from: record(), voices: [ALICE, OWNER] })).toEqual({
            from: "voices",
            people: [
                { name: ALICE, self: false },
                { name: OWNER, self: true },
            ],
        });
        expect(list({ from: record(), voices: [OWNER] }).from).toBe("nobody");
    });

    test("a nickname of the source that the record renamed is the person of the rename, once", () => {
        const renamed = record({ speakers: { labels: { Ali: ALICE } } });
        expect(list({ from: renamed, participants: ["Ali", OWNER, ALICE] }).people.map(({ name }) => name)).toEqual([
            OWNER,
            ALICE,
        ]);
        expect(list({ from: record(), participants: ["Ali"] }).people.map(({ name }) => name)).toEqual([OWNER, "Ali"]);
    });

    test("this Mac's own voice is nobody, and alone it does not hide the next source", () => {
        const spoken = record({ participants: [{ name: OWNER, self: true }, { name: "Mluvící Počítač" }] });
        expect(list({ from: spoken, project: [TOMAS] })).toMatchObject({ from: "project" });
        expect(list({ from: spoken }).people.map(({ name }) => name)).toEqual([OWNER]);
    });

    test("a name that stands only on lines this Mac spoke is its own voice; one line of real speech keeps a person", () => {
        const line = (at: number, text: string) => ({
            speaker: "Voice",
            timestamp: "00:00",
            startSec: at,
            endSec: at + 4,
            text,
        });
        const transcript = [line(20, "Sestavení je hotové"), line(60, "Sestavení je hotové"), line(90, "Já to vezmu.")];
        const named = (person: string, fromSec: number, toSec: number) => ({
            id: `a${fromSec}`,
            label: "Voice",
            fromSec,
            toSec,
            person,
            by: "user",
            at: START,
        });
        const isOutput = speechOutputNames({
            record: record({
                speakers: { assignments: [named("Mluvící Počítač", 20, 24), named(TOMAS, 60, 94)] },
            }),
            meeting: { transcript, start: START },
            calls: [20, 60].map((at) => ({ ts: Date.parse(START) + at * 1000, text: "Sestavení je hotové" })),
        });
        expect([isOutput("Mluvící Počítač"), isOutput(TOMAS), isOutput(ALICE)]).toEqual([true, false, false]);
    });
});

/** Each row: voice, text. Lines are ten seconds apart and eight long; `?` is a line without a voice. */
function talk(rows: ReadonlyArray<readonly [string, string]>) {
    const transcript = rows.map(([, text], at) => ({
        speaker: "Speaker",
        startSec: at * 10,
        endSec: at * 10 + 8,
        text,
    }));
    const voiced = rows.flatMap(([voice], at) => (voice === "?" ? [] : [[at, voice] as const]));
    const groups: VoiceGroups = {
        voices: new Map(
            [...new Set(voiced.map(([, voice]) => voice))].map((voice) => [
                voice,
                {
                    group: voice,
                    seat: voice.startsWith("R") ? ("mic" as const) : ("call" as const),
                    track: "system",
                    vector: [1],
                    model: "m",
                    seconds: 8 * voiced.filter(([, other]) => other === voice).length,
                },
            ])
        ),
        lines: new Map(voiced),
    };
    return { transcript, groups };
}

const PLANNING = talk([
    ["R1", "Tomáši, jak to vypadá s tím nasazením?"],
    ["C1", "Já jsem to včera dodělal, chybí jenom testy."],
    ["R1", "Dobře. Alice, a co ty?"],
    ["C2", "Já jsem psala tu dokumentaci a potom jsem volala zákazníkovi."],
    ["R1", "Super. Tomáši, stihneš to do pátku?"],
    ["C1", "Stihnu, ale Alice mi musí poslat ty texty."],
    ["C2", "Poslala jsem je ráno."],
    ["C3", "Já to nevím."],
    ["R1", "Tak jo, Tomáši, díky."],
    ["C1", "Není zač, Bobe."],
    ["C3", "Možná zítra."],
    ["C3", "Uvidíme podle počasí."],
    ["C3", "Dneska už asi ne."],
]);
const PEOPLE: WordsPerson[] = [
    { name: OWNER, self: true },
    { name: ALICE, self: false },
    { name: TOMAS, self: false },
];

function name(options: Partial<NameVoicesInput> & Pick<NameVoicesInput, "sound">) {
    return nameVoices({
        witness: "rules",
        language: "cs",
        people: { from: "attendance", people: PEOPLE },
        profiled: PEOPLE,
        ...PLANNING,
        scope: { meeting: "planning", signal: new AbortController().signal },
        model: () => {
            throw new Error("a model was asked");
        },
        ...options,
    });
}

const states = (names: VoiceNames) =>
    Object.fromEntries(
        [...names.voices].map(([voice, { name: joined }]) => [voice, [joined.agreement, joined.person]])
    );

const HEARD = [sound("R1", OWNER), sound("C1", TOMAS), sound("C2", TOMAS), sound("C3", undefined)];

describe("nameVoices", () => {
    test("gives each voice a state, a person or a number, and the reasons", async () => {
        const { names } = await name({ sound: HEARD });
        expect(states(names)).toEqual({
            R1: ["agreed", OWNER],
            C1: ["agreed", TOMAS],
            C2: ["conflict", expect.any(String)],
            C3: ["neither", undefined],
        });
        expect(names.voices.get("C3")!.finding).toEqual({
            state: "neither",
            people: "attendance",
            shownAs: "Person 1",
        });
        const { sound: heard, words } = names.voices.get("C2")!.finding;
        expect([heard?.person, words?.person, words?.by]).toEqual([TOMAS, ALICE, "rules"]);
        expect(words!.reasons.every(({ lines }) => lines.length <= 3)).toBe(true);
    });

    test("asks the model once, and only about the voices the rules leave open", async () => {
        const asked: string[][] = [];
        const model = (answer: Awaited<ReturnType<WordsWitness["name"]>>) => (): WordsWitness => ({
            id: "model",
            name: async (_input, _scope, open) => {
                asked.push([...open!]);
                return answer;
            },
        });
        const named = await name({
            sound: HEARD,
            witness: "model",
            model: model({ names: [says("C2", ALICE, "model", 0.9)] }),
        });
        expect(asked).toEqual([["C2", "C3"]]);
        expect(named.names.voices.get("C2")!.finding.words?.by).toBe("model");
        // A refusal is a note, and the result of the rules stands.
        const refused = await name({
            sound: HEARD,
            witness: "model",
            model: model({ names: [], note: "No account may run the model." }),
        });
        expect(refused.notes).toEqual(["No account may run the model."]);
        expect(states(refused.names)).toEqual(states((await name({ sound: HEARD })).names));
    });

    test("a line that only the sound put on a channel takes its voice's name with less certainty", async () => {
        const [clear, doubtful] = [PLANNING.transcript.length, PLANNING.transcript.length + 1];
        const main: LentVoice = { group: "C1", share: 0.9, seconds: 4 };
        const groups: VoiceGroups = {
            ...PLANNING.groups,
            mains: new Map([
                [clear, main],
                [doubtful, { ...main, channel: "energy" }],
            ]),
        };
        const { names } = await name({ sound: HEARD, groups });
        const [sure, less] = voiceLabels([], names, groups).filter(({ index }) => index >= clear);
        expect([sure!.person, sure!.channel, less!.person, less!.channel]).toEqual([TOMAS, undefined, TOMAS, "energy"]);
        expect(less!.score).toBeCloseTo(sure!.score! * CHANNEL_CONFIDENCE.energy, 6);
    });

    test("a voice that only leads mixed lines has a name or a number too, and no model is asked about it", async () => {
        const mixed = PLANNING.transcript.length;
        const lead = (group: string): LentVoice => ({ group, share: 0.9, seconds: 4 });
        const quiet = PLANNING.groups.voices.get("C1")!;
        const groups: VoiceGroups = {
            voices: new Map([...PLANNING.groups.voices, ["C8", quiet], ["C9", quiet]]),
            lines: PLANNING.groups.lines,
            mains: new Map([
                [mixed, lead("C8")],
                [mixed + 1, lead("C9")],
            ]),
        };
        const asked: string[][] = [];
        const { names } = await name({
            sound: [...HEARD, sound("C8", ALICE), sound("C9", undefined)],
            groups,
            witness: "model",
            model: () => ({
                id: "model",
                name: async (_input, _scope, open) => {
                    asked.push([...open!]);
                    return { names: [] };
                },
            }),
        });
        expect(asked).toEqual([["C2", "C3"]]);
        expect(states(names)).toMatchObject({ C8: ["voice-only", ALICE], C9: ["neither", undefined] });
        // The numbers of the voices that own a line do not move.
        expect(["C3", "C9"].map((voice) => names.voices.get(voice)!.finding.shownAs)).toEqual(["Person 1", "Person 2"]);
        const labels = new Map(voiceLabels([], names, groups).map((label) => [label.index, label.person]));
        expect(labels.get(mixed)).toBe(ALICE);
    });

    test("a short line of a voice shows less than the voice, and the report keeps the voice's own percentage", async () => {
        const [short, long] = [...PLANNING.groups.lines].flatMap(([line, voice]) => (voice === "C1" ? [line] : []));
        const own = (seconds: number) => ({ group: "C1", share: 1, seconds });
        const groups: VoiceGroups = {
            ...PLANNING.groups,
            own: new Map([
                [short!, own(0.4)],
                [long!, own(8)],
            ]),
        };
        const { names } = await name({ sound: HEARD, groups });
        const labels = new Map(voiceLabels([], names, groups).map((label) => [label.index, label]));
        const voice = names.voices.get("C1")!.name.confidence;
        expect([labels.get(short!)!.person, labels.get(long!)!.person]).toEqual([TOMAS, TOMAS]);
        expect(labels.get(short!)!.score! / voice).toBeCloseTo(0.46, 2);
        expect(labels.get(long!)!.score).toBeCloseTo(voice, 3);
        expect(labels.get(short!)!.voiceConfidence).toBe(voice);
        const { score, voiceConfidence, witnesses } = labels.get(short!)!;
        const { items } = meetingRecordSchema.parse({
            id: "planning",
            title: "Planning",
            start: START,
            createdAt: START,
            createdBy: "new",
            participants: [],
            items: [
                {
                    id: "i1",
                    kind: "speaker-range",
                    status: "suggested",
                    label: "Speaker 1",
                    fromSec: 0,
                    toSec: 0,
                    speaker: TOMAS,
                    confidence: score,
                    rules: [],
                    suggestedAt: START,
                    evidence: { witnesses, voiceGroup: "C1", transcriptLine: short, voiceConfidence },
                },
            ],
        });
        expect(voiceReports({ items })[0]).toMatchObject({ person: TOMAS, confidence: voice });
    });

    test("the rules are silent in a language they do not know, and the sound stands", async () => {
        const { names } = await name({ sound: HEARD, language: "en" });
        expect(states(names).C1).toEqual(["voice-only", TOMAS]);
        expect(states(names).C3).toEqual(["neither", undefined]);
    });
});

describe("at a microphone without seats", () => {
    const at = (rows: ReadonlyArray<readonly [string, string]>, microphone: NameVoicesInput["microphone"]) =>
        name({ ...talk(rows), sound: [], microphone });
    const owner = { person: OWNER, confidence: OWNER_VOICE_CONFIDENCE };

    test("the owner's voice is sure without the words, and no other voice there is the owner", async () => {
        const quiet = [
            ["R1", "Tak jo, začneme."],
            ["R2", "Dobře."],
        ] as const;
        const { names } = await at(
            quiet,
            new Map([
                ["R1", { voice: "owner", name: owner }],
                ["R2", { voice: "other" }],
            ])
        );
        expect(states(names)).toEqual({ R1: ["agreed", OWNER], R2: ["neither", undefined] });
        // The only voice there has no match with a sample. The channel alone names it, and that asks nothing.
        const alone = await at(
            quiet.slice(0, 1),
            new Map([["R1", { voice: "owner", name: { ...owner, basis: "channel" } }]])
        );
        expect(states(alone.names)).toEqual({ R1: ["voice-only", OWNER] });
        expect(soundIsSure(alone.names.voices.get("R1")!)).toBe(true);
    });

    test("a verb form names nobody there, because somebody off the list may speak; answered calls do", async () => {
        const microphone: NameVoicesInput["microphone"] = new Map([
            ["R1", { voice: "owner", name: owner }],
            ["R2", { voice: "other" }],
        ]);
        const verbs = await at(
            [
                ["R1", "Jak to vypadá?"],
                ["R2", "Já jsem to včera psala a potom jsem volala."],
            ],
            microphone
        );
        expect(states(verbs.names).R2).toEqual(["neither", undefined]);
        const calls = Array.from({ length: 4 }, () => [
            ["R1", "Tomáši, jak to vypadá?"] as const,
            ["R2", "Dodělal jsem to včera."] as const,
        ]).flat();
        expect(states((await at(calls, microphone)).names).R2).toEqual(["words-only", TOMAS]);
    });

    test("a verb form names nobody when the list holds only the people the sound recognised", async () => {
        const rows = [
            ["C1", "Já jsem to včera dodělal."],
            ["C2", "Já jsem to včera psala a potom jsem volala."],
        ] as const;
        const people = PEOPLE.filter((person) => !person.self);
        const c2 = async (from: NameVoicesInput["people"]["from"]) => {
            const heard = [sound("C1", TOMAS, { basis: "everybody" })];
            const { names } = await name({ ...talk(rows), sound: heard, people: { from, people }, profiled: people });
            return states(names).C2;
        };
        expect(await c2("attendance")).toEqual(["words-only", ALICE]);
        expect(await c2("voices")).toEqual(["neither", undefined]);
    });

    test("a model that gives the owner's name to another voice is not heard", async () => {
        const { names } = await name({
            ...talk([["R2", "Dobře."]]),
            sound: [],
            microphone: new Map([["R2", { voice: "other" }]]),
            witness: "model",
            model: () => ({ id: "model", name: async () => ({ names: [says("R2", OWNER, "model", 0.9)] }) }),
        });
        expect(states(names)).toEqual({ R2: ["neither", undefined] });
    });
});

describe("saved voices without a project", () => {
    const track = { seat: "call" as const, track: "system" as const, sourceSha: "a".repeat(64), fromSec: 0, toSec: 5 };
    const sample = (person: string, at: number, embedding: number[]) => ({
        ...track,
        id: `vs_${at}` as const,
        owner: { name: person },
        project: "shop",
        origin: "answer" as const,
        acquiredBy: "live" as const,
        meeting: "earlier",
        embedding,
        confirmedAt: START,
        source: { rootMeeting: "earlier", lineKey: `${at}`, recordingKey: "earlier" },
    });
    const library: VoiceLibrarySnapshot = {
        library: {
            version: 2,
            revision: 1,
            model: "m",
            samples: [sample(OWNER, 0, [1, 0, 0]), sample(ALICE, 1, [0, 1, 0])],
            rejected: [],
            imports: [],
            receipts: [],
        },
        conflicts: [],
        merges: [],
        knownOwners: [],
    };
    const { transcript, groups } = talk([
        ["R1", "Dobře."],
        ["R2", "Uvidíme."],
        ["C1", "Možná."],
        ["C2", "Tak jo."],
    ]);
    const vectors: Record<string, number[]> = { R1: [1, 0, 0], R2: [1, 0.1, 0], C1: [0, 1, 0], C2: [0, 0, 1] };
    const voices = new Map(
        [...groups.voices].map(([id, voice]) => [id, { ...voice, vector: vectors[id]!, seconds: ASK_MIN_SECONDS }])
    );
    const heard = async (
        record: Record<string, unknown> = {},
        options: {
            transcript?: SourceMeeting["transcript"];
            groups?: VoiceGroups;
            view?: VoiceLibrarySnapshot;
            measured?: LineEvidence[];
            witnesses?: Parameters<typeof nameMeetingVoices>[0]["witnesses"];
            answered?: AnsweredVoice;
            withoutAnswers?: GroupName[];
            sound?: GroupName[];
        } = {}
    ) => {
        const { names, search, taught } = await nameMeetingVoices({
            witness: "rules",
            opened: OpenedMeeting.of(
                new MeetingStore(new Storage(`meetings-saved-voices-${process.pid}`)),
                meetingRecordSchema.parse({
                    id: "planning",
                    title: "Planning",
                    start: START,
                    createdAt: START,
                    createdBy: "new",
                    items: [],
                    ...record,
                })
            ),
            meeting: {
                title: "Planning",
                sourceMeetingId: "planning",
                start: START,
                participants: [],
                speakers: [],
                folders: [],
                transcript: options.transcript ?? transcript,
            },
            config: meetingsConfigSchema.parse({
                projects: { shop: { match: { people: [{ name: TOMAS, pairedBy: [{ kind: "manual", at: START }] }] } } },
            }),
            groups: options.groups ?? { ...groups, voices },
            sound: options.sound ?? [],
            withoutAnswers: options.withoutAnswers,
            microphone: new Map([
                ["R1", { voice: "owner", name: { person: OWNER, confidence: OWNER_VOICE_CONFIDENCE } }],
                ["R2", { voice: "other" }],
            ]),
            measured: options.measured ?? [],
            calls: [],
            selfName: OWNER,
            library: () => options.view ?? library,
            witnesses: options.witnesses,
            ...(options.answered ? { answered: { voices: new Map([["C1", options.answered]]), same: sameName } } : {}),
        });
        const people: Record<string, string | undefined> = Object.fromEntries(
            [...names.voices].map(([id, { name: one }]) => [id, one.person])
        );
        return { names, people, search, taught };
    };

    test("the known person is a guess, the stranger a number, and nobody but the owner's voice is the owner", async () => {
        const { names, people, search } = await heard();
        expect(search).toEqual({ saved: "everybody", people: 2, numbers: 2 });
        expect(people).toEqual({ R1: OWNER, R2: undefined, C1: ALICE, C2: undefined });
        expect([...names.people].sort()).toEqual([ALICE, OWNER].sort());
        // The people paired with a project do not hide a voice of somebody else.
        expect((await heard({ project: "shop" })).people.C1).toBe(ALICE);
    });

    test("a sound name that a person refused leaves its voice to the saved voices", async () => {
        const scores = { cosine: 0.9, normalised: 9, lead: 5 };
        const sound = [
            { group: "C1", person: TOMAS, confidence: 0.9, ...scores, outcome: "guess" },
        ] satisfies GroupName[];
        const answered = { confidence: 0.67, whole: true, answers: 1, refused: [TOMAS] };
        expect((await heard({}, { sound, answered })).people.C1).toBe(ALICE);
    });

    test("an answer that agrees with a saved voice keeps its percentage, and one that disagrees keeps its own", async () => {
        const c1 = async (answered?: AnsweredVoice) => (await heard({}, { answered })).names.voices.get("C1")!.name;
        const { confidence } = await c1();
        expect(confidence).toBeGreaterThan(0.8);
        const answer = { confidence: 0.67, whole: true, answers: 1, refused: [] };
        expect(await c1({ ...answer, person: ALICE })).toMatchObject({ person: ALICE, confidence });
        expect(await c1({ ...answer, person: TOMAS, refused: [ALICE] })).toMatchObject({
            person: TOMAS,
            confidence: 0.67,
        });
        expect((await c1({ ...answer, refused: [ALICE] })).person).toBeUndefined();
    });

    test("one answer against a voice that is sure of somebody else names no other line before a second clip", async () => {
        const alone = { group: "C1", person: ALICE, cosine: 0.9, normalised: 9, lead: 5, outcome: "guess" } as const;
        const c1 = async (answers: number, confidence: number) => {
            const answered = { confidence: 0.67, whole: true, answers, refused: [], person: TOMAS };
            const { names } = await heard({}, { answered, withoutAnswers: [{ ...alone, confidence }] });
            const { name, contested } = names.voices.get("C1")!;
            return { person: name.person, sure: name.confidence > 0.6, contested };
        };
        expect(await c1(1, 0.9)).toEqual({ person: ALICE, sure: false, contested: 1 });
        // A second answer decides, and so does one answer against a voice that is not sure.
        expect(await c1(2, 0.9)).toEqual({ person: TOMAS, sure: true, contested: undefined });
        expect(await c1(1, 0.7)).toEqual({ person: TOMAS, sure: true, contested: undefined });
    });

    test("another voice at a microphone without seats takes the name of its saved voice, or the source's name", async () => {
        const second = structuredClone(library);
        second.library.samples.push(sample(TOMAS, 2, [0.1, 0, 1]));
        const apart = { ...groups, voices: new Map(voices).set("R2", { ...voices.get("R2")!, vector: [0.1, 0, 1] }) };
        expect((await heard({}, { groups: apart, view: second })).people.R2).toBe(TOMAS);

        const spoken = talk([...Array(6).fill(["R2", "Uvidíme."]), ["R1", "Dobře."], ["C1", "Možná."]]);
        const talked = {
            ...spoken.groups,
            voices: new Map(
                [...spoken.groups.voices].map(([id, voice]) => [
                    id,
                    { ...voices.get(id)!, ...voice, vector: vectors[id]! },
                ])
            ),
        };
        const called = spoken.transcript.map((entry, index) =>
            index < 6 ? { ...entry, speaker: "Anna Nová" } : entry
        );
        const { names } = await heard({}, { groups: talked, transcript: called });
        expect(names.voices.get("R2")).toMatchObject({
            name: { person: "Anna Nová", agreement: "voice-only" },
            finding: { sound: { person: "Anna Nová", basis: "transcript" } },
        });
        expect(names.people).toContain("Anna Nová");
    });

    test("the facts of the meeting name a stranger and teach the voice, unless the setting is off", async () => {
        const long = talk([
            ...Array(4).fill(["R1", "Dobře."]),
            ...Array(4).fill(["R2", "Uvidíme."]),
            ["C1", "Možná."],
            ...Array(12).fill(["C2", "Tak jo."]),
        ]);
        const spoken = {
            ...long.groups,
            voices: new Map([...long.groups.voices].map(([id, one]) => [id, { ...voices.get(id)!, ...one }])),
        };
        const hearings = long.transcript.map(({ startSec, endSec }, index) =>
            singleHearing({ index, fromSec: startSec, toSec: endSec, voice: spoken.lines.get(index)!, groups: spoken })
        );
        const run = (use: "off" | "name", speaker: string, record: Record<string, unknown> = {}) => {
            const marks = [...spoken.lines]
                .filter(([, voice]) => voice === "C2")
                .map(([line]) => ({ tSec: line * 10, speaking: [speaker], validUntilSec: line * 10 + 8 }));
            const witnessed = { use, hearings, marks };
            return heard(record, { transcript: long.transcript, groups: spoken, witnesses: witnessed });
        };
        const { names, taught } = await run("name", TOMAS);
        expect(names.voices.get("C2")).toMatchObject({
            name: { person: TOMAS, agreement: "voice-only" },
            finding: { sound: { basis: "call", witnessed: true }, facts: [{ witness: "one-speaker", says: "is" }] },
        });
        expect(taught).toEqual([{ voice: "C2", person: TOMAS, witnesses: ["one-speaker"] }]);
        const off = await run("off", TOMAS);
        const before = await heard({}, { transcript: long.transcript, groups: spoken });
        expect([off.names, off.taught]).toEqual([before.names, []]);
        expect(off.people.C2).toBeUndefined();
        // A control of the call is nobody, and the owner's own voice is known not to be R2.
        expect((await run("name", "Has control of production tools")).people.C2).toBeUndefined();
        const seats = { seats: { room: [OWNER], remote: [] } };
        expect((await run("name", TOMAS, seats)).people.R2).toBeUndefined();
    });

    test("somebody seen in the meeting closes the list, and a project with such a list is left to the voice pass", async () => {
        const matched = async (record: Record<string, unknown>) =>
            (await heard(record)).names.voices.get("C1")!.finding.sound?.person;
        expect(await matched({ participants: [{ name: TOMAS }] })).toBeUndefined();
        expect(await matched({ participants: [{ name: ALICE }] })).toBe(ALICE);
        const { search } = await heard({ project: "shop", participants: [{ name: ALICE }] });
        expect(search.saved).toBeUndefined();
        expect(await matched({ project: "shop", participants: [{ name: ALICE }] })).toBeUndefined();
    });

    test("a control of the call that its display shows as a speaker names no voice", async () => {
        const said = talk([
            ["R1", "Dobře."],
            ["R2", "Uvidíme."],
            ["C1", "Možná."],
            ...Array.from({ length: 6 }, () => ["C2", "Tak jo."] as const),
        ]);
        const shown = (person: string) =>
            [...said.groups.lines]
                .filter(([, voice]) => voice === "C2")
                .map(
                    ([index]): LineEvidence => ({
                        index,
                        startSec: index * 10,
                        endSec: index * 10 + 8,
                        label: "Speaker",
                        text: "Tak jo.",
                        speaking: { [person]: 3 },
                    })
                );
        const c2 = async (person: string) => (await heard({}, { ...said, measured: shown(person) })).people.C2;
        expect(await c2(TOMAS)).toBe(TOMAS);
        expect(await c2("Has control of production tools")).toBeUndefined();
    });
});

describe("the word profile", () => {
    const text = "já jsem to tak nějak udělal";
    const transcript = Array.from({ length: PROFILE_MIN_LINES + 5 }, (_, at) => ({
        speaker: "Speaker",
        startSec: at * 10,
        endSec: at * 10 + 8,
        text,
    }));
    const ranges = (person: string, status: string) =>
        transcript.map((entry, at) => ({
            id: `i${at + 1}`,
            kind: "speaker-range",
            status,
            label: "Speaker",
            fromSec: entry.startSec,
            toSec: entry.endSec,
            speaker: person,
            rules: [],
            suggestedAt: START,
        }));
    const save = (store: MeetingStore, id: string, start: string, items: unknown[]) => {
        const record = meetingRecordSchema.parse({
            id,
            title: "Planning",
            start,
            end: new Date(Date.parse(start) + 3_600_000).toISOString(),
            createdAt: start,
            createdBy: "new",
            items,
            sources: { test: { meetingId: id } },
        });
        mkdirSync(store.folder(id), { recursive: true });
        writeFileSync(join(store.folder(id), "meeting.json"), SafeJSON.stringify(record, { strict: true }));
        const ref = sourceRefOf(record)!;
        saveSourceCopy(store.folder(id), "meeting", ref, {
            title: "Planning",
            sourceMeetingId: id,
            start,
            participants: [],
            speakers: [],
            folders: [],
            transcript,
        });
        return record;
    };

    test("counts confirmed lines of other meetings, never guesses, the meeting itself or another recording of it", () => {
        const store = new MeetingStore(new Storage(`meetings-word-profiles-${process.pid}`));
        save(store, "2026-03-01_09-00-other", "2026-03-01T09:00:00Z", ranges(ALICE, "confirmed"));
        save(store, "2026-03-01_12-00-guesses", "2026-03-01T12:00:00Z", ranges(TOMAS, "suggested"));
        save(store, "2026-03-02_09-10-copy", "2026-03-02T09:10:00Z", ranges(OWNER, "confirmed"));
        const record = save(store, "2026-03-02_09-00-planning", START, ranges("Vašek Ukázka", "confirmed"));
        const path = join(store.root, "profiles.json");
        const personName = (name: string) => name;
        const of = wordProfiles({ store, record, personName, path });
        expect(of(ALICE)?.lines).toBe(transcript.length);
        expect([TOMAS, OWNER, "Vašek Ukázka"].map((who) => of(who))).toEqual([undefined, undefined, undefined]);
        // A changed record counts again; a rejected line teaches nothing any more.
        save(store, "2026-03-01_09-00-other", "2026-03-01T09:00:00Z", ranges(ALICE, "rejected"));
        expect(wordProfiles({ store, record, personName, path })(ALICE)).toBeUndefined();
    });

    test("a person who has another name now keeps the lines that an earlier meeting has under the old one", () => {
        const store = new MeetingStore(new Storage(`meetings-word-profiles-renamed-${process.pid}`));
        const old = "Alice Ukázková";
        save(store, "2026-03-01_09-00-other", "2026-03-01T09:00:00Z", ranges(old, "confirmed"));
        const record = save(store, "2026-03-02_09-00-planning", START, []);
        const path = join(store.root, "profiles.json");
        const personName = (name: string) => (name === old ? ALICE : name);
        expect(wordProfiles({ store, record, personName, path })(ALICE)?.lines).toBe(transcript.length);
        // The cache keeps the name of the meeting, so an undone rename counts at once.
        expect(wordProfiles({ store, record, personName: (name) => name, path })(ALICE)).toBeUndefined();
    });
});

test("a word profile needs enough confirmed lines, and keeps small words only", () => {
    expect(profileFeatures("já jsem Nabídku")).toEqual(["já", "jsem", "já jsem", "jsem _"]);
    const counts = new Map([["já", 3]]);
    expect(wordProfile({ lines: PROFILE_MIN_LINES - 1, counts })).toBeUndefined();
    expect(wordProfile({ lines: PROFILE_MIN_LINES, counts })?.total).toBe(3);
});

describe("suggestions from whole voices", () => {
    const meeting: SourceMeeting = {
        title: "Planning",
        sourceMeetingId: "planning",
        start: START,
        participants: [],
        speakers: [],
        folders: [],
        transcript: PLANNING.transcript,
    };
    // Voices of about a minute each, so every open one may ask.
    const groups: VoiceGroups = {
        ...PLANNING.groups,
        voices: new Map([...PLANNING.groups.voices].map(([id, voice]) => [id, { ...voice, seconds: ASK_MIN_SECONDS }])),
    };

    async function planned(
        options: {
            groups?: VoiceGroups;
            sound?: GroupName[];
            items?: unknown[];
            people?: NameVoicesInput["people"];
            withoutAnswers?: GroupName[];
            hearings?: Hearing[];
            assignments?: unknown[];
            transcript?: SourceMeeting["transcript"];
            questionBudget?: number;
            said?: Said[];
            sampled?: NameVoicesInput["sampled"];
            unheard?: SuggestInputs["unheard"];
            samePerson?: SuggestInputs["samePerson"];
        } = {}
    ) {
        const used = options.groups ?? groups;
        const record = meetingRecordSchema.parse({
            id: "planning",
            title: "Planning",
            start: START,
            createdAt: START,
            createdBy: "new",
            participants: options.people ? [] : PEOPLE.map(({ name: person, self }) => ({ name: person, self })),
            items: options.items ?? [],
            ...(options.assignments ? { speakers: { labels: {}, assignments: options.assignments } } : {}),
        });
        const { names } = await name({
            sound: options.sound ?? HEARD,
            withoutAnswers: options.withoutAnswers,
            said: options.said,
            sampled: options.sampled,
            groups: used,
            answered: answeredVoices({
                items: record.items,
                hearings: options.hearings ?? [],
                transcript: (options.transcript ?? meeting.transcript).map((entry, index) => ({
                    index,
                    label: entry.speaker,
                    startSec: entry.startSec!,
                })),
                groups: used.voices.keys(),
                same: samePerson([]),
            }),
            ...(options.people ? { people: options.people, profiled: options.people.people } : {}),
        });
        const inputs: SuggestInputs = {
            record,
            meeting: options.transcript ? { ...meeting, transcript: options.transcript } : meeting,
            now: START,
            rules: ["speakers", "evidence"],
            dictionary: { abbrExpansion: "every", entries: [] },
            sourceWords: [],
            labels: voiceLabels([], names, used),
            voiceNames: names,
            hearings: options.hearings,
            questionBudget: options.questionBudget,
            unheard: options.unheard,
            samePerson: options.samePerson,
        };
        const changes = MeetingEngine.named("automatic").plan(inputs);
        const after = structuredClone(record);
        applySuggestionChanges(after, changes);
        return {
            names,
            record: after,
            items: after.items,
            questions: after.items.filter((item) => item.kind === "question"),
        };
    }

    test("asks one question for a whole open voice and none for an agreed one", async () => {
        const { items, questions } = await planned();
        expect(questions.map((question) => question.evidence?.voiceGroup).sort()).toEqual(["C2", "C3"]);
        const about = questions.find((question) => question.evidence?.voiceGroup === "C2")!;
        expect(about.question).toBe(
            `One voice speaks 2 lines. The voice sounds like ${TOMAS}. The words point to ${ALICE}. Who is it?`
        );
        expect([...about.choices.slice(0, 2)].sort()).toEqual([ALICE, TOMAS].sort());
        const lines = items
            .filter((item) => about.decides.includes(item.id))
            .map((item) => item.evidence?.transcriptLine);
        expect(lines).toEqual([3, 6]);
        expect(about.clip).toEqual({ fromSec: 30, toSec: 38 });
        // No name is applied, and every guess says why.
        const ranges = items.filter((item) => item.kind === "speaker-range");
        expect(ranges.length).toBe(PLANNING.groups.lines.size);
        expect(ranges.every((item) => item.status === "suggested" && item.evidence?.reviewOnly === true)).toBe(true);
        expect(ranges.every((item) => voiceFindingOf(item.evidence) !== undefined)).toBe(true);
        // The same reasons, once for each voice, for the CLI, the service and the REPL.
        const report = voiceReportSchema.array().parse(voiceReports({ items }));
        expect(report.map(({ voice, state, lines: count }) => [voice, state, count])).toEqual([
            ["R1", "agreed", 4],
            ["C3", "neither", 4],
            ["C1", "agreed", 3],
            ["C2", "conflict", 2],
        ]);
        expect(report[3]).toMatchObject({ firstLine: 3, question: about.id, sound: { person: TOMAS } });
        expect(report[2]!.words!.reasons).toContainEqual({ rule: "answers-a-call", lines: [0, 4, 8] });
    });

    test("a question says what the transcript calls the voice when no witness names that person", async () => {
        const called = (name: string, lines: number[]) =>
            meeting.transcript.map((entry, index) => (lines.includes(index) ? { ...entry, speaker: name } : entry));
        const about = async (group: string, transcript: SourceMeeting["transcript"]) =>
            (await planned({ transcript, people: { from: "attendance", people: PEOPLE } })).questions.find(
                (question) => question.evidence?.voiceGroup === group
            )!;
        // C3 speaks lines 7, 10, 11 and 12, and nothing names it.
        // No participant is saved, so the name of the transcript is not taken as the name of the line.
        const all = await about("C3", called(ALICE, [7, 10, 11, 12]));
        expect(all.question).toEndWith(
            `The words do not say who it is. The transcript calls it ${ALICE} on all of them. Who is it?`
        );
        expect(all.choices[0]).toBe(ALICE);
        // A numbered speaker on the fourth line is the source that does not know; a second person there is a doubt.
        const mixed = (other: string) =>
            called(ALICE, [7, 10, 11]).map((entry, index) => (index === 12 ? { ...entry, speaker: other } : entry));
        expect((await about("C3", mixed("Speaker 4"))).question).toContain(`calls it ${ALICE} on 3 of them.`);
        expect((await about("C3", mixed(TOMAS))).question).not.toContain("The transcript");
        expect((await about("C3", called("Speaker 4", [7, 10, 11, 12]))).question).not.toContain("The transcript");
        // The words already say this name.
        expect((await about("C2", called(ALICE, [3, 6]))).question).not.toContain("The transcript");
    });

    /** C3 as the facts of the meeting name it, with its two longest lines clean. */
    const byFacts = (rest: Partial<GroupName>, said: Array<Omit<Said, "voice">>) => ({
        sound: HEARD.map((one) => (one.group === "C3" ? sound("C3", ALICE, rest) : one)),
        said: said.map((one) => ({ ...one, voice: "C3" })),
        hearings: [
            {
                index: 7,
                fromSec: 70,
                toSec: 78,
                side: "call",
                verified: true,
                kind: "multiple",
                digest: "line",
                samples: 16_000,
                main: { group: "C3", share: 0.9, seconds: 2 },
                cleanWindow: { key: "clean", fromSec: 71, toSec: 77, group: "C3" },
                share: 1,
                seconds: 2,
            } satisfies Hearing,
        ],
    });
    const marked: Omit<Said, "voice"> = { witness: "one-speaker", person: ALICE, says: "is", seconds: 720 };
    const aboutC3 = ({ questions }: Awaited<ReturnType<typeof planned>>) =>
        questions.find((question) => question.evidence?.voiceGroup === "C3");

    test("a voice that the facts name asks once, by name, for the first sample of the person", async () => {
        const facts = byFacts({ basis: "call", confidence: 0.95, witnessed: true }, [marked]);
        const first = await planned({ ...facts, sampled: () => false });
        const about = aboutC3(first)!;
        expect(about.question).toBe(
            `One voice speaks 4 lines. The call marked ${ALICE} for 12 minutes while this voice spoke, and nearly nobody else. Is it ${ALICE}?`
        );
        expect(about.choices[0]).toBe(ALICE);
        expect(about.clip).toEqual({ fromSec: 71, toSec: 77 });
        expect(about.evidence?.cleanWindow).toMatchObject({ key: "clean" });
        // The voice that nobody names yet stands first when only one may ask, also when it speaks less.
        const voices = new Map(groups.voices);
        voices.set("C3", { ...voices.get("C3")!, seconds: 10 * ASK_MIN_SECONDS });
        const [open] = (
            await planned({ ...facts, sampled: () => false, questionBudget: 1, groups: { ...groups, voices } })
        ).questions;
        expect(open!.evidence?.voiceGroup).toBe("C2");
        // A saved sample exists, or the clip would give none: the name stands and nobody has to say it.
        expect(aboutC3(await planned({ ...facts, sampled: () => true }))).toBeUndefined();
        expect(aboutC3(await planned({ ...facts, hearings: [], sampled: () => false }))).toBeUndefined();
        // With a sample saved meanwhile the open question closes.
        const later = await planned({ ...facts, sampled: () => true, items: first.items });
        expect(aboutC3(later)).toMatchObject({ status: "rejected" });
    });

    test("a clip with several people asks about the voice once more, with another clip, and then stays silent", async () => {
        const first = await planned();
        const about = first.questions.find((question) => question.evidence?.voiceGroup === "C3")!;
        const startOf = (index: number) => meeting.transcript[index]!.startSec!;
        const lineOf = (items: MeetingItem[], { clip }: typeof about) => {
            const index = meeting.transcript.findIndex((entry) => entry.startSec === clip!.fromSec);
            return { index, range: items.find((item) => item.evidence?.transcriptLine === index)!.id };
        };
        // What the answer "several people" writes: it closes the question, and says so of the line that was played.
        const answered = (items: MeetingItem[], question: typeof about, before: unknown[] = []) => {
            const { index } = lineOf(items, question);
            const at = startOf(index);
            return {
                items: items.map((item) =>
                    item.id === question.id ? { ...item, status: "rejected", decidedAt: START } : item
                ),
                assignments: [
                    ...before,
                    {
                        id: `a${before.length + 1}`,
                        label: meeting.transcript[index]!.speaker,
                        fromSec: at,
                        toSec: at,
                        several: true,
                        transcriptLine: index,
                        at: START,
                    },
                ],
            };
        };
        const openOf = ({ questions }: typeof first) =>
            questions.filter((one) => one.evidence?.voiceGroup === "C3" && one.status === "suggested");
        const said = answered(first.items, about);
        const second = await planned(said);
        const [again, ...more] = openOf(second);
        expect(more).toEqual([]);
        expect(again!.question).toStartWith(
            "You said that several people speak in the last clip of this voice. This is another clip."
        );
        expect(again!.clip!.fromSec).not.toBe(about.clip!.fromSec);
        expect(again!.decides).not.toContain(lineOf(first.items, about).range);
        // A run before the answer keeps the question as it is.
        expect(openOf(await planned({ ...said, items: second.items }))).toEqual([again!]);
        expect(openOf(await planned(answered(second.items, again!, said.assignments)))).toEqual([]);
        // Somebody who skipped the question said nothing of the clip, so nobody is asked again.
        expect(openOf(await planned({ items: said.items }))).toEqual([]);
    });

    test("a voice whose lines a person named asks once too, when that taught no sound of the person", async () => {
        const named = byFacts({ basis: "answered", confidence: 0.97 }, []);
        const about = aboutC3(await planned({ ...named, sampled: () => false }))!;
        expect(about.question).toBe(
            `One voice speaks 4 lines. Lines of this voice are named ${ALICE}. The words do not say who it is. Who is it?`
        );
        expect(about.choices[0]).toBe(ALICE);
        expect(about.evidence?.cleanWindow).toMatchObject({ key: "clean" });
        expect(aboutC3(await planned({ ...named, sampled: () => true }))).toBeUndefined();
    });

    test("a question says each fact, and shows both people when two facts disagree", async () => {
        const guess = byFacts({ basis: "call-of-two", confidence: 0.75 }, [
            { witness: "call-of-two", person: ALICE, says: "is", seconds: 40 },
        ]);
        expect(aboutC3(await planned({ ...guess, sampled: () => true }))!.question).toEndWith(
            `Only you and ${ALICE} were in the call, and this is the only voice of the call. Is it ${ALICE}?`
        );
        // A fact that only proposes leaves the lines without a name.
        const proposed = byFacts({ person: undefined, outcome: "unknown" }, [
            { witness: "left-over", person: ALICE, says: "is", seconds: 40 },
        ]);
        const open = await planned(proposed);
        expect(aboutC3(open)!.question).toBe(
            `Person 1 speaks 4 lines. ${ALICE} is the only person of the call without a voice. The words do not say who it is. Who is it?`
        );
        expect(aboutC3(open)!.choices[0]).toBe(ALICE);
        expect(states(open.names).C3).toEqual(["neither", undefined]);
        const people = { from: "attendance" as const, people: PEOPLE };
        const both = byFacts({ person: undefined, outcome: "unknown" }, [
            marked,
            { witness: "call-of-two", person: TOMAS, says: "is", seconds: 60 },
        ]);
        const asked = aboutC3(await planned({ ...both, people }))!;
        expect(asked.question).toEndWith(
            "this is the only voice of the call. The words do not say who it is. Who is it?"
        );
        expect(asked.question).toContain(`The call marked ${ALICE}`);
        expect(asked.choices.slice(0, 2)).toEqual([ALICE, TOMAS]);
        // A saved voice was taken away because the person was muted.
        const out = byFacts({ person: TOMAS, outcome: "guess", confidence: 0.6, basis: "any-seat" }, [
            { witness: "muted", person: TOMAS, says: "is-not", seconds: 60 },
        ]);
        expect(aboutC3(await planned({ ...out, people }))!.question).toContain(
            `The voice sounds like ${TOMAS}. ${TOMAS} was muted for 60 seconds while this voice spoke.`
        );
    });

    test("every line of such a voice says the fact, and claims no match with a saved voice", async () => {
        const facts = byFacts({ basis: "call", confidence: 0.95, witnessed: true }, [marked]);
        const { record, items } = await planned({ ...facts, sampled: () => true });
        const reasons = (voice: string) => {
            const item = items.find((one) => one.kind === "speaker-range" && one.evidence?.voiceGroup === voice)!;
            return reviewRow(record, item).parts.flatMap((part) =>
                part.kind === "reason" ? [part.pieces.map(({ text }) => text).join("")] : []
            );
        };
        const sentence = `The call marked ${ALICE} for 12 minutes while this voice spoke, and nearly nobody else.`;
        expect(reasons("C3")).toContain(sentence);
        expect(reasons("C3").join(" ")).not.toContain("Sounds like");
        expect(reasons("C1").join(" ")).toContain("Sounds like");
        expect(voiceReports(record).find(({ voice }) => voice === "C3")).toMatchObject({ facts: [marked] });
        expect(showText(record)).toContain(
            `## Voices that a fact of the meeting names\n\n- ${ALICE} (4 lines, 95 %): ${sentence}`
        );
        expect(showText((await planned()).record)).not.toContain("## Voices");
    });

    test("the sentences speak to the person who reads them", () => {
        const alone = (person: string) =>
            factSentences([{ witness: "alone", person, says: "is", seconds: 720 }], { self: OWNER });
        expect(alone(OWNER)).toEqual(["This is the only voice at your microphone for 12 minutes."]);
        expect(alone(ALICE)).toEqual([
            `This is the only voice at your microphone for 12 minutes, and only ${ALICE} sat there.`,
        ]);
        // Somebody else recorded an imported meeting: the reader was not at that microphone.
        const facts = [
            { witness: "alone" as const, person: ALICE, says: "is" as const },
            { witness: "owner-label" as const, person: ALICE, says: "is" as const },
        ];
        const of = (recordedBy: { owner: false; person?: string }) =>
            factSentences(facts, {
                self: ALICE,
                owner: microphoneOwner({ recordedBy: { ...recordedBy, from: "wisprflow" } }),
            }).join(" ");
        expect(of({ owner: false, person: ALICE })).toBe(
            `This is the only voice at ${ALICE}'s microphone. The transcript gives ${ALICE}'s name to this voice, and to no other voice at ${ALICE}'s microphone.`
        );
        expect(of({ owner: false })).not.toMatch(/\byour?\b/);
    });

    test("the questions about whole voices stay inside the meeting's budget, and the rest comes in a later run", async () => {
        const none = await planned({ questionBudget: 0 });
        expect(none.questions).toEqual([]);
        const first = await planned({ questionBudget: 1 });
        expect(first.questions).toHaveLength(1);
        // The open one fills the budget, so another run adds nothing. Room for one more brings the other voice.
        expect((await planned({ questionBudget: 1, items: first.items })).questions).toHaveLength(1);
        const both = await planned({ questionBudget: 2, items: first.items });
        expect(both.questions.map((question) => question.evidence?.voiceGroup).sort()).toEqual(["C2", "C3"]);
    });

    /** A question about the speaker of one line, as an earlier run or somebody else left it open. */
    const askedOf = (id: string, line: number, decides: string, more: Record<string, unknown> = {}) => ({
        id,
        kind: "question",
        status: "suggested",
        about: "speaker",
        suggestedAt: START,
        fromSec: line * 10,
        toSec: line * 10 + 8,
        question: "Who says this?",
        choices: [ALICE, TOMAS],
        decides: [decides],
        rules: ["E1"],
        ...more,
    });
    const statesOf = (items: readonly MeetingItem[], ids: readonly string[]) =>
        ids.map((id) => {
            const item = items.find((one) => one.id === id);
            return [item?.status, item?.evidence?.retired];
        });

    test("open questions about words and single lines take no place of a question about a whole voice", async () => {
        const first = await planned({ questionBudget: 0 });
        const line = first.items.find((item) => item.kind === "speaker-range" && item.evidence?.transcriptLine === 7)!;
        const others = ["i901", "i902", "i903"].map((id) => askedOf(id, 7, line.id, { rules: ["agent"], comment: id }));
        const full = await planned({ questionBudget: 2, items: [...first.items, ...others] });
        const voices = full.questions.flatMap(({ evidence }) => evidence?.voiceGroup ?? []);
        expect(voices.sort()).toEqual(["C2", "C3"]);

        // The cap of one is taken by the word question, and one voice is asked beside it (ADR 0131).
        const word = askedOf("i904", 7, line.id, { about: "term", decides: [], rules: ["agent"] });
        const over = await planned({ questionBudget: 1, items: [...first.items, word] });
        expect(over.questions.flatMap(({ evidence }) => evidence?.voiceGroup ?? [])).toHaveLength(1);
        expect(over.questions.filter(({ status }) => status === "suggested")).toHaveLength(2);
    });

    test("without the words witness a name that a person took off a voice leaves the lines of that voice", () => {
        const label = (index: number, person: string): LineLabel => ({
            labeler: "voice",
            index,
            seat: "call",
            person,
            score: 0.9,
            band: "sure",
            reason: "named",
        });
        const answered = new Map<string, AnsweredVoice>([
            ["C2", { confidence: 0.67, whole: false, answers: 1, refused: [TOMAS] }],
        ]);
        const kept = withoutRefusedNames([label(3, TOMAS), label(6, ALICE), label(7, TOMAS)], answered, {
            groups: {
                voices: new Map(),
                lines: new Map([
                    [3, "C2"],
                    [6, "C2"],
                    [7, "C3"],
                ]),
            },
            same: sameName,
        });

        expect(kept.map(({ person, band }) => [person, band])).toEqual([
            [undefined, "check"],
            [ALICE, "sure"],
            [TOMAS, "sure"],
        ]);
        expect(kept[0]!.refused).toEqual([TOMAS]);
    });

    test("a question about a voice that a run closed opens again under its id when the voice needs an answer again", async () => {
        const first = await planned();
        const asked = first.questions.find((question) => question.evidence?.voiceGroup === "C2")!;
        const agreed = HEARD.map((one) => (one.group === "C2" ? sound("C2", ALICE) : one));
        const closed = await planned({ items: first.items, sound: agreed });
        expect(statesOf(closed.items, [asked.id])).toEqual([["rejected", "voice-names"]]);
        const again = await planned({ items: closed.items });
        expect(statesOf(again.items, [asked.id])).toEqual([["suggested", undefined]]);
        expect(again.questions).toHaveLength(first.questions.length);
        // A person who skipped it was asked, so nobody asks again.
        const skip = { token: "t", previous: { status: "suggested" }, actor: { kind: "window" } };
        const skipped = closed.items.map((item) =>
            item.id === asked.id ? { ...item, decision: skip, decidedAt: START } : item
        );
        expect(statesOf((await planned({ items: skipped })).items, [asked.id])).toEqual([["rejected", "voice-names"]]);
    });

    test("a run closes the questions that earlier runs left about single lines, and keeps what somebody wrote", async () => {
        const first = await planned();
        const at = (line: number) =>
            first.items.find((item) => item.kind === "speaker-range" && item.evidence?.transcriptLine === line)!.id;
        // The voice has its name, so the run finds no reason for any of these.
        const old = [
            askedOf("i901", 0, at(0), { evidence: { reason: "mute-elimination" } }),
            askedOf("i902", 2, at(2), { evidence: { reason: "mute-elimination" }, comment: "I know this voice." }),
            askedOf("i903", 4, at(4), { evidence: { reason: "mute-elimination" }, rules: ["agent"] }),
        ];
        const later = await planned({ items: [...first.items, ...old] });
        expect(statesOf(later.items, ["i901", "i902", "i903"])).toEqual([
            ["rejected", "asked-afresh"],
            ["suggested", undefined],
            ["suggested", undefined],
        ]);
    });

    test("a guess and a question about lines that the transcript no longer has under their label close", async () => {
        const first = await planned();
        const gone = {
            id: "i900",
            kind: "speaker-range",
            status: "suggested",
            suggestedAt: START,
            label: "A label of an older transcript",
            fromSec: 0,
            toSec: 0,
            speaker: ALICE,
            confidence: 0.6,
            rules: ["E1"],
        };
        const old = [gone, askedOf("i901", 0, "i900", { rules: ["agent"] })];
        const later = await planned({ items: [...first.items, ...old] });
        expect(statesOf(later.items, ["i900", "i901"])).toEqual([
            ["rejected", "lines-gone"],
            ["rejected", "lines-gone"],
        ]);
    });

    test("an older range of an agent that agrees never holds the name of a sure voice low, nor keeps a later run away", async () => {
        const alone = await planned();
        const named = (items: readonly MeetingItem[]) =>
            items.find((item) => item.evidence?.transcriptLine === 1 && item.evidence.labeler === "voice")!;
        const stated = {
            id: "i900",
            kind: "speaker-range",
            status: "suggested",
            suggestedAt: START,
            label: meeting.transcript[1]!.speaker,
            fromSec: 0,
            toSec: 60,
            speaker: TOMAS,
            confidence: 0.8,
            rules: ["agent"],
        };
        const fresh = named((await planned({ items: [stated] })).items);
        expect(fresh.rules).not.toContain("agent");
        expect(fresh.confidence).toBeGreaterThanOrEqual(0.95);
        // An earlier run saved the agent's mark and the low number on its own finding.
        const held = alone.items.map((item) =>
            item.id === named(alone.items).id ? { ...item, confidence: 0.69, rules: [...item.rules, "agent"] } : item
        );
        const released = named((await planned({ items: [...held, stated] })).items);
        expect(released).toMatchObject({ id: named(alone.items).id, confidence: fresh.confidence! });
        expect(released.rules).not.toContain("agent");
    });

    test("a surer voice takes a line from an older open guess of an agent, and from nobody who knew better", async () => {
        const { OUTHEARD_RETIREMENT } = await import("../evidence/label-proposals");
        const LATER = "2026-03-03T09:00:00Z";
        const stated = (line: number, more: Record<string, unknown> = {}) => ({
            id: "i900",
            kind: "speaker-range",
            status: "suggested",
            suggestedAt: START,
            label: meeting.transcript[line]!.speaker,
            fromSec: meeting.transcript[line]!.startSec,
            toSec: meeting.transcript[line]!.startSec,
            speaker: ALICE,
            confidence: 0.6,
            rules: ["agent"],
            evidence: { transcriptLine: line, reason: "the words fit her" },
            ...more,
        });
        const namesOn = (items: readonly MeetingItem[], line: number) =>
            items.flatMap((item) =>
                item.kind === "speaker-range" && item.status === "suggested" && item.evidence?.transcriptLine === line
                    ? [item.speaker]
                    : []
            );
        // Both witnesses name C1, which speaks line 1.
        const taken = await planned({ items: [stated(1)] });
        expect(namesOn(taken.items, 1)).toEqual([TOMAS]);
        expect(statesOf(taken.items, ["i900"])).toEqual([["rejected", OUTHEARD_RETIREMENT]]);
        expect((await planned({ items: taken.items })).items).toEqual(taken.items);
        // The witnesses disagree about C2 on line 3, so the agent that was surer keeps it.
        const kept = await planned({ items: [stated(3, { speaker: OWNER, confidence: 0.9 })] });
        expect(namesOn(kept.items, 3)).toEqual([OWNER]);
        // The agent could read the name of the voice and disagreed.
        const first = await planned();
        const knew = await planned({ items: [...first.items, stated(1, { suggestedAt: LATER })] });
        expect(statesOf(knew.items, ["i900"])).toEqual([["suggested", undefined]]);
        // The user refused the name of the voice there, so the line keeps the only name that is left.
        const no = {
            id: "i901",
            speaker: TOMAS,
            status: "rejected",
            decidedAt: START,
            decision: { token: "t", previous: { status: "suggested" }, actor: { kind: "window" } },
        };
        const refused = await planned({ items: [stated(1), stated(1, no)] });
        expect(namesOn(refused.items, 1)).toEqual([ALICE]);
        // An agent's range gives line 1 to the voice. It keeps line 3, where an agent refused a rule's guess of the
        // same name and nobody else is surer.
        const range = stated(1, { toSec: meeting.transcript[3]!.startSec, confidence: 0.9, evidence: {} });
        const guess = { ...stated(3, no), speaker: ALICE, rules: ["voice-embedding", "agent"] };
        const agents = { ...no.decision, actor: { kind: "agent", harness: "claude-code", session: "s" } };
        const cut = await planned({ items: [range, { ...guess, decision: agents }] });
        expect(namesOn(cut.items, 1)).toEqual([TOMAS]);
        expect(namesOn(cut.items, 3)).toEqual([ALICE]);
        expect((await planned({ items: cut.items })).items).toEqual(cut.items);
        // The user's own word is no guess.
        const told = await planned({ items: [stated(1, { rules: ["agent", "user"] })] });
        expect(namesOn(told.items, 1)).toEqual([ALICE]);
    });

    test("what an agent confirmed or refused without hearing it gives way to a sure voice, and what a person did stays", async () => {
        const decided = (kind: "agent" | "window", more: Record<string, unknown>) => ({
            id: "i900",
            kind: "speaker-range",
            suggestedAt: START,
            decidedAt: START,
            label: meeting.transcript[1]!.speaker,
            fromSec: 10,
            toSec: 10,
            confidence: 0.95,
            decision: {
                token: "t",
                previous: { status: "suggested" },
                actor: kind === "agent" ? { kind, harness: "claude-code", session: "s" } : { kind },
            },
            ...more,
        });
        const shown = (items: readonly MeetingItem[]) =>
            items.flatMap((item) =>
                item.kind === "speaker-range" && item.status !== "rejected" && item.fromSec === 10 ? [item.speaker] : []
            );
        // Both witnesses name Tomáš on line 1.
        const seat = { rules: ["RA"], evidence: { transcriptLine: 1, labeler: "seat", reason: "seat-of-one" } };
        const voice = {
            rules: ["voice-embedding", "agent"],
            evidence: { transcriptLine: 1, labeler: "voice", reason: "named" },
        };
        const stated = { rules: ["agent"], evidence: { reason: "the words fit her" } };

        for (const made of [seat, voice, stated]) {
            const confirmed = { status: "confirmed", speaker: ALICE, ...made };
            expect(shown((await planned({ items: [decided("agent", confirmed)] })).items)).toEqual([TOMAS]);
            expect(shown((await planned({ items: [decided("window", confirmed)] })).items)).toEqual([ALICE]);
            const same = await planned({ items: [decided("agent", { ...confirmed, speaker: TOMAS })] });
            expect(same.items.find(({ id }) => id === "i900")?.status).toBe("confirmed");
        }

        // One word on the call, joined with the full name in the people list: the same person, so nothing opens.
        const known = { items: [decided("agent", { status: "confirmed", speaker: "Tomik", ...seat })] };
        const joined = await planned({
            ...known,
            samePerson: (a, b) => [a, b].sort().join() === [TOMAS, "Tomik"].sort().join(),
        });
        expect(joined.items.find(({ id }) => id === "i900")?.status).toBe("confirmed");
        expect(shown((await planned(known)).items)).toEqual([TOMAS]);

        const refused = { status: "rejected", speaker: TOMAS, ...voice, rules: ["voice-embedding"] };
        // Somebody heard the line and said that it is not Tomáš, so his voice opens nothing on it.
        const heard = decided("window", refused);
        const { token, ...rest } = heard.decision;
        const byEar = { ...heard, id: "i901", decision: { token, entry: { action: "reject" }, ...rest } };
        const kept = await planned({
            items: [decided("agent", { status: "confirmed", speaker: ALICE, ...seat }), byEar],
        });
        expect(kept.items.find(({ id }) => id === "i900")?.status).toBe("confirmed");
        const agent = await planned({ items: [decided("agent", refused)] });
        expect(shown(agent.items)).toEqual([TOMAS]);
        expect(shown((await planned({ items: agent.items })).items)).toEqual([TOMAS]);
        expect(shown((await planned({ items: [decided("window", refused)] })).items)).toEqual([]);
    });

    test("an agent's guess about a stretch loses only the lines that a surer voice names", async () => {
        const label = meeting.transcript[1]!.speaker;
        const transcript = meeting.transcript.map((entry) => ({ ...entry, speaker: label }));
        const stretch = {
            id: "i900",
            kind: "speaker-range",
            status: "suggested",
            suggestedAt: START,
            label,
            fromSec: 10,
            toSec: 30,
            speaker: OWNER,
            confidence: 0.9,
            rules: ["agent"],
        };
        // Line 1 is C1 and line 2 is R1, both sure. Line 3 is C2, whose witnesses disagree.
        const { items } = await planned({ items: [stretch], transcript });
        const shown = (line: number) =>
            items.filter(
                (item) =>
                    item.kind === "speaker-range" &&
                    item.status === "suggested" &&
                    item.fromSec <= line * 10 &&
                    line * 10 <= item.toSec
            );
        expect(shown(1).map((item) => item.kind === "speaker-range" && item.speaker)).toEqual([TOMAS]);
        expect(shown(2).map((item) => item.kind === "speaker-range" && item.speaker)).toEqual([OWNER]);
        expect(shown(3)).toContainEqual(
            expect.objectContaining({
                speaker: OWNER,
                rules: ["agent"],
                evidence: expect.objectContaining({ statedAt: START }),
            })
        );
    });

    test("a guess goes away when a later run hears that side again without its voice, and comes back with the voice", async () => {
        const line = (index: number, side: "call" | "mic"): Hearing => ({
            index,
            fromSec: index * 10,
            toSec: index * 10 + 8,
            side,
            verified: true,
            kind: "uncertain",
            digest: "line",
            samples: 16_000,
            share: 0,
            seconds: 0,
        });
        const without = (gone: string): VoiceGroups => ({
            ...groups,
            voices: new Map([...groups.voices].filter(([id]) => id !== gone)),
            lines: new Map([...groups.lines].filter(([, id]) => id !== gone)),
        });
        const first = await planned();
        const later = (
            side: "call" | "mic",
            used = without("C2"),
            items: unknown[] = first.items,
            unheard?: SuggestInputs["unheard"]
        ) => planned({ items, groups: used, hearings: [line(0, side)], unheard });
        const guesses = ({ items }: Awaited<ReturnType<typeof planned>>) =>
            items.flatMap((item) =>
                item.kind === "speaker-range" && [3, 6].includes(Number(item.evidence?.transcriptLine))
                    ? [[item.id, item.status]]
                    : []
            );
        const ids = guesses(first).map(([id]) => id);
        // One per line: with none, every comparison below would hold for an empty list.
        expect(ids).toHaveLength(2);

        expect(guesses(first)).toEqual(ids.map((id) => [id, "suggested"]));
        const gone = await later("call");
        expect(guesses(gone)).toEqual(ids.map((id) => [id, "rejected"]));
        // A recording of that side, or of an unknown one, was not heard: the voice can be in it.
        for (const side of ["call", undefined] as const) {
            const part = await later("call", without("C2"), first.items, [{ side, reason: "deadline" }]);
            expect(guesses(part)).toEqual(ids.map((id) => [id, "suggested"]));
        }

        // The run heard only the microphone, so it knows nothing about the voices of the call.
        expect(guesses(await later("mic"))).toEqual(ids.map((id) => [id, "suggested"]));
        expect(guesses(await later("call", groups, gone.items))).toEqual(ids.map((id) => [id, "suggested"]));
    });

    test("a question about a voice plays its longest clean sample and teaches that sound alone", async () => {
        const part = (fromSec: number, toSec: number) => ({ key: `part-${fromSec}`, fromSec, toSec, group: "C2" });
        const hearings = [part(31, 33), part(62, 67.5)].map(
            (cleanWindow, at): Hearing => ({
                index: [3, 6][at]!,
                fromSec: [30, 60][at]!,
                toSec: [38, 68][at]!,
                side: "call",
                verified: true,
                kind: "multiple",
                digest: "line",
                samples: 16_000,
                main: { group: "C2", share: 0.9, seconds: 2 },
                window: cleanWindow,
                cleanWindow,
                share: 1,
                seconds: 2,
            })
        );
        const about = ({ questions }: Awaited<ReturnType<typeof planned>>) =>
            questions.find((question) => question.evidence?.voiceGroup === "C2")!;
        const heard = await planned({ hearings });
        expect(about(heard).clip).toEqual({ fromSec: 62, toSec: 67.5 });
        expect(about(heard).evidence?.cleanWindow).toEqual(part(62, 67.5));
        // The view shows the line that the clip is a part of.
        const line = heard.items.find((item) => item.evidence?.transcriptLine === 6 && item.kind === "speaker-range");
        const view = questionView(heard.record, about(heard), meeting.transcript, 240);
        expect(view.review?.targets.map(({ targetId }) => targetId)).toEqual([line!.id]);
        // Without a measured sample the answer names the voice and teaches nothing.
        expect(about(await planned()).evidence?.cleanWindow).toBe(false);
    });

    test("a question about a voice plays a line that sounds like it, also when no line says where it ends", async () => {
        // A source gives the start of each line alone. The first line of the voice is longer, and it is somebody else.
        const transcript = meeting.transcript.map(({ endSec: _end, ...entry }) => entry);
        const hearing = (index: number, toSec: number, nearness: number): Hearing => ({
            index,
            fromSec: index * 10,
            toSec,
            side: "call",
            verified: true,
            kind: "single",
            digest: "line",
            samples: 16_000,
            group: "C2",
            main: { group: "C2", share: 1, seconds: 2, nearness },
            share: 1,
            seconds: 2,
        });
        const clip = async (first: number) =>
            (await planned({ transcript, hearings: [hearing(3, 40, first), hearing(6, 70, 0.8)] })).questions.find(
                (question) => question.evidence?.voiceGroup === "C2"
            )!.clip;

        expect(await clip(0.45)).toEqual({ fromSec: 60, toSec: 70 });
        expect(await clip(0.8)).toEqual({ fromSec: 30, toSec: 40 });
    });

    test("a second run asks nothing twice, and closes a question the witnesses now agree on", async () => {
        const first = await planned();
        const again = await planned({ items: first.items });
        const open = (items: typeof again.items) =>
            items.filter((item) => item.kind === "question" && item.status === "suggested").map((item) => item.id);
        expect(open(again.items)).toEqual(open(first.items));
        const agreed = await planned({
            items: first.items,
            sound: HEARD.map((one) => (one.group === "C2" ? sound("C2", ALICE) : one)),
        });
        const left = agreed.questions.filter((question) => question.status === "suggested");
        expect(left.map((question) => question.evidence?.voiceGroup)).toEqual(["C3"]);
    });

    test("a question that another meeting asks waits, and asks after all when the answer there is not the name here", async () => {
        const first = await planned();
        const waiting = (answer?: string) => {
            const items = structuredClone(first.items);
            const question = items.find(
                (item): item is QuestionItem => item.kind === "question" && item.evidence?.voiceGroup === "C3"
            )!;
            // The voice had one line less when its question began to wait.
            question.decides = question.decides.slice(1);
            shareQuestion(question, {
                voices: [
                    { meeting: "planning", voice: "C3", seconds: 60, question: question.id },
                    { meeting: "retro", voice: "R7", seconds: 600, question: "i4" },
                ],
                askedIn: { meeting: "retro", question: "i4", ...(answer ? { answer } : {}) },
            });
            return items;
        };
        const about = async (items: typeof first.items, person?: string) => {
            const guessed = HEARD.map((one) =>
                person && one.group === "C3" ? sound("C3", person, { confidence: 0.6 }) : one
            );
            const { questions } = await planned({ items, sound: guessed });
            const [question, ...more] = questions.filter((item) => item.evidence?.voiceGroup === "C3");
            expect(more).toEqual([]);
            return question!;
        };
        const span = "This voice speaks in 2 meetings, 11 minutes in all. ";
        const waits = await about(waiting(), TOMAS);
        expect([waits.status, waits.evidence?.retired]).toEqual(["rejected", "asked-in-another-meeting"]);
        // It waits with what this run heard.
        expect(waits.question).toStartWith(`${span}One voice speaks 4 lines. The voice sounds like ${TOMAS}.`);

        expect((await about(waiting(ALICE), ALICE)).status).toBe("rejected");
        for (const person of [TOMAS, undefined]) {
            const asks = await about(waiting(ALICE), person);
            expect(asks).toMatchObject({ status: "suggested", decides: waits.decides });
            expect(asks.question).not.toContain("meetings");
            expect(asks.evidence).not.toHaveProperty("retired");
            expect(asks.evidence).not.toHaveProperty("sharedVoice");
        }
    });

    test("a voice its own side's samples name for sure asks nothing, unless the words name somebody else", async () => {
        const known = await planned({
            sound: HEARD.map((one) => (one.group === "C3" ? sound("C3", ALICE, { confidence: 0.95 }) : one)),
        });
        expect(states(known.names).C3).toEqual(["voice-only", ALICE]);
        expect(known.questions.map((question) => question.evidence?.voiceGroup)).toEqual(["C2"]);
    });

    test("a voice with little speech shows its guess and asks nothing", async () => {
        const voices = new Map(
            [...PLANNING.groups.voices].map(([id, voice]) => [
                id,
                { ...voice, seconds: id === "C2" ? ASK_MIN_SECONDS - 1 : ASK_MIN_SECONDS },
            ])
        );
        const short = await planned({ groups: { ...PLANNING.groups, voices } });
        expect(short.questions.map((question) => question.evidence?.voiceGroup)).toEqual(["C3"]);
        expect(short.items.some((item) => item.kind === "speaker-range" && item.evidence?.voiceGroup === "C2")).toBe(
            true
        );
    });

    test("an old question about one line closes when its voice answers it, and opens again when nothing does", async () => {
        const first = await planned();
        const at = (line: number) =>
            first.items.find((item) => item.kind === "speaker-range" && item.evidence?.transcriptLine === line)!;
        const about = (id: string, line: number, rule: string) => ({
            id,
            kind: "question",
            status: "suggested",
            about: "speaker",
            suggestedAt: START,
            fromSec: line * 10,
            toSec: line * 10 + 8,
            question: "Who says this?",
            choices: [ALICE, TOMAS],
            decides: [at(line).id],
            rules: [rule],
        });
        const old = [about("i901", 3, "E1"), about("i902", 6, "user"), about("i903", 0, "agent")];
        const state = ({ items }: typeof first) =>
            ["i901", "i902", "i903"].map((id) => {
                const question = items.find((item) => item.id === id)!;
                return [question.status, question.evidence?.retired];
            });
        const closed = ["rejected", "voice-decides"];
        const open = ["suggested", undefined];
        // C2 asks once for its two lines, and both witnesses name C1.
        const second = await planned({ items: [...first.items, ...old] });
        expect(state(second)).toEqual([closed, closed, closed]);
        // A voice too short to ask keeps the question that somebody wrote; a rule never asked about such a line.
        const voices = new Map(
            [...groups.voices].map(([id, voice]) => [
                id,
                id === "C2" ? { ...voice, seconds: ASK_MIN_SECONDS - 1 } : voice,
            ])
        );
        const short = await planned({ items: second.items, groups: { ...groups, voices } });
        expect(state(short)).toEqual([closed, open, closed]);
        // A line that the voice's own question does not decide keeps the question that somebody wrote.
        const skip = {
            token: "t",
            previous: { status: "suggested" },
            actor: { kind: "window" },
            entry: { action: "skip" },
        };
        const skipped = [...first.items, ...old].map((item) =>
            "id" in Object(item) && Object(item).id === at(6).id ? { ...item, decision: skip, decidedAt: START } : item
        );
        expect(state(await planned({ items: skipped }))).toEqual([closed, open, closed]);
        // One name left to choose is no question, unless somebody wrote it.
        const alone = short.items.map((item) =>
            item.kind === "question" && ["i901", "i902"].includes(item.id) ? { ...item, choices: [ALICE] } : item
        );
        expect(state(await planned({ items: alone, groups: { ...groups, voices } }))).toEqual([closed, open, closed]);
        // A decided name answers it for everybody.
        const named = short.items.map((item) =>
            item.id === at(6).id ? { ...item, status: "confirmed", speaker: ALICE } : item
        );
        expect(state(await planned({ items: named, groups: { ...groups, voices } }))).toEqual([closed, closed, closed]);
    });

    test("with nobody on the list the transcript shows Person 1 and Person 2, and each asks once", async () => {
        const { record, items, questions } = await planned({
            sound: ["R1", "C1", "C2", "C3"].map((group) => sound(group, undefined)),
            people: { from: "nobody", people: [] },
        });
        const shown = correctTranscript({
            record,
            transcript: meeting.transcript,
            config: meetingsConfigSchema.parse({}),
            format: "md",
            withSuggested: true,
        }).entries.map((entry) => entry.speaker);
        expect(shown.slice(0, 4)).toEqual(["[Person 1]", "[Person 2]", "[Person 1]", "[Person 3]"]);
        expect(questions).toHaveLength(4);
        expect(items.every((item) => item.kind !== "speaker-range" || item.speaker === undefined)).toBe(true);
    });

    test("a voice that loses its name in the next run keeps no guess of the run before, and can get it back", async () => {
        const named = HEARD.map((one) => (one.group === "C3" ? sound("C3", ALICE, { confidence: 0.95 }) : one));
        const guesses = ({ items }: Awaited<ReturnType<typeof planned>>) =>
            items.flatMap((item) =>
                item.kind === "speaker-range" && item.status === "suggested" && item.evidence?.voiceGroup === "C3"
                    ? [item.speaker]
                    : []
            );
        const first = await planned({ sound: named });
        expect(guesses(first)).toEqual([ALICE, ALICE, ALICE, ALICE]);
        const lost = await planned({ items: first.items });
        expect(guesses(lost)).toEqual([undefined, undefined, undefined, undefined]);
        // Its question says what this run heard, under the same id.
        const about = ({ questions }: typeof lost) =>
            questions.find((one) => one.evidence?.voiceGroup === "C3" && one.status === "suggested");
        expect(about(lost)?.question).toContain("Person 1 speaks 4 lines. The voice sounds like nobody we know.");
        const other = await planned({
            items: lost.items,
            sound: HEARD.map((one) => (one.group === "C3" ? sound("C3", TOMAS, { confidence: 0.6 }) : one)),
        });
        expect(guesses(other)).toEqual([TOMAS, TOMAS, TOMAS, TOMAS]);
        expect(about(other)?.id).toBe(about(lost)!.id);
        expect(about(other)?.question).toContain(`The voice sounds like ${TOMAS}.`);
        const back = await planned({ items: other.items, sound: named });
        expect(guesses(back)).toEqual([ALICE, ALICE, ALICE, ALICE]);
        expect(about(back)).toBeUndefined();
    });

    test("what an earlier run said of a voice speaks neither against its new name nor against the source's", async () => {
        const first = await planned();
        const ranges = (items: typeof first.items, voice: string) =>
            items.flatMap((item) =>
                item.kind === "speaker-range" && item.evidence?.voiceGroup === voice && item.status === "suggested"
                    ? [item]
                    : []
            );
        // The call window agreed with the old name then, so the guess carries that rule too.
        const agreed = structuredClone(first.items);
        for (const item of ranges(agreed, "C2")) {
            expect(item.speaker).toBe(ALICE);
            item.rules = [...item.rules, "E1"];
            item.confidence = 0.95;
        }

        const renamed = await planned({
            items: agreed,
            sound: HEARD.map((one) => (one.group === "C2" ? sound("C2", TOMAS, { basis: "answered" }) : one)),
        });
        expect(ranges(renamed.items, "C2").map(({ speaker, rules }) => [speaker, rules])).toEqual(
            Array(2).fill([TOMAS, ["voice-embedding"]])
        );
        expect(renamed.items.filter((item) => item.evidence?.labelConflict)).toEqual([]);

        // The voice was a number in the run before. Now it has the name that the source writes on its lines.
        const transcript = meeting.transcript.map((entry, index) =>
            groups.lines.get(index) === "C3" ? { ...entry, speaker: ALICE } : entry
        );
        const numbered = structuredClone(first.items);
        for (const item of ranges(numbered, "C3")) {
            expect(item.speaker).toBeUndefined();
            item.label = ALICE;
        }

        const named = HEARD.map((one) => (one.group === "C3" ? sound("C3", ALICE, { confidence: 0.95 }) : one));
        const fresh = await planned({ transcript, sound: named });
        const again = await planned({ transcript, sound: named, items: numbered });
        expect(ranges(fresh.items, "C3")).toEqual([]);
        expect(ranges(again.items, "C3")).toEqual([]);
    });

    describe("an answer about a whole voice", () => {
        const LATER = "2026-03-03T09:00:00Z";
        const LINES = [7, 10, 11, 12];
        /** The saved voices say Alice, as the engine shows it in a meeting without a project. */
        const saved = HEARD.map((one) =>
            one.group === "C3" ? sound("C3", ALICE, { confidence: 0.92, basis: "everybody" }) : one
        );
        /** Every line alone and near its voice, but the lines of `far`, which sound like somebody else. */
        const heard = (far: readonly number[] = []): Hearing[] =>
            [...groups.lines].map(([index, voice]) => {
                const line = singleHearing({ index, fromSec: index * 10, toSec: index * 10 + 8, voice, groups });
                const main = { group: voice, share: 1, seconds: 8, nearness: far.includes(index) ? 0.2 : 0.8 };
                // Such a line belongs to no voice alone (`byOwnSound`), and its voice still lends it the name.
                return far.includes(index) ? { ...line, main, group: undefined, kind: "uncertain" } : { ...line, main };
            });
        type Items = Awaited<ReturnType<typeof planned>>["items"];
        const open = (items: Items) =>
            items.filter(
                (item): item is QuestionItem =>
                    item.kind === "question" && item.status === "suggested" && item.evidence?.voiceGroup === "C3"
            );
        /** The names on the lines of the voice, with the percentage of a guess. */
        const shown = (items: Items) =>
            items.flatMap((item) =>
                item.kind === "speaker-range" &&
                item.status !== "rejected" &&
                LINES.includes(Number(item.evidence?.transcriptLine))
                    ? [[item.speaker, item.status === "confirmed" ? "heard" : Math.round((item.confidence ?? 0) * 100)]]
                    : []
            );
        const answer = (items: Items, text: string): Items => {
            const record = meetingRecordSchema.parse({
                id: "planning",
                title: "Planning",
                start: START,
                createdAt: START,
                createdBy: "new",
                participants: PEOPLE.map(({ name: person, self }) => ({ name: person, self })),
                items: structuredClone(items),
            });
            const question = open(record.items)[0]!;
            answerQuestion(record, question.id, { answer: text, now: LATER, transcript: meeting.transcript });
            for (const item of record.items) {
                if (item.decidedAt === LATER) {
                    item.decision = {
                        token: `answer-${question.id}`,
                        previous: { status: "suggested" },
                        actor: { kind: "window" },
                    };
                }
            }

            return record.items;
        };
        const asked = async (far?: readonly number[]) => (await planned({ sound: saved, hearings: heard(far) })).items;
        const run = async (items: Items, far?: readonly number[]) =>
            (await planned({ sound: saved, hearings: heard(far), items })).items;

        test("names the rest of the voice as a guess, against every saved sample", async () => {
            const before = await asked();
            expect(shown(before).map(([person]) => person)).toEqual(Array(4).fill(ALICE));
            expect(open(before)).toHaveLength(1);

            const after = await run(answer(before, TOMAS));
            expect(shown(after).filter(([, how]) => how === "heard")).toEqual([[TOMAS, "heard"]]);
            const rest = shown(after).filter(([, how]) => how !== "heard");
            expect(rest).toEqual(Array(3).fill([TOMAS, 67]));
            expect(open(after)).toEqual([]);
        });

        test("that agrees with the engine leaves no line less certain, before and after the next run", async () => {
            const before = await asked();
            const direct = answer(before, ALICE);
            const guesses = (items: Items) => shown(items).filter(([, how]) => how !== "heard");
            expect(guesses(direct)).toEqual(Array(3).fill([ALICE, 92]));
            expect(guesses(await run(direct))).toEqual(Array(3).fill([ALICE, 92]));
        });

        test("that takes nobody clears the refused name from the voice, also where the source wrote it", async () => {
            const direct = answer(await asked(), "none of these");
            expect(shown(direct)).toEqual(Array(3).fill([undefined, 0]));
            // The line that was heard has a refused range, and the run gives it a number beside that.
            const after = await run(direct);
            expect(shown(after)).toEqual(Array(4).fill([undefined, 0]));
            expect(open(after)).toEqual([]);

            // The source wrote the refused name on the lines, and it stands there without a guess of ours.
            const transcript = meeting.transcript.map((entry, index) =>
                LINES.includes(index) ? { ...entry, speaker: ALICE } : entry
            );
            const labelled = direct.map((item) =>
                item.kind === "speaker-range" && LINES.includes(Number(item.evidence?.transcriptLine))
                    ? { ...item, label: ALICE }
                    : item
            );
            const again = await planned({ sound: saved, hearings: heard(), items: labelled, transcript });
            expect(shown(again.items)).toEqual(Array(4).fill([undefined, 0]));
        });

        test("about a line that does not sound like the voice asks once more, and keeps no sure name meanwhile", async () => {
            const [{ clip }] = open(await asked()) as [QuestionItem];
            const first = clip!.fromSec / 10;
            const doubted = await run(answer(await asked(), TOMAS), [first]);
            const rest = () => shown(doubted).filter(([, how]) => how !== "heard");
            expect(rest()).toEqual(Array(3).fill([ALICE, 60]));
            const [second, ...others] = open(doubted);
            expect(others).toEqual([]);
            expect(second!.question).toStartWith(
                `You gave the last clip of this voice to ${TOMAS}, but the rest of the voice sounds like somebody else.`
            );
            expect(second!.clip!.fromSec).not.toBe(clip!.fromSec);
            // Another run keeps the one question and its reason.
            const same = open(await run(doubted, [first]));
            expect(same.map(({ id, question }) => [id, question])).toEqual([[second!.id, second!.question]]);

            const settled = await run(answer(doubted, TOMAS), [first]);
            expect(shown(settled).map(([person]) => person)).toEqual(Array(4).fill(TOMAS));
            expect(open(settled)).toEqual([]);

            // Two clips that both sound like somebody else: nothing asks a third time, and nothing looks sure.
            const next = second!.clip!.fromSec / 10;
            const unsettled = await run(answer(doubted, TOMAS), [first, next]);
            expect(open(unsettled)).toEqual([]);
            for (const [person, how] of shown(unsettled)) {
                expect(how === "heard" ? person : how).toEqual(how === "heard" ? TOMAS : 60);
            }
        });
    });

    test("a name that a person took off one line is not given to that line again, by any way that finds it", async () => {
        const before = (await planned({})).items;
        const on = (items: MeetingItem[], line: number) =>
            items.flatMap((item) =>
                item.kind === "speaker-range" && item.status !== "rejected" && item.evidence?.transcriptLine === line
                    ? [item.speaker]
                    : []
            );
        const named = before.find(
            (item) => item.kind === "speaker-range" && item.status === "suggested" && item.speaker !== undefined
        );
        const line = Number(named?.evidence?.transcriptLine);
        const person = named?.kind === "speaker-range" ? named.speaker : undefined;
        expect(on(before, line)).toEqual([person]);

        // The question about the line offered him, and somebody took none of its people. The range that it refused had
        // another name, so only "none of these" keeps him away.
        const item = { status: "rejected", rules: [], suggestedAt: START, decidedAt: START };
        const asked = {
            ...item,
            id: "i900",
            kind: "question",
            status: "confirmed",
            about: "speaker",
            fromSec: line * 10,
            toSec: line * 10 + 8,
            question: "Who is it?",
            choices: ["Zita Example", person],
            decides: ["i901"],
            priority: 3,
            answer: "none of these",
        };
        const range = {
            ...item,
            id: "i901",
            kind: "speaker-range",
            label: "Speaker",
            fromSec: line * 10,
            toSec: line * 10,
            speaker: "Zita Example",
            evidence: { transcriptLine: line },
            decision: {
                token: "refused",
                previous: { status: "suggested" },
                actor: { kind: "window" },
                entry: { action: "answer", question: "i900" },
            },
        };
        const refused = [asked, range].map((one) => meetingItemSchema.parse(one));
        const after = (await planned({ items: refused })).items;
        expect(on(after, line)).toEqual([]);
        const others = before.filter((item) => item.id !== named?.id && item.kind === "speaker-range");
        for (const { evidence } of others) {
            expect(on(after, Number(evidence?.transcriptLine))).toEqual(on(before, Number(evidence?.transcriptLine)));
        }
    });

    describe("lines that an earlier answer gave to another person", () => {
        const LATER = "2026-03-03T09:00:00Z";
        const TOMAS_ALONE = sound("C1", TOMAS, { confidence: 0.95 });
        /** One range of a line that an act named; `act` is the decision token that its lines share. */
        const named = (line: number, speaker: string, act: string, extra: Record<string, unknown> = {}) => ({
            id: `i${100 + line}`,
            kind: "speaker-range",
            label: "Speaker",
            fromSec: line * 10,
            toSec: line * 10,
            speaker,
            status: "confirmed",
            rules: ["voice-embedding"],
            suggestedAt: START,
            decidedAt: START,
            decision: {
                token: act,
                previous: { status: "suggested" },
                actor: { kind: "window" },
                entry: { action: "answer" },
            },
            evidence: { transcriptLine: line, endSec: line * 10 + 8 },
            ...extra,
        });
        /** What the recording holds: each line's voice with `seconds` of it alone and clear. */
        const heard = (rest: Partial<Record<number, Partial<Hearing> & { clean?: number }>> = {}): Hearing[] =>
            [...groups.lines].map(([index, group]) => {
                const { clean = 3, ...extra } = rest[index] ?? {};
                return {
                    index,
                    fromSec: index * 10,
                    toSec: index * 10 + 8,
                    side: groups.voices.get(group)!.seat,
                    verified: true,
                    kind: "single",
                    digest: `line-${index}`,
                    samples: clean * 16_000,
                    group,
                    main: { group, share: 1, seconds: clean },
                    intervals: [
                        { fromSample: 0, toSample: clean * 16_000, reason: "clean", masks: [], groups: [group] },
                    ],
                    share: 1,
                    seconds: clean,
                    ...extra,
                };
            });
        const mistaken = [1, 5, 9].map((line) => named(line, ALICE, "a1"));
        const run = (options: Parameters<typeof planned>[0] = {}) =>
            planned({ items: mistaken, hearings: heard(), withoutAnswers: [TOMAS_ALONE], ...options });
        const about = ({ questions }: Pick<Awaited<ReturnType<typeof planned>>, "questions">) =>
            questions.filter((one) => contradictionOf(one) !== undefined);
        const lines = (one: Awaited<ReturnType<typeof planned>>) =>
            about(one).map((question) => contradictionOf(question)!.lines.map(({ index }) => index));

        test("asks one question for all lines of the pair and plays the clearest one", async () => {
            const result = await run({
                items: [...mistaken, named(3, ALICE, "a1")],
                hearings: heard({ 5: { clean: 6 } }),
            });
            const [question, ...others] = about(result);
            expect(others).toEqual([]);
            expect(question!.question).toBe(
                `You gave 3 lines to ${ALICE}, and the voice in them is ${TOMAS}'s. Who speaks there?`
            );
            expect(question!.choices).toEqual([TOMAS, ALICE, OWNER]);
            expect(question!.decides).toEqual(["i101", "i105", "i109"]);
            expect(question!.clip).toEqual({ fromSec: 50, toSec: 58 });
            // Neither a refusal of all people nor a split fits lines that have a name.
            const rows = reviewRow(result.record, question!).choices?.map((choice) => choice.role);
            expect(rows).not.toContain("none");
            expect(rows).not.toContain("split");
            // Nothing is changed before a person answers.
            expect(result.items.filter((item) => item.status === "confirmed")).toHaveLength(4);
        });

        test("the name of the voice needs evidence that the answer did not make", async () => {
            // The sound of this run learned the voice from the answer itself; without it nobody names the voice.
            expect(about(await run({ withoutAnswers: [], sound: [] }))).toEqual([]);
            // Prints of any seat are a guess, and 85 percent is not sure enough.
            const quiet = { group: "C3", items: [7, 10, 11, 12].map((line) => named(line, ALICE, "a1")) };
            for (const [rest, asked] of [
                [{ confidence: 0.95 }, 1],
                [{ confidence: 0.95, basis: "any-seat" }, 0],
                [{ confidence: 0.85 }, 0],
            ] as const) {
                const result = await run({
                    items: quiet.items,
                    withoutAnswers: [sound(quiet.group, TOMAS, rest)],
                });
                expect(about(result)).toHaveLength(asked);
            }
        });

        test("a line named by ear, a short line and an answer about one line ask nothing", async () => {
            expect(lines(await run({ hearings: heard({ 5: { clean: 1.5 } }) }))).toEqual([[1, 9]]);
            expect(
                lines(await run({ hearings: heard({ 1: { clean: 2 }, 5: { clean: 1 }, 9: { clean: 2 } }) }))
            ).toEqual([]);
            expect(lines(await run({ hearings: heard({ 9: { channel: "energy" } }) }))).toEqual([[1, 5]]);
            expect(lines(await run({ hearings: heard({ 9: { channel: "words" } }) }))).toEqual([[1, 5]]);
            const single = [named(1, ALICE, "a1"), named(5, ALICE, "a2"), named(9, ALICE, "a3")];
            expect(lines(await run({ items: single }))).toEqual([]);
            const assignments = [
                { id: "a1", label: "Speaker", fromSec: 50, toSec: 50, person: ALICE, at: START, via: "assign" },
            ];
            expect(lines(await run({ assignments }))).toEqual([[1, 9]]);
        });

        test("an answer copied to look-alike lines counts, and an ear-named voice outranks its samples", async () => {
            const copied = [1, 5].map((line) =>
                named(line, ALICE, "", {
                    status: "suggested",
                    decidedAt: undefined,
                    decision: undefined,
                    rules: ["voice-embedding", "user"],
                    evidence: { transcriptLine: line, endSec: line * 10 + 8, propagatedFrom: "i90" },
                })
            );
            const result = await run({ items: copied });
            expect(lines(result)).toEqual([[1, 5]]);
            expect(about(result)[0]!.question).toStartWith(
                `Your answer about another line gave 2 lines to ${ALICE}, and`
            );
            // The transcript shows what it showed until somebody answers.
            const shown = correctTranscript({
                record: result.record,
                transcript: meeting.transcript,
                config: meetingsConfigSchema.parse({}),
                format: "json",
                withSuggested: true,
            }).entries;
            expect([1, 5].map((line) => [shown[line]!.speaker, shown[line]!.questioned])).toEqual([
                [ALICE, undefined],
                [ALICE, undefined],
            ]);
            const ear = heard(Object.fromEntries([1, 5, 9].map((line) => [line, { earNamed: ALICE }])));
            expect(
                about(await run({ hearings: ear, withoutAnswers: [sound("C1", TOMAS, { confidence: 0.7 })] }))
            ).toEqual([]);
            const other = heard(Object.fromEntries([1, 5, 9].map((line) => [line, { earNamed: OWNER }])));
            expect(contradictionOf(about(await run({ hearings: other }))[0])).toMatchObject({
                voice: OWNER,
                source: "ear",
            });
            // The samples of other meetings are sure that the answer is right.
            const right = [1, 5, 9].map((line) => named(line, TOMAS, "a1"));
            expect(about(await run({ items: right, hearings: other }))).toEqual([]);
        });

        test("answers that give one voice to two people ask once, when most of them agree", async () => {
            const voice = [7, 10, 11, 12];
            const against = [named(7, ALICE, "a1"), named(3, ALICE, "a1")];
            const items = [...against, ...[10, 11, 12].map((line) => named(line, TOMAS, `b${line}`))];
            const hearings = heard({ 7: { clean: 6 } });
            const result = await run({ items, hearings, withoutAnswers: [] });
            expect(groups.lines.get(voice[0]!)).toBe("C3");
            expect(lines(result)).toEqual([[7]]);
            expect(about(result)[0]!.question).toBe(
                `You gave one line to ${ALICE}, and your other answers give the voice in it to ${TOMAS}. Who speaks there?`
            );
            expect(lines(await run({ items: items.slice(0, -1), hearings, withoutAnswers: [] }))).toEqual([]);
        });

        test("a second run asks nothing more, whatever became of the question", async () => {
            const first = await run();
            const [question] = about(first);
            const again = await run({ items: first.items });
            expect(about(again)).toEqual([question!]);
            const decided = (extra: Record<string, unknown>) =>
                first.items.map((item) => (item.id === question!.id ? { ...item, ...extra } : item));
            const stamp = {
                token: "t",
                previous: { status: "suggested" },
                actor: { kind: "window" },
                entry: { action: "skip" },
            };
            for (const extra of [
                { status: "rejected", decision: stamp, decidedAt: LATER },
                { status: "confirmed", answer: ALICE, decision: stamp, decidedAt: LATER },
            ]) {
                expect(about(await run({ items: decided(extra) }))).toHaveLength(1);
            }

            // The name of the voice goes away and comes back: one question closes and opens again.
            const gone = await run({ items: first.items, withoutAnswers: [], sound: [] });
            expect(about(gone).map(({ id, status }) => [id, status])).toEqual([[question!.id, "rejected"]]);
            const back = await run({ items: gone.items });
            expect(about(back).map(({ id, status }) => [id, status])).toEqual([[question!.id, "suggested"]]);
            // A person who names the lines again after the question has answered it.
            const later = first.items.map((item) =>
                ["i101", "i105", "i109"].includes(item.id) ? { ...item, decidedAt: LATER } : item
            );
            expect(about(await run({ items: later })).map(({ status }) => status)).toEqual(["rejected"]);
        });
    });

    test("only automatic names whole voices, so the other modes never reach the witnesses", () => {
        expect(MeetingEngine.named("automatic").wholeVoices).toBe(true);
        for (const mode of ["legacy", "guarded", "three-pass"] as const) {
            expect(MeetingEngine.named(mode).wholeVoices).toBe(false);
        }
    });
});
