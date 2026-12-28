import { describe, expect, test } from "bun:test";
import { meetingItemSchema } from "@genesiscz/utils/meetings/record";
import type { VoiceLibrarySnapshot } from "@genesiscz/utils/meetings/voice-library";
import { meetingVoices } from "../../shared-voices/read";
import type { LineLabel } from "../../speaker-labels/types";
import { groupAnchors, nameGroupsByAnswers } from "./GroupAnchors";
import { groupBand, groupNaming, nameGroupLines, nameGroups, nameGroupsWith, poolVoice } from "./GroupNaming";
import { nameGroupsByLibrary, openList } from "./LibraryNames";
import { voiceByOwnSound } from "./LineVoice";
import { CHANNEL_CONFIDENCE, mainVoiceConfidence } from "./MainVoice";
import { savedLines } from "./SavedLines";
import { type AnonymousVoice, groupAnonymousVoices } from "./SharedVoices";

const DIMENSION = 64;

/** A repeatable source of vectors, so a failure reproduces. */
function vectors(seed: number) {
    let state = seed;
    const next = () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296 - 0.5;
    };
    const voice = () => Array.from({ length: DIMENSION }, next);
    /** A voice that resembles none of the given ones: their directions are taken out of it. */
    const unlike = (others: number[][]) => {
        const stranger = voice();
        const basis: number[][] = [];
        for (const other of others) {
            const rest = [...other];
            for (const axis of basis) {
                const along = rest.reduce((sum, value, i) => sum + value * axis[i]!, 0);
                rest.forEach((_, i) => {
                    rest[i]! -= along * axis[i]!;
                });
            }
            const length = Math.hypot(...rest);
            basis.push(rest.map((value) => value / length));
        }
        for (const axis of basis) {
            const along = stranger.reduce((sum, value, i) => sum + value * axis[i]!, 0);
            stranger.forEach((_, i) => {
                stranger[i]! -= along * axis[i]!;
            });
        }
        return stranger;
    };
    /** The same voice heard again: mostly the person, a little of the room. */
    const heard = (person: number[], noise = 0.35) => person.map((value) => value + noise * next());
    return { voice, heard, unlike };
}

function room() {
    const { voice, heard, unlike } = vectors(1219);
    const alice = voice();
    const bob = voice();
    const cohort = Array.from({ length: 12 }, voice);
    const candidates = [
        { person: "Alice Example", prints: [heard(alice), heard(alice), heard(alice)] },
        { person: "Bob Example", prints: [heard(bob), heard(bob), heard(bob)] },
    ];
    const stranger = unlike(candidates.flatMap((candidate) => candidate.prints));
    return { heard, alice, bob, stranger, cohort, candidates };
}

