import { describe, expect, test } from "bun:test";
import { meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { applySuggestionChanges, type SuggestInputs } from "../../suggest";
import { correctTranscript } from "../../transcript-corrections";
import type { VoiceGroups } from "../../voice-names";
import type { GroupName } from "../identity/GroupNaming";
import { MeetingEngine } from "../MeetingEngine";
import { AGREED_MOST, joinWitnesses } from "./agreement";
import { voiceFindingOf } from "./finding";
import { possiblePeople } from "./people";
import { PROFILE_MIN_LINES, profileFeatures, wordProfile } from "./profile";
import type { WordsName, WordsPerson, WordsRule, WordsWitness } from "./types";
import { type NameVoicesInput, nameVoices, type VoiceNames, voiceLabels } from "./VoiceNames";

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
    const list = (from: ReturnType<typeof record>, project: string[] = []) =>
        possiblePeople({
            record: from,
            participants: [],
            project: project.map((name) => ({ name })),
            excluded: (name) => name === "Mluvící Počítač",
            personName: (name) => name,
        });

    test("takes the first source that names somebody besides the owner", () => {
        const calendar = { calendar: { from: "test", attendees: ["Karel Kalendář"] } };
        expect(
            list(record({ ...calendar, participants: [{ name: OWNER, self: true }, { name: ALICE }] }), [TOMAS])
        ).toEqual({
            from: "attendance",
            people: [
                { name: OWNER, self: true },
                { name: ALICE, self: false },
            ],
        });
        expect(list(record(calendar), [TOMAS])).toEqual({
            from: "project",
            people: [
                { name: TOMAS, self: false },
                { name: OWNER, self: true },
            ],
        });
        expect(list(record(calendar)).from).toBe("calendar");
        expect(list(record())).toEqual({ from: "nobody", people: [{ name: OWNER, self: true }] });
    });

    test("this Mac's own voice is nobody, and alone it does not hide the next source", () => {
        const spoken = record({ participants: [{ name: OWNER, self: true }, { name: "Mluvící Počítač" }] });
        expect(list(spoken, [TOMAS])).toMatchObject({ from: "project" });
        expect(list(spoken).people.map(({ name }) => name)).toEqual([OWNER]);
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

    test("the rules are silent in a language they do not know, and the sound stands", async () => {
        const { names } = await name({ sound: HEARD, language: "en" });
        expect(states(names).C1).toEqual(["voice-only", TOMAS]);
        expect(states(names).C3).toEqual(["neither", undefined]);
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
        voices: new Map([...PLANNING.groups.voices].map(([id, voice]) => [id, { ...voice, seconds: 60 }])),
    };

    async function planned(
        options: {
            groups?: VoiceGroups;
            sound?: GroupName[];
            items?: unknown[];
            people?: NameVoicesInput["people"];
        } = {}
    ) {
        const used = options.groups ?? groups;
        const { names } = await name({
            sound: options.sound ?? HEARD,
            groups: used,
            ...(options.people ? { people: options.people, profiled: options.people.people } : {}),
        });
        const record = meetingRecordSchema.parse({
            id: "planning",
            title: "Planning",
            start: START,
            createdAt: START,
            createdBy: "new",
            participants: options.people ? [] : PEOPLE.map(({ name: person, self }) => ({ name: person, self })),
            items: options.items ?? [],
        });
        const inputs: SuggestInputs = {
            record,
            meeting,
            now: START,
            rules: ["speakers", "evidence"],
            dictionary: { abbrExpansion: "every", entries: [] },
            sourceWords: [],
            labels: voiceLabels([], names, used),
            voiceNames: names,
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

    test("a voice with little speech shows its guess and asks nothing", async () => {
        const short = await planned({ groups: PLANNING.groups });
        expect(short.questions.map((question) => question.evidence?.voiceGroup)).toEqual(["C3"]);
        expect(short.items.some((item) => item.kind === "speaker-range" && item.evidence?.voiceGroup === "C2")).toBe(
            true
        );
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
});