describe("nameGroups", () => {
    test("matches each group with its person and standardises the score against the cohort", () => {
        const { heard, alice, bob, cohort, candidates } = room();
        const names = nameGroups({
            groups: [
                { group: "s1", vector: heard(bob), seconds: 120 },
                { group: "s2", vector: heard(alice), seconds: 90 },
            ],
            candidates,
            cohort,
        });

        expect(names.map((name) => [name.group, name.person, name.outcome])).toEqual([
            ["s1", "Bob Example", "named"],
            ["s2", "Alice Example", "named"],
        ]);
        for (const name of names) {
            expect(name.cosine).toBeGreaterThan(0.8);
            // The cohort's own level is zero, so a person's group stands several spreads above it.
            expect(name.normalised).toBeGreaterThan(4);
            expect(name.lead).toBeGreaterThan(4);
            expect(name.confidence).toBeGreaterThan(0.5);
            expect(name.confidence).toBeLessThanOrEqual(1);
        }
    });

    test("gives one group to each person first when both groups lean to the same print", () => {
        const { heard, alice, bob, cohort, candidates } = room();
        // The second group is a blend that leans slightly to Alice; the first one is plainly hers.
        const blend = alice.map((value, i) => 0.52 * value + 0.48 * bob[i]!);
        const names = nameGroups({
            groups: [
                { group: "s1", vector: heard(alice, 0.1), seconds: 200 },
                { group: "s2", vector: blend, seconds: 200 },
            ],
            candidates,
            cohort,
        });

        expect(names[0]).toMatchObject({ person: "Alice Example", outcome: "named" });
        // Bob takes the group Alice did not need. It is shown as a guess, because its own vector preferred her.
        expect(names[1]).toMatchObject({ person: "Bob Example", outcome: "guess" });
        expect(names[1]!.confidence).toBeLessThan(names[0]!.confidence);
    });

    test("lets a spare group join its best person when that person leads clearly", () => {
        const { heard, alice, bob, cohort, candidates } = room();
        const names = nameGroups({
            groups: [
                { group: "s1", vector: heard(alice), seconds: 300 },
                { group: "s2", vector: heard(bob), seconds: 200 },
                { group: "s3", vector: heard(alice), seconds: 40 },
                { group: "s4", vector: heard(alice), seconds: 2 },
            ],
            candidates,
            cohort,
        });

        expect(names.map((name) => [name.person, name.outcome])).toEqual([
            ["Alice Example", "named"],
            ["Bob Example", "named"],
            ["Alice Example", "named"],
            // Two seconds are one short sound: shown, never applied by itself.
            ["Alice Example", "guess"],
        ]);
    });

    test("leaves a group far from everyone unknown, unless one attendee without prints is left for it", () => {
        const { heard, alice, bob, stranger, cohort, candidates } = room();
        const groups = [
            { group: "s1", vector: heard(alice), seconds: 100 },
            { group: "s2", vector: stranger, seconds: 100 },
        ];
        const names = nameGroups({ groups, candidates, cohort });

        expect(names[0]).toMatchObject({ person: "Alice Example", outcome: "named" });
        expect(names[1]!.outcome).toBe("unknown");
        expect(names[1]!.person).toBeUndefined();
        expect(names[1]!.confidence).toBeLessThan(0.5);
        // Carol attended without a print: the one substantial group nobody took is her guess, never her name.
        const withCarol = nameGroups({
            groups,
            candidates: [...candidates, { person: "Carol Example", prints: [] }],
            cohort,
        });
        expect(withCarol[0]).toEqual(names[0]!);
        expect(withCarol[1]).toEqual({
            group: "s2",
            person: "Carol Example",
            cosine: 0,
            normalised: 0,
            lead: 0,
            confidence: groupNaming.eliminationConfidence,
            outcome: "guess",
            basis: "elimination",
        });

        // Without a cohort the fixed measure of two different people stands in, with the same outcomes.
        const bare = nameGroups({
            groups: [
                { group: "s1", vector: heard(bob), seconds: 100 },
                { group: "s2", vector: stranger, seconds: 100 },
            ],
            candidates,
            cohort: [],
        });
        expect(bare.map((name) => [name.person, name.outcome])).toEqual([
            ["Bob Example", "named"],
            [undefined, "unknown"],
        ]);
        expect(nameGroups({ groups: [{ group: "s1", vector: alice, seconds: 9 }], candidates: [], cohort })).toEqual([
            { group: "s1", cosine: 0, normalised: 0, lead: 0, confidence: 0, outcome: "unknown" },
        ]);
    });
});

describe("attendees without prints", () => {
    const carol = { person: "Carol Example", prints: [] };
    const dan = { person: "Dan Example", prints: [] };

    test("a spare group that would join a printed person is kept free, and is the guess for the one left", () => {
        const { heard, alice, bob, stranger, cohort, candidates } = room();
        // Carol's voice leans to Alice's so much that the whole match alone would give Alice this group too.
        const carolish = alice.map((value, i) => 0.8 * value + 0.8 * stranger[i]!);
        const groups = [
            { group: "s1", vector: heard(alice, 0.1), seconds: 300 },
            { group: "s2", vector: heard(bob, 0.1), seconds: 200 },
            { group: "s3", vector: carolish, seconds: 120 },
        ];
        const closed = nameGroupsWith(
            { groups, candidates: [...candidates, carol], cohort },
            { ...groupNaming, substantialSeconds: 1e9 }
        );
        expect(closed.map((name) => [name.person, name.outcome])).toEqual([
            ["Alice Example", "named"],
            ["Bob Example", "named"],
            ["Alice Example", "named"],
        ]);

        const names = nameGroups({ groups, candidates: [...candidates, carol], cohort });
        expect(names.slice(0, 2)).toEqual(closed.slice(0, 2));
        expect(names[2]).toMatchObject({ person: "Carol Example", outcome: "guess", basis: "elimination" });

        // Two attendees without prints: two substantial groups keep no name, and nobody is guessed by elimination.
        const two = nameGroups({ groups, candidates: [...candidates, carol, dan], cohort });
        expect(two.filter((name) => name.outcome === "named")).toHaveLength(1);
        expect(two.map((name) => name.basis)).toEqual([undefined, undefined, undefined]);
        expect(two[2]).toMatchObject({ person: "Alice Example", outcome: "guess" });
    });

    test("guesses hold their people's places too, and the last person's guess is as weak as the weakest of them", () => {
        const { alice, bob, stranger, candidates } = room();
        // At this distance a match is a guess without a cohort, never an applied name.
        const near = (voice: readonly number[]) =>
            voice.map((value, i) => 0.75 * value + 0.66 * (stranger[i - 1] ?? 0));
        const groups = [
            { group: "s1", vector: near(alice), seconds: 300 },
            { group: "s2", vector: near(bob), seconds: 200 },
            { group: "s3", vector: stranger, seconds: 120 },
        ];
        const names = nameGroups({ groups, candidates: [...candidates, carol], cohort: [] });

        expect(names.map((name) => [name.person, name.outcome, name.basis])).toEqual([
            ["Alice Example", "guess", undefined],
            ["Bob Example", "guess", undefined],
            ["Carol Example", "guess", "elimination"],
        ]);
        const weakest = Math.min(names[0]!.confidence, names[1]!.confidence);
        expect(names[2]!.confidence).toBeCloseTo(groupNaming.eliminationConfidence * weakest);

        const two = nameGroups({ groups, candidates: [...candidates, carol, dan], cohort: [] });
        expect(two[2]).toMatchObject({ outcome: "unknown" });
    });

    test("the only group of a printed person keeps that person's guess, not a guess by elimination", () => {
        const { heard, alice, cohort, candidates } = room();
        // One voice in the room, and it is Alice's. Bob and Carol are present and silent.
        const names = nameGroups({
            groups: [{ group: "s1", vector: heard(alice, 0.1), seconds: 300 }],
            candidates: [...candidates, carol],
            cohort,
        });

        expect(names[0]).toMatchObject({ person: "Alice Example", outcome: "guess" });
        expect(names[0]!.basis).toBeUndefined();
    });

    test("a fragment under the substantial bar neither keeps the place nor blocks the guess", () => {
        const { heard, alice, bob, stranger, cohort, candidates } = room();
        const names = nameGroups({
            groups: [
                { group: "s1", vector: heard(alice), seconds: 300 },
                { group: "s2", vector: heard(bob), seconds: 200 },
                { group: "s3", vector: stranger.map((value) => -value), seconds: 20 },
                { group: "s4", vector: stranger, seconds: 120 },
            ],
            candidates: [...candidates, carol],
            cohort,
        });

        expect(names.map((name) => [name.person, name.outcome, name.basis])).toEqual([
            ["Alice Example", "named", undefined],
            ["Bob Example", "named", undefined],
            [undefined, "unknown", undefined],
            ["Carol Example", "guess", "elimination"],
        ]);
    });
});

test("groupBand: sure from 80 %, check below, and always check for a guess without a same-track match", () => {
    expect(groupBand({ confidence: 0.8 })).toBe("sure");
    expect(groupBand({ confidence: 0.79 })).toBe("check");
    expect(groupBand({ confidence: 0.95, basis: "elimination" })).toBe("check");
    expect(groupBand({ confidence: 0.95, basis: "any-seat" })).toBe("check");
});

describe("nameGroupLines", () => {
    test("a line takes its group's name, and a line that prefers another person is a guess that stays shown", () => {
        const { heard, alice, bob, cohort, candidates } = room();
        const names = nameGroups({
            groups: [
                { group: "s1", vector: heard(alice), seconds: 100 },
                { group: "s2", vector: Array<number>(DIMENSION).fill(0), seconds: 100 },
            ],
            candidates,
            cohort,
        });
        const lines = nameGroupLines({
            names,
            candidates,
            lines: [
                { line: 0, group: "s1", vector: heard(alice) },
                { line: 1, group: "s1", vector: heard(bob) },
                { line: 2, group: "s1" },
                { line: 3, group: "s2", vector: heard(bob) },
                { line: 4, group: "s9", vector: heard(bob) },
            ],
        });

        const confidence = names[0]!.confidence;
        expect(lines[0]).toEqual({ line: 0, group: "s1", person: "Alice Example", confidence, outcome: "named" });
        expect(lines[1]).toMatchObject({ person: "Alice Example", confidence, outcome: "guess" });
        expect(lines[1]!.dissent?.person).toBe("Bob Example");
        expect(lines[1]!.dissent!.lead).toBeGreaterThan(0.5);
        // No vector of its own: the line cannot dissent.
        expect(lines[2]).toMatchObject({ person: "Alice Example", outcome: "named" });
        // A group without a usable vector, and a group nobody named.
        expect(lines[3]).toEqual({ line: 3, group: "s2", confidence: 0, outcome: "unknown" });
        expect(lines[4]).toEqual({ line: 4, group: "s9", confidence: 0, outcome: "unknown" });
    });
});

describe("nameGroupsByAnswers", () => {
    const answers = (group: string, person: string, vectors: number[][]) =>
        vectors.map((vector) => ({ group, person, vector }));

    test("a group takes the person its answered lines name, and a group without answers the closest answered voice", () => {
        const { heard, alice, bob, stranger } = room();
        const { names, candidates } = nameGroupsByAnswers({
            groups: [
                { group: "s1", vector: heard(alice), seconds: 100 },
                { group: "s2", vector: heard(bob), seconds: 100 },
                { group: "s4", vector: stranger, seconds: 100 },
            ],
            anchors: [
                ...answers("s1", "Alice Example", [heard(alice), heard(alice), heard(alice)]),
                ...answers("s3", "Bob Example", [heard(bob), heard(bob), heard(bob), heard(bob)]),
            ],
        });

        // Three answers that agree are sure; four answers of the compared person are sure; the stranger has no name.
        expect(names.map((name) => [name.group, name.person, name.basis, groupBand(name)])).toEqual([
            ["s1", "Alice Example", "answered", "sure"],
            ["s2", "Bob Example", "answered", "sure"],
        ]);
        expect(names.every((name) => name.outcome === "guess")).toBe(true);
        expect(candidates.map((candidate) => [candidate.person, candidate.prints.length])).toEqual([
            ["Alice Example", 3],
            ["Bob Example", 4],
        ]);
    });

    test("answers for two people, one answered person, and fewer groups than people keep a group unsure", () => {
        const { heard, alice, bob } = room();
        const s1 = { group: "s1", vector: heard(alice), seconds: 100 };
        const three = answers("s1", "Alice Example", [heard(alice), heard(alice), heard(alice)]);
        const one = answers("s1", "Bob Example", [heard(bob)]);
        const named = (input: Parameters<typeof nameGroupsByAnswers>[0]) =>
            nameGroupsByAnswers(input).names.map((name) => [name.group, name.person, name.confidence]);

        // Two voices in one group: the majority names it, with the share of its answers as the confidence.
        expect(named({ groups: [s1], anchors: [...three, ...one] })).toEqual([["s1", "Alice Example", 4 / 6]]);
        // An even split decides nothing.
        expect(named({ groups: [s1], anchors: [three[0]!, ...one] })).toEqual([]);
        // Two answers are under the sure count.
        expect(named({ groups: [s1], anchors: three.slice(0, 2) })).toEqual([["s1", "Alice Example", 0.75]]);
        // One answered person has nobody to lead: a group without answers is hers only as an unsure guess.
        const lone = nameGroupsByAnswers({
            groups: [{ group: "s2", vector: heard(alice), seconds: 100 }],
            anchors: [...three, ...answers("s1", "Alice Example", [heard(alice), heard(alice)])],
        }).names;
        expect(lone.map((name) => [name.person, groupBand(name)])).toEqual([["Alice Example", "check"]]);
        // Answers without a vector took no part in the comparison, so they do not make a compared group more certain.
        const compared = (extra: number) =>
            nameGroupsByAnswers({
                groups: [{ group: "s2", vector: heard(alice), seconds: 100 }],
                anchors: [
                    ...three.slice(0, 1),
                    ...one,
                    ...Array.from({ length: extra }, () => ({ group: "s1", person: "Alice Example" })),
                ],
            }).names.map((name) => [name.person, name.confidence]);
        expect(compared(3)).toEqual([["Alice Example", 0.5]]);
        expect(compared(3)).toEqual(compared(0));
        // Three people at the microphone and one group: the grouping merged voices.
        expect(named({ groups: [s1], anchors: three, seated: 3 })).toEqual([
            ["s1", "Alice Example", groupAnchors.merged],
        ]);
    });
});

test("poolVoice weighs each piece by its seconds and ignores its loudness", () => {
    const pooled = poolVoice([
        { vector: [10, 0], seconds: 1 },
        { vector: [0, 0.1], seconds: 3 },
        { vector: [0, 0], seconds: 5 },
        { vector: [1, 2, 3], seconds: 5 },
    ])!;

    expect(pooled.seconds).toBe(4);
    expect(pooled.vector[0]! / pooled.vector[1]!).toBeCloseTo(1 / 3, 6);
    expect(poolVoice([])).toBeUndefined();
});

describe("nameGroupsByLibrary", () => {
    const model = "fixture-model";
    const { heard, alice, bob, stranger, candidates } = room();
    const view: VoiceLibrarySnapshot = {
        library: {
            version: 2,
            revision: 1,
            model,
            samples: candidates.flatMap(({ person, prints }, owner) =>
                prints.map((embedding, at) => ({
                    id: `vs_${owner}${at}` as const,
                    owner: { name: person },
                    project: "shop",
                    origin: "answer" as const,
                    acquiredBy: "live" as const,
                    meeting: "earlier",
                    fromSec: at * 10,
                    toSec: at * 10 + 5,
                    seat: "call" as const,
                    track: "system",
                    sourceSha: "a".repeat(64),
                    embedding,
                    confirmedAt: "2026-03-01T09:00:00Z",
                    source: { rootMeeting: "earlier", lineKey: `${at}`, recordingKey: "earlier" },
                }))
            ),
            rejected: [],
            imports: [],
            receipts: [],
        },
        conflicts: [],
        merges: [],
        knownOwners: [],
    };
    const voice = (group: string, vector: number[], seconds = 60, encoder = model) => ({
        group,
        seat: "call" as const,
        track: "system",
        vector,
        seconds,
        model: encoder,
    });
    const names = (groups: ReturnType<typeof voice>[], listed?: string[]) =>
        nameGroupsByLibrary({ groups, view, ...(listed ? { listed } : {}), personName: (name) => name }).map(
            ({ group, person, outcome, basis }) => [group, person, outcome, basis]
        );

    test("without a list a saved voice is a guess, twice when two groups are one person, and a stranger nobody", () => {
        expect(
            names([voice("a", heard(alice)), voice("a2", heard(alice)), voice("b", heard(bob)), voice("s", stranger)])
        ).toEqual([
            ["a", "Alice Example", "guess", "everybody"],
            ["a2", "Alice Example", "guess", "everybody"],
            ["b", "Bob Example", "guess", "everybody"],
        ]);
    });

    test("a sample without an address never pools two namesakes with different addresses", () => {
        const [first] = view.library.samples;
        const saved = (id: string, embedding: number[], email?: string) => ({
            ...first!,
            id: `vs_${id}` as const,
            owner: { name: "Alice Example", ...(email ? { email } : {}) },
            embedding,
        });
        const namesakes: VoiceLibrarySnapshot = {
            ...view,
            library: {
                ...view.library,
                samples: [
                    saved("a", heard(alice)),
                    saved("b", heard(alice), "alice@example.com"),
                    saved("c", heard(bob), "alice@work.example.com"),
                ],
            },
        };
        const cosine = (vector: number[], listed?: string[]) =>
            nameGroupsByLibrary({
                groups: [voice("g", vector)],
                view: namesakes,
                ...(listed ? { listed } : {}),
                personName: (name) => name,
            })[0]?.cosine;
        // Pooled, the two voices would give one print between them, and neither would come near it.
        for (const listed of [undefined, ["Alice Example"]]) {
            expect(cosine(heard(alice), listed)).toBeGreaterThan(0.9);
            expect(cosine(heard(bob), listed)).toBeGreaterThan(0.9);
        }
    });

    test("a short voice and a voice of another encoder stay unnamed", () => {
        expect(
            names([voice("a", heard(alice), openList.minSeconds - 1), voice("b", heard(bob), 60, "another-model")])
        ).toEqual([]);
    });

    test("a whole voice that only a fact names is compared with voices of its own side alone", () => {
        const [first, ...rest] = view.library.samples;
        const taught = { ...first!, source: { ...first!.source, lineKey: '["fact-v1","g"]' } };
        const others = rest.filter(({ owner }) => owner.name !== first!.owner.name);
        const facts = { ...view, library: { ...view.library, samples: [taught, ...others] } };
        const named = (seat: "call" | "mic", listed?: string[]) =>
            nameGroupsByLibrary({
                groups: [{ ...voice("a", heard(alice)), seat }],
                view: facts,
                ...(listed ? { listed } : {}),
                personName: (name) => name,
            }).map(({ person }) => person);
        expect(named("call")).toEqual(["Alice Example"]);
        expect(named("mic")).toEqual([]);
        expect(named("mic", ["Alice Example"])).toEqual([]);
    });

    test("with a list only the people on it compete, and nobody is named because he is left over", () => {
        expect(names([voice("a", heard(alice)), voice("b", heard(bob))], ["Alice Example", "Karel Example"])).toEqual([
            ["a", "Alice Example", "guess", "any-seat"],
        ]);
    });
});

describe("meetingVoices", () => {
    test("a kept voice fits only a record voice of its own side, and one of an unknown side fits none", () => {
        const item = {
            id: "i1",
            kind: "speaker-range" as const,
            status: "suggested" as const,
            fromSec: 0,
            toSec: 60,
            label: "Room",
            rules: [],
            suggestedAt: "2026-03-02T09:00:00Z",
            evidence: { voiceGroup: "v", seat: "call", witnesses: { state: "voice-only", people: "voices" } },
        };
        const found = (seat?: "mic" | "call") =>
            meetingVoices({ id: "m", items: [meetingItemSchema.parse(item)] }, [
                {
                    encoder: "enc",
                    ...(seat ? { seat } : {}),
                    turns: [{ group: "0", fromSec: 0, toSec: 60 }],
                    voices: [{ group: "0", vector: [1, 0], seconds: 60 }],
                },
            ]).map(({ voice }) => voice);

        expect(found("call")).toEqual(["v"]);
        expect(found("mic")).toEqual([]);
        expect(found()).toEqual([]);
    });
});

describe("groupAnonymousVoices", () => {
    const { heard, alice, bob, stranger } = room();
    const voice = (meeting: string, vector: number[], more: Partial<AnonymousVoice> = {}): AnonymousVoice => ({
        meeting,
        recording: "0",
        voice: `${meeting}-voice`,
        seat: "call",
        encoder: "fixture",
        vector,
        seconds: 60,
        ...more,
    });
    const groups = (voices: AnonymousVoice[], apart?: (a: AnonymousVoice, b: AnonymousVoice) => boolean) =>
        groupAnonymousVoices(voices, apart ? { apart } : {}).map((group) => group.map((one) => one.voice));

    test("one unknown person in three meetings is one group, and somebody heard once is in none", () => {
        const voices = [voice("mon", heard(alice)), voice("wed", heard(alice)), voice("tue", heard(alice))];
        const all = [["mon-voice", "tue-voice", "wed-voice"]];
        expect(groups([...voices, voice("fri", heard(bob))])).toEqual(all);
        expect(groups(voices.toReversed()).map((group) => group.toSorted())).toEqual(all);
    });

    test("two voices join from a likeness of 90 %, where a guess about a name needs 65 %", () => {
        const unit = (vector: number[]) => vector.map((value) => value / Math.hypot(...vector));
        const [near, far] = [unit(alice), unit(stranger)];
        const like = (cosine: number) =>
            near.map((value, i) => cosine * value + Math.sqrt(1 - cosine * cosine) * far[i]!);
        const joined = (cosine: number) => groups([voice("mon", near), voice("tue", like(cosine))]).length;
        expect([0.81, 0.77, 0.7].map(joined)).toEqual([1, 0, 0]);
    });

    test("the other side, another encoder and a short voice do not join", () => {
        for (const more of [{ seat: "mic" }, { encoder: "other" }, { seconds: 29 }] as const) {
            expect(groups([voice("mon", heard(alice)), voice("tue", heard(alice), more)])).toEqual([]);
        }
    });

    test("two voices of one recording stay apart, also when a third voice is near both", () => {
        const other = voice("mon", heard(alice), { voice: "mon-other" });
        const found = groups([voice("mon", heard(alice)), other, voice("tue", heard(alice))]);
        expect(found).toHaveLength(1);
        expect(found[0]).toHaveLength(2);
        // The next recording of a joined meeting hears the same person again.
        expect(groups([voice("mon", heard(alice)), { ...other, recording: "1" }])).toHaveLength(1);
    });

    test("a pair that somebody told apart splits the group, and a chain of near voices never joins two people", () => {
        const three = ["mon", "tue", "wed"].map((day) => voice(day, heard(alice)));
        const found = groups(three, (a, b) => [a.meeting, b.meeting].toSorted().join() === "mon,tue");
        expect(found).toHaveLength(1);
        expect(found[0]).toContain("wed-voice");
        expect(found[0]).toHaveLength(2);
        const turned = (degrees: number) =>
            alice.map((_, i) => (i < 2 ? (i === 0 ? Math.cos : Math.sin)((degrees * Math.PI) / 180) : 0));
        const chain = groups([voice("mon", turned(0)), voice("tue", turned(30)), voice("wed", turned(60))]);
        expect(chain.map((group) => group.length)).toEqual([2]);
    });
});

describe("a line whose own sound is not the voice that the grouping gave it", () => {
    const main = { group: "a", share: 0.9, seconds: 3 };

    test("moves to the other voice of the meeting only when that one is near, and clearly nearer", () => {
        const near = (own: number, cosine: number) => ({ own, other: { group: "b", cosine } });
        expect(voiceByOwnSound(main, near(0.2, 0.7), 2)).toEqual({
            group: "b",
            share: 1,
            seconds: 2,
            nearness: 0.7,
        });
        expect(voiceByOwnSound(main, near(0.65, 0.7), 2)).toBeUndefined();
        expect(voiceByOwnSound(main, near(0.1, 0.45), 2)).toBeUndefined();
        expect(voiceByOwnSound(main, { own: 0.1 }, 2)).toBeUndefined();
        expect(voiceByOwnSound(undefined, near(0.2, 0.7), 2)).toBeUndefined();
    });

    /** A voice at an angle to the first axis, in degrees. */
    const at = (degrees: number) => [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180), 0];
    const named = (label: Partial<LineLabel> = {}, options: Partial<Parameters<typeof savedLines>[0]> = {}) =>
        savedLines({
            labels: [
                {
                    labeler: "voice",
                    index: 4,
                    seat: "call",
                    person: "Alice Example",
                    score: 0.9,
                    band: "sure",
                    voiceGroup: "a",
                    reviewOnly: true,
                    reason: "named",
                    ...label,
                },
            ],
            voices: new Map([[4, { vector: at(0), seat: "call", model: "m" }]]),
            hearings: [
                {
                    index: 4,
                    fromSec: 10,
                    toSec: 12,
                    side: "call",
                    verified: true,
                    kind: "single",
                    digest: "d",
                    samples: 0,
                    share: 0.4,
                    seconds: 80,
                    main: { ...main, nearness: 0.5 },
                },
            ],
            people: [
                { person: "Alice Example", prints: [{ vector: at(70) }] },
                { person: "Bob Example", prints: [{ vector: at(20) }, { vector: at(25) }, { vector: at(30) }] },
            ],
            model: "m",
            elsewhere: () => false,
            ...options,
        });

    test("takes the name of a saved person who is clearly nearer than its voice, as a guess for the one line", () => {
        const [line] = named();
        expect(line).toMatchObject({
            index: 4,
            person: "Bob Example",
            reviewOnly: true,
            next: { person: "Alice Example" },
        });
        expect(line?.ownSound).toBeCloseTo(
            (Math.cos(Math.PI / 9) + Math.cos((25 * Math.PI) / 180) + Math.cos(Math.PI / 6)) / 3,
            5
        );
        // The name is the line's alone: it carries no voice, so nothing else takes it.
        expect(line?.voiceGroup).toBeUndefined();
    });

    test("keeps its name when the saved voice is another model's, too far, too near to a second person, or the owner on the call", () => {
        const kept = [
            named({}, { model: "other" }),
            named({}, { people: [{ person: "Bob Example", prints: [{ vector: at(60) }] }] }),
            named(
                {},
                {
                    people: [
                        { person: "Bob Example", prints: [{ vector: at(20) }] },
                        { person: "Carol Example", prints: [{ vector: at(-22) }] },
                    ],
                }
            ),
            named({}, { elsewhere: (person, seat) => person === "Bob Example" && seat === "call" }),
            // A sample from a microphone does not judge the call.
            named({}, { people: [{ person: "Bob Example", prints: [{ vector: at(20), seat: "mic" }] }] }),
            // A name that the line has from more than its voice stays.
            named({ reviewOnly: false }),
        ];
        expect(kept.map(([line]) => line?.person)).toEqual(kept.map(() => "Alice Example"));
    });
});

describe("the confidence of a line that takes its voice's name", () => {
    const line = (share: number, seconds: number) => mainVoiceConfidence(0.97, { share, seconds });

    test("a long line of one voice is worth the voice's name, a short sound or a second voice less", () => {
        expect(line(1, 6)).toBeCloseTo(0.97, 3);
        expect(line(1, 2)).toBeCloseTo(0.925, 2);
        expect(line(1, 0.5)).toBeCloseTo(0.52, 2);
        expect(line(0.9, 6)).toBeCloseTo(0.837, 2);
        expect(line(0.6, 6)).toBeCloseTo(0.474, 2);
        expect(mainVoiceConfidence(0.97, { share: 1, seconds: 6, channel: "words" })).toBeCloseTo(
            0.97 * CHANNEL_CONFIDENCE.words,
            3
        );
    });

    test("a line that does not sound like its voice is never sure, and one that nobody measured is not lower", () => {
        const at = (nearness?: number) =>
            mainVoiceConfidence(0.97, { share: 1, seconds: 6, ...(nearness === undefined ? {} : { nearness }) });
        expect(at(0.39)).toBe(0.6);
        expect(at(0.41)).toBeCloseTo(0.97, 3);
        expect(at()).toBeCloseTo(0.97, 3);
        // The cap never raises a weak guess.
        expect(mainVoiceConfidence(0.5, { share: 1, seconds: 0.5, nearness: 0.1 })).toBeCloseTo(0.268, 2);
    });

    test("less evidence never gives more, and no line is worth more than its voice", () => {
        const steps = Array.from({ length: 20 }, (_, step) => (step + 1) / 20);
        for (const [at, step] of steps.entries()) {
            const before = steps[at - 1] ?? 0;
            expect(line(step, 3)).toBeGreaterThan(line(before, 3));
            expect(line(0.8, step * 8)).toBeGreaterThan(line(0.8, before * 8));
            expect(line(step, step * 8)).toBeLessThanOrEqual(0.97);
        }
    });
});

test("a saved person's name on a line keeps whom a person took off its voice", () => {
    const [line] = savedLines({
        labels: [
            {
                labeler: "voice",
                index: 4,
                seat: "call",
                person: "Carol Example",
                score: 0.6,
                band: "check",
                voiceGroup: "a",
                refused: ["Alice Example"],
                reviewOnly: true,
                reason: "named",
            },
        ],
        voices: new Map([[4, { vector: [1, 0, 0], seat: "call", model: "m" }]]),
        hearings: [
            {
                index: 4,
                fromSec: 10,
                toSec: 12,
                side: "call",
                verified: true,
                kind: "single",
                digest: "d",
                samples: 0,
                share: 0.4,
                seconds: 80,
                main: { group: "a", share: 0.9, seconds: 3, nearness: 0.5 },
            },
        ],
        people: [{ person: "Bob Example", prints: [{ vector: [1, 0, 0], seat: "call" }] }],
        model: "m",
        elsewhere: () => false,
    });

    expect(line).toMatchObject({ person: "Bob Example", refused: ["Alice Example"] });
});
