import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { type MeetingsConfig, meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { meetingNamer } from "@genesiscz/utils/meetings/meeting-names";
import type { PeopleMerge } from "@genesiscz/utils/meetings/people-book";
import { type MeetingItem, meetingItemSchema, meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { applyCorrections } from "@genesiscz/utils/transcribe/apply";
import { groupTurns, transcriptMarkdown, transcriptTextLines } from "@genesiscz/utils/transcribe/render";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { z } from "zod";
import { prepareFindings } from "./add-findings";
import { guardSpeakerAttribution } from "./engine/evidence/attribution";
import { transcriptMarkdown as exportedMarkdown } from "./export";
import { findingItems, findingSchema } from "./findings";
import { lineSpeakerFacts } from "./look";
import { speakerRows } from "./polish/rows";
import { answerQuestion } from "./question-answers";
import { reviewRows } from "./review-rows";
import { composedMeeting } from "./sources";
import { LineSpeakers } from "./speaker-evidence";
import { checkAnchors, correctionsOf, correctTranscript, ledgerEntryFor, outcomeText } from "./transcript-corrections";
import { retireByVoiceTurns, VOICE_TURNS_RETIREMENT } from "./voice-turn-retirement";

function line(speaker: string, startSec: number, text: string): TranscriptEntry {
    return { speaker, startSec, text };
}

const base = meetingRecordSchema.parse({
    id: "2026-11-02_15-00-planning",
    title: "Planning",
    start: "2026-11-02T15:00:00.000Z",
    createdAt: "2026-11-02T15:00:00.000Z",
    createdBy: "new",
    project: "demo",
});
const config = meetingsConfigSchema.parse({});
const item = (fields: Record<string, unknown>) =>
    meetingItemSchema.parse({
        status: "confirmed",
        suggestedAt: "2026-11-02T15:00:00.000Z",
        rules: [MeetingRule.Agent],
        ...fields,
    });
const transcript = [
    line("Speaker 5", 0, "Jak to dot"),
    line("Carol Example", 10, "áhnu do konce."),
    line("Carol Example", 20, "Pošlu to Adě, je to v zadání."),
    line("Speaker 2", 30, "Otevři offers section."),
];

describe("the corrections pipeline", () => {
    test("a source label in decomposed form matches the composed label the CLI stores, once the source composes it", () => {
        const label = "Zoë Example";
        const source: SourceMeeting = {
            sourceMeetingId: "w1",
            title: "Planning",
            start: "2026-11-02T15:00:00.000Z",
            participants: [label.normalize("NFD"), "Has control of production tools"].map((name) => ({
                name,
                from: ["wisprflow"],
            })),
            speakers: [{ speakerId: 1, name: label.normalize("NFD"), origin: "platform" }],
            transcript: [line(label.normalize("NFD"), 0, "Ahoj."), line(label.normalize("NFD"), 10, "Jak se máš?")],
            folders: [],
        };
        const record = meetingRecordSchema.parse({
            ...base,
            items: [item({ id: "i1", kind: "speaker-range", label, fromSec: 0, toSec: 10, speaker: "Carol Example" })],
        });
        const correct = (meeting: SourceMeeting) =>
            correctTranscript({ record, transcript: meeting.transcript, config, format: "md", dictionary: false });
        const composed = composedMeeting(source);

        expect(correct(source).outcomes).toContainEqual(expect.objectContaining({ item: "i1", status: "not-found" }));
        expect(correct(composed).entries.map((entry) => entry.speaker)).toEqual(["Carol Example", "Carol Example"]);
        expect(composed.speakers[0]?.name).toBe(label);
        // A control of the call window is nobody, whichever source lists it.
        expect(composed.participants.map((person) => person.name)).toEqual([label]);
    });

    test("a join shows a voice that is only a guess with its percentage, and an assignment or a sure range plainly", () => {
        const joined = (over: object, extra: object = {}, more: ReturnType<typeof item>[] = []) => {
            const record = meetingRecordSchema.parse({
                ...base,
                speakers: { ...base.speakers, labels: {}, ...extra },
                items: [
                    item({ id: "i1", kind: "join", atSec: 10, joined: "dotáhnu", speaker: "Carol Example" }),
                    item({
                        id: "i2",
                        kind: "speaker-range",
                        status: "suggested",
                        label: "Carol Example",
                        fromSec: 10,
                        toSec: 10,
                        speaker: "Alice Example",
                        confidence: 0.4,
                        rules: [MeetingRule.Agent],
                        ...over,
                    }),
                    ...more,
                ],
            });
            const { entries, guesses } = correctTranscript({
                record,
                transcript: transcript.slice(0, 2),
                config,
                format: "json",
                dictionary: false,
                withSuggested: true,
            });
            return { line: entries[0], rest: entries[1]?.speaker, guesses };
        };

        const guess = joined({});
        expect(guess.line).toMatchObject({
            text: "Jak to dotáhnu",
            speaker: "[Alice Example: 40 %]",
            suggestedSpeaker: "Alice Example",
            band: "guess",
            guess: true,
            confidence: 0.4,
        });
        expect(guess.line?.authority).toBeUndefined();
        expect(guess.rest).toBe("[Alice Example: 40 %]");
        expect(guess.guesses).toEqual([{ name: "Alice Example", lines: 2 }]);
        // A guess for the person whom the label of the word names leaves the plain name.
        expect(joined({ speaker: "Carol Example" }).line?.speaker).toBe("Carol Example");
        expect(joined({ confidence: 0.9 }).line?.speaker).toBe("Alice Example");
        // A sure finding for the same person makes the agent's guess plain, on the joined line as on its own.
        const voice = item({
            id: "i3",
            kind: "speaker-range",
            status: "suggested",
            label: "Carol Example",
            fromSec: 10,
            toSec: 10,
            speaker: "Alice Example",
            confidence: 0.9,
            rules: [MeetingRule.VoiceEmbedding],
        });
        expect(joined({}, {}, [voice])).toMatchObject({ line: { speaker: "Alice Example" }, rest: "Alice Example" });
        const assigned = joined(
            {},
            {
                assignments: [
                    {
                        id: "a1",
                        label: "Carol Example",
                        fromSec: 10,
                        toSec: 10,
                        person: "Bob Example",
                        at: "2026-11-03T10:00:00.000Z",
                    },
                ],
            }
        );
        expect(assigned.line).toMatchObject({ speaker: "Bob Example" });
        expect(assigned.line?.guess).not.toBe(true);
        expect(assigned.line?.confidence).toBeUndefined();
    });

    test.each([
        ["Speaker 5", 0, "Alice Example", "Carol Example"],
        ["Carol Example", 10, "Alice Example", "Alice Example"],
    ])("an explicit assignment of %s survives a join", (label, atSec, person, remainder) => {
        const record = meetingRecordSchema.parse({
            ...base,
            speakers: {
                ...base.speakers,
                assignments: [
                    { id: "a1", label, fromSec: atSec, toSec: atSec, person, at: "2026-11-03T10:00:00.000Z" },
                ],
            },
            items: [item({ id: "i1", kind: "join", atSec: 10, joined: "dotáhnu", speaker: "Join voice" })],
        });
        const result = correctTranscript({
            record,
            transcript: transcript.slice(0, 2),
            config,
            format: "md",
            dictionary: false,
        });
        expect(result.entries[0]).toMatchObject({ text: "Jak to dotáhnu", speaker: person });
        expect(result.entries[1]).toMatchObject({ text: "do konce.", speaker: remainder });
    });

    test("a chained join keeps every source address and the latest explicit assignment wins", () => {
        const named = (withLater: boolean) =>
            meetingRecordSchema.parse({
                ...base,
                speakers: {
                    ...base.speakers,
                    assignments: [
                        ...(withLater
                            ? [
                                  {
                                      id: "a2",
                                      label: "C",
                                      fromSec: 10,
                                      toSec: 10,
                                      person: "Later Example",
                                      at: "2026-11-04T10:00:00.000Z",
                                  },
                              ]
                            : []),
                        {
                            id: "a1",
                            label: "B",
                            fromSec: 5,
                            toSec: 5,
                            person: "Earlier Example",
                            at: "2026-11-03T10:00:00.000Z",
                        },
                    ],
                },
                items: [
                    item({ id: "i1", kind: "join", atSec: 5, joined: "One two", speaker: "B" }),
                    item({ id: "i2", kind: "join", atSec: 10, joined: "two three", speaker: "C" }),
                ],
            });
        const words = [line("A", 0, "One"), line("B", 5, "two"), line("C", 10, "three")];
        for (const withLater of [false, true]) {
            const result = correctTranscript({
                record: named(withLater),
                transcript: words,
                config,
                format: "md",
                dictionary: false,
            });
            expect(result.entries).toEqual([
                {
                    startSec: 0,
                    text: "One two three",
                    speaker: withLater ? "Later Example" : "Earlier Example",
                    authority: "provider",
                },
            ]);
        }
    });

    test("a speaker answered in decomposed form (from the window) is one speaker with the composed one", () => {
        const composed = "Zoë Example";
        const decomposed = composed.normalize("NFD");
        const record = meetingRecordSchema.parse({
            ...base,
            participants: [{ name: composed, from: ["wisprflow"] }],
            items: [
                item({
                    id: "i1",
                    kind: "speaker-range",
                    label: "Carol Example",
                    fromSec: 15,
                    toSec: 25,
                    speaker: decomposed,
                }),
            ],
        });
        const named = [line(composed, 0, "Ahoj."), ...transcript.slice(1)];
        const result = correctTranscript({ record, transcript: named, config, format: "md", dictionary: false });

        expect(decomposed).not.toBe(composed);
        expect(result.speakers.filter((speaker) => speaker.name === composed)).toEqual([{ name: composed, lines: 2 }]);
        expect(result.entries.every((entry) => entry.speaker === entry.speaker.normalize("NFC"))).toBe(true);
    });

    test("gives an outcome per item: applied to its lines, not found, or shadowed by another item", () => {
        const record = meetingRecordSchema.parse({
            ...base,
            items: [
                item({ id: "i1", kind: "join", atSec: 10, joined: "dotáhnu", speaker: "Carol Example" }),
                item({
                    id: "i2",
                    kind: "speaker-range",
                    label: "Carol Example",
                    fromSec: 15,
                    toSec: 25,
                    speaker: "Alice Example",
                }),
                item({ id: "i3", kind: "term", heard: "Ada", proposed: "ADA", atSec: 20 }),
                item({ id: "i4", kind: "term", heard: "offers section", proposed: "OffersSection", atSec: 30 }),
                item({ id: "i5", kind: "term", heard: "offers", proposed: "Offers", atSec: 30 }),
                item({ id: "i6", kind: "term", heard: "Adě", meaning: "`ADA`", atSec: 20 }),
            ],
        });
        const result = correctTranscript({ record, transcript, config, format: "md", dictionary: false });
        const byItem = new Map(result.outcomes.map((outcome) => [outcome.item, outcome]));

        expect(byItem.get("i1")).toMatchObject({ status: "applied" });
        expect(byItem.get("i2")).toEqual({ item: "i2", status: "applied", lines: [{ index: 2, startSec: 20 }] });
        // "Ada" is a whole word nowhere: "zadání" holds the letters, and "Adě" is another word.
        expect(outcomeText(byItem.get("i3")!)).toBe('i3 did not apply: no "Ada"');
        expect(byItem.get("i5")).toMatchObject({ status: "shadowed", by: "i4" });
        expect(outcomeText(byItem.get("i5")!)).toBe('i5 did not apply: i4 changed "offers" first');
        // A meaning written with its own backticks is wrapped once.
        expect(result.entries[2]!.text).toBe("Pošlu to Adě <sup>(`ADA`)</sup>, je to v zadání.");
    });

    test("lists the people after the corrections with their line counts, apart from labels nobody named", () => {
        const record = meetingRecordSchema.parse({
            ...base,
            participants: [{ name: "Carol Example" }],
            items: [
                item({
                    id: "i1",
                    kind: "speaker-range",
                    label: "Carol Example",
                    fromSec: 15,
                    toSec: 25,
                    speaker: "Alice Example",
                }),
            ],
        });
        const result = correctTranscript({ record, transcript, config, format: "md", dictionary: false });

        expect(result.speakers).toEqual([
            { name: "Alice Example", lines: 1 },
            { name: "Carol Example", lines: 1 },
        ]);
        expect(result.unattributed).toEqual([
            { name: "Speaker 2", lines: 1 },
            { name: "Speaker 5", lines: 1 },
        ]);
    });

    test("counts a guess mark for the person guessed, apart from the named people", () => {
        const record = meetingRecordSchema.parse({
            ...base,
            participants: [{ name: "Carol Example" }],
            items: [
                item({
                    id: "i1",
                    kind: "speaker-range",
                    status: "suggested",
                    label: "Speaker 5",
                    fromSec: 0,
                    toSec: 0,
                    speaker: "Bob Example",
                    confidence: 0.5,
                }),
                item({
                    id: "i2",
                    kind: "speaker-range",
                    status: "suggested",
                    label: "Speaker 2",
                    fromSec: 30,
                    toSec: 30,
                    speaker: "Bob Example",
                    confidence: 0.6,
                }),
                item({
                    id: "i3",
                    kind: "question",
                    status: "suggested",
                    about: "speaker",
                    fromSec: 0,
                    toSec: 30,
                    question: "Who?",
                    choices: ["Alice Example", "Bob Example"],
                    decides: ["i1", "i2"],
                }),
            ],
        });
        const result = correctTranscript({
            record,
            transcript,
            config,
            format: "md",
            withSuggested: true,
            dictionary: false,
        });

        expect(result.entries.map((entry) => entry.speaker)).toEqual([
            "[Bob Example: 50 %]",
            "Carol Example",
            "Carol Example",
            "[Bob Example: 60 %]",
        ]);
        expect(result.speakers).toEqual([{ name: "Carol Example", lines: 2 }]);
        expect(result.guesses).toEqual([{ name: "Bob Example", lines: 2 }]);
        expect(result.unattributed).toEqual([]);
    });

    test("an open speaker mark matches the line's source label, not the speaker a range already gave it", () => {
        const applied = applyCorrections([line("Speaker 2", 10, "Jedna."), line("Alice Example", 12, "Dvě.")], {
            ranges: [{ label: "Speaker 2", fromSec: 0, toSec: 20, speaker: "Alice Example" }],
            unclear: {
                label: "nejasné",
                passages: [{ fromSec: 0, toSec: 20, speaker: "Alice Example", readings: ["Bob"] }],
            },
        });

        expect(applied.entries.map((entry) => entry.speaker)).toEqual([
            "Alice Example",
            '[nejasné: "Alice Example"; 1) Bob]',
        ]);
    });
});

describe("the corrections ledger", () => {
    test("a confirmed term and a confirmed join each write their entry; a join answered through a question too", () => {
        const term = item({ id: "i1", kind: "term", heard: "redakt", proposed: "Redux", atSec: 5 });
        const join = item({
            id: "i2",
            kind: "join",
            atSec: 10,
            joined: "dotáhnu",
            speaker: "Carol Example",
            evidence: { left: "dot", right: "áhnu" },
        });
        const now = "2026-11-02T16:00:00.000Z";

        expect(ledgerEntryFor(base, term, now)).toEqual({
            at: now,
            meeting: base.id,
            project: "demo",
            kind: "term",
            scope: "everywhere",
            heard: "redakt",
            fixed: "Redux",
            item: "i1",
        });
        const lineOnly = item({ id: "i3", kind: "term", heard: "redakt", proposed: "Redux", atSec: 5, scope: "line" });
        expect(ledgerEntryFor(base, lineOnly, now)?.scope).toBe("line");
        expect(ledgerEntryFor(base, join, now)).toEqual({
            at: now,
            meeting: base.id,
            project: "demo",
            kind: "join",
            heard: "dot áhnu",
            fixed: "dotáhnu",
            item: "i2",
        });
        expect(ledgerEntryFor(base, { ...join, status: "suggested" }, now)).toBeUndefined();
    });
});

describe("anchors at items add", () => {
    test("an item at a second two lines start in is warned about; one line gets its address", () => {
        const twice = [line("A", 5, "To je Ada."), line("B", 5, "Ada ne."), line("A", 9, "Konec.")];
        const { warnings, addresses } = checkAnchors(
            [
                item({ id: "i1", kind: "term", heard: "Ada", proposed: "ADA", atSec: 5, scope: "line" }),
                item({ id: "i2", kind: "term", heard: "Konec", proposed: "Konec!", atSec: 9, scope: "line" }),
                item({ id: "i3", kind: "join", atSec: 40, joined: "dotáhnu" }),
            ],
            twice
        );

        expect(warnings).toEqual([
            'i1: 2 lines start at 00:05 (line 0 "To je Ada.", line 1 "Ada ne."); it will not apply until its finding names one with "line": <n>',
            "i3: no line starts at 00:40",
        ]);
        expect([...addresses]).toEqual([["i2", 2]]);
    });

    test("findings added through the shared preparation get the same anchors, and a refused finding throws", () => {
        const twice = [line("A", 5, "To je Ada."), line("B", 5, "Ada ne."), line("A", 9, "Konec.")];
        const findings = z.array(findingSchema).parse([
            {
                kind: "term",
                at: 9,
                heard: "Konec",
                proposed: "Konec!",
                scope: "line",
                confidence: 0.9,
                reason: "heard",
            },
            { kind: "term", at: 5, heard: "Ada", proposed: "ADA", scope: "line", confidence: 0.9, reason: "heard" },
        ]);
        expect(() => prepareFindings({ findings, items: [], transcript: twice })).toThrow("choose a line");
        const { added, warnings } = prepareFindings({ findings, items: [], transcript: twice, force: true });

        expect(added.map((one) => one.evidence?.transcriptLine)).toEqual([2, undefined]);
        expect(warnings).toHaveLength(1);
        expect(prepareFindings({ findings, items: [] }).warnings).toEqual([]);
        const twiceNamed = z.array(findingSchema).parse([
            { kind: "term", ref: "a", at: 9, heard: "Konec", confidence: 0.9, reason: "heard" },
            { kind: "term", ref: "a", at: 5, heard: "Ada", confidence: 0.9, reason: "heard" },
        ]);
        expect(() => prepareFindings({ findings: twiceNamed, items: [] })).toThrow(
            'ref "a" names more than one finding'
        );
    });
});

describe("a label that tracks no one person", () => {
    const mixed = [
        line("Speaker 5", 0, "Začneme."),
        line("Speaker 5", 10, "Já jsem to upravil."),
        line("Speaker 5", 20, "Dobře, další bod."),
        line("Speaker 5", 90, "Ještě jedna věc."),
    ];
    const label = item({
        id: "i1",
        kind: "label",
        label: "Speaker 5",
        fromSec: 0,
        toSec: 30,
        meaningless: true,
        status: "suggested",
        evidence: { reason: "two voices in the room under one label" },
    });

    test("marks its lines in the stretch unclear, keeps a line a range gives a voice, and leaves the rest of the label", () => {
        const record = meetingRecordSchema.parse({
            ...base,
            items: [
                label,
                item({
                    id: "i2",
                    kind: "speaker-range",
                    label: "Speaker 5",
                    fromSec: 10,
                    toSec: 10,
                    speaker: "Petr Novák",
                }),
            ],
        });
        const result = correctTranscript({ record, transcript: mixed, config, format: "txt", withSuggested: true });

        expect(result.entries.map((entry) => entry.speaker)).toEqual([
            '[nejasné: "Speaker 5"]',
            "Petr Novák",
            '[nejasné: "Speaker 5"]',
            "Speaker 5",
        ]);
        expect(result.entries.map((entry) => entry.band)).toEqual(["open", "confirmed", "open", undefined]);
        expect(result.outcomes.find((outcome) => outcome.item === "i1")).toEqual({
            item: "i1",
            status: "applied",
            lines: [
                { index: 0, startSec: 0 },
                { index: 2, startSec: 20 },
            ],
        });
    });

    test("is shadowed when ranges give every line a voice, and not found on a label with no line there", () => {
        const record = meetingRecordSchema.parse({
            ...base,
            items: [
                { ...label, toSec: 10 },
                item({
                    id: "i2",
                    kind: "speaker-range",
                    label: "Speaker 5",
                    fromSec: 0,
                    toSec: 10,
                    speaker: "Petr Novák",
                }),
                { ...label, id: "i3", label: "Speaker 9" },
            ],
        });
        const outcomes = correctTranscript({
            record,
            transcript: mixed,
            config,
            format: "txt",
            withSuggested: true,
        }).outcomes;

        expect(outcomes.find((outcome) => outcome.item === "i1")?.status).toBe("shadowed");
        expect(outcomeText(outcomes.find((outcome) => outcome.item === "i3")!)).toBe(
            'i3 did not apply: no line of "Speaker 9" from 00:00 to 00:30'
        );
    });

    test("an applied term does not give a label a voice", () => {
        const record = meetingRecordSchema.parse({
            ...base,
            items: [
                { ...label, toSec: 0 },
                item({ id: "i2", kind: "term", heard: "Začneme", proposed: "Pokračujeme", atSec: 0, scope: "line" }),
            ],
        });
        const result = correctTranscript({ record, transcript: mixed, config, format: "txt", withSuggested: true });
        expect(result.entries[0]?.text).toContain("Pokračujeme");
        expect(result.entries[0]?.speaker).toContain("nejasné");
        expect(result.outcomes.find((outcome) => outcome.item === "i1")).toMatchObject({ status: "applied" });
    });

    test("a rejected label item changes nothing", () => {
        const record = meetingRecordSchema.parse({ ...base, items: [{ ...label, status: "rejected" }] });
        const result = correctTranscript({ record, transcript: mixed, config, format: "txt", withSuggested: true });

        expect(result.entries.map((entry) => entry.speaker)).toEqual(mixed.map((entry) => entry.speaker));
    });

    test("a line a range, a suggestion or an assignment names counts for that person even when the name is its label", () => {
        // A platform that labels lines with real names, where both labels hold several voices: only a correction names
        // a line, and the name it gives is often the label's own.
        const labelled = [
            line("Alice Example", 0, "Začneme, Viky je hotová."),
            line("Alice Example", 10, "Já jsem to upravil."),
            line("Bob Example", 20, "Dobře, další bod."),
            line("Bob Example", 30, "Ještě jedna věc."),
            line("Bob Example", 90, "Konec."),
        ];
        const record = meetingRecordSchema.parse({
            ...base,
            dictionary: { entries: [{ type: "fix", value: "Viky", substitution: "wiki" }] },
            speakers: {
                labels: {},
                assignments: [
                    {
                        id: "a1",
                        label: "Bob Example",
                        fromSec: 30,
                        toSec: 30,
                        person: "Bob Example",
                        at: "2026-11-02T15:10:00.000Z",
                    },
                ],
            },
            items: [
                { ...label, label: "Alice Example", toSec: 60 },
                { ...label, id: "i2", label: "Bob Example", toSec: 60 },
                item({
                    id: "i3",
                    kind: "speaker-range",
                    label: "Alice Example",
                    fromSec: 0,
                    toSec: 0,
                    speaker: "Alice Example",
                }),
                item({
                    id: "i4",
                    kind: "speaker-range",
                    label: "Bob Example",
                    fromSec: 20,
                    toSec: 20,
                    speaker: "Alice Example",
                    status: "suggested",
                    confidence: 0.9,
                }),
            ],
        });
        const result = correctTranscript({
            record,
            transcript: labelled,
            config,
            format: "md",
            withSuggested: true,
            applyAbove: 0.7,
        });

        expect(result.entries.map((entry) => entry.speaker)).toEqual([
            "Alice Example",
            '[nejasné: "Alice Example"]',
            "Alice Example",
            "Bob Example",
            "Bob Example",
        ]);
        expect(result.entries[0]?.text).toBe("Začneme, wiki je hotová.");
        expect(result.speakers).toEqual([
            { name: "Alice Example", lines: 2 },
            { name: "Bob Example", lines: 1 },
        ]);
        // The last line is past the label's stretch and no correction named it: it keeps the source's label.
        expect(result.unattributed).toEqual([{ name: "Bob Example", lines: 1 }]);
    });
});

test("a range a person or an agent stated names its line over a newer rule's range; a confirmed one over both", () => {
    const stated = item({
        id: "i1",
        kind: "speaker-range",
        status: "suggested",
        label: "Speaker 2",
        fromSec: 30,
        toSec: 30,
        speaker: "Alice Example",
    });
    // A voice pass that agreed with an agent elsewhere keeps the agent's rule after its own: still the pass's name.
    const automatic = item({
        id: "i2",
        kind: "speaker-range",
        status: "suggested",
        label: "Speaker 2",
        fromSec: 30,
        toSec: 30,
        speaker: "Bob Example",
        confidence: 0.9,
        rules: [MeetingRule.VoiceEmbedding, MeetingRule.Agent],
        evidence: { labeler: "voice", reason: "named", transcriptLine: 3 },
        suggestedAt: "2026-11-02T16:00:00.000Z",
    });
    const shown = (items: ReturnType<typeof item>[]) => {
        const record = { ...base, items };
        const corrected = correctTranscript({ record, transcript, config, format: "json", withSuggested: true });
        const facts = lineSpeakerFacts(record, { fromSec: 0, toSec: 40 })({
            index: 3,
            label: "Speaker 2",
            startSec: 30,
        });
        return {
            speaker: corrected.entries[3]?.speaker,
            suggested: corrected.entries[3]?.suggestedSpeaker,
            look: facts.suggested?.speaker,
        };
    };

    expect(shown([stated, automatic])).toEqual({
        speaker: "Alice Example",
        suggested: "Alice Example",
        look: "Alice Example",
    });
    const confirmed = item({
        id: "i0",
        kind: "speaker-range",
        label: "Speaker 2",
        fromSec: 30,
        toSec: 30,
        speaker: "Carol Example",
    });
    expect(shown([confirmed, stated, automatic])).toMatchObject({
        speaker: "Carol Example",
        suggested: "Carol Example",
    });
});

test("the user's answer names its line over a later agent's range; between agents the higher confidence wins, the later on a tie", () => {
    const range = (id: string, speaker: string, confidence: number, rules = [MeetingRule.Agent]) =>
        item({
            id,
            kind: "speaker-range",
            status: "suggested",
            label: "Speaker 2",
            fromSec: 30,
            toSec: 30,
            speaker,
            confidence,
            rules,
        });
    const shown = (items: ReturnType<typeof item>[]) => {
        const record = { ...base, items };
        const corrected = correctTranscript({ record, transcript, config, format: "json", withSuggested: true });
        const facts = lineSpeakerFacts(record, { fromSec: 0, toSec: 40 })({
            index: 3,
            label: "Speaker 2",
            startSec: 30,
        });
        const line = corrected.entries[3];
        return {
            speaker: line?.speaker,
            guess: line?.guess,
            confidence: line?.confidence,
            look: facts.suggested?.speaker,
        };
    };
    const answered = range("i1", "Alice Example", 0.9, [MeetingRule.Agent, MeetingRule.User]);

    expect(shown([answered, range("i2", "Bob Example", 0.45)])).toEqual({
        speaker: "Alice Example",
        guess: false,
        confidence: 0.9,
        look: "Alice Example",
    });
    // A voice suggestion the user answered names its line by the answer: the line carries no voice note.
    const voiced = (rules: MeetingRule[]) => {
        const record = {
            ...base,
            items: [{ ...range("i1", "Alice Example", 0.9, rules), evidence: { score: 0.64 } }],
        };
        const line = correctTranscript({ record, transcript, config, format: "json", withSuggested: true }).entries[3];
        return { speaker: line?.speaker, nameSource: line?.nameSource, nameScore: line?.nameScore };
    };
    expect(voiced([MeetingRule.VoiceEmbedding, MeetingRule.User])).toEqual({
        speaker: "Alice Example",
        nameSource: undefined,
        nameScore: undefined,
    });
    expect(voiced([MeetingRule.VoiceEmbedding])).toEqual({
        speaker: "Alice Example",
        nameSource: "voice",
        nameScore: 0.64,
    });
    // Under the apply threshold an agent's range wins its line and still shows as a guess.
    expect(shown([range("i1", "Alice Example", 0.6), range("i2", "Bob Example", 0.45)])).toMatchObject({
        speaker: "[Alice Example: 60 %]",
        guess: true,
        look: "Alice Example",
    });
    expect(shown([range("i1", "Alice Example", 0.45), range("i2", "Bob Example", 0.45)])).toMatchObject({
        speaker: "[Bob Example: 45 %]",
        guess: true,
        look: "Bob Example",
    });
});

test("a line names the voice as its source only where the voice supplied the name, with the score the voice measured", () => {
    const range = (id: string, over: object) =>
        item({
            id,
            kind: "speaker-range",
            status: "suggested",
            label: "Speaker 2",
            fromSec: 30,
            toSec: 30,
            speaker: "Alice Example",
            confidence: 0.9,
            rules: [MeetingRule.VoiceEmbedding],
            evidence: { score: 0.76 },
            ...over,
        });
    const shown = (items: ReturnType<typeof item>[], labels: Record<string, string> = {}) => {
        const record = { ...base, items, speakers: { ...base.speakers, labels } };
        const line = correctTranscript({ record, transcript, config, format: "json", withSuggested: true }).entries[3];
        return { speaker: line?.speaker, nameSource: line?.nameSource, nameScore: line?.nameScore };
    };
    const byVoice = { speaker: "Alice Example", nameSource: "voice", nameScore: 0.76 } as const;
    const byOther = { speaker: "Alice Example", nameSource: undefined, nameScore: undefined };
    const stated = { rules: [MeetingRule.Agent], evidence: {} };

    expect(shown([range("i1", {})])).toEqual(byVoice);
    // The label already names the person: the voice agrees with it, above and under the apply threshold.
    expect(shown([range("i1", {})], { "Speaker 2": "Alice Example" })).toEqual(byOther);
    expect(shown([range("i1", { confidence: 0.5 })], { "Speaker 2": "Alice Example" })).toEqual(byOther);
    expect(shown([range("i1", {})], { "Speaker 2": "Bob Example" })).toEqual(byVoice);
    // The seat's confidence is no voice score.
    expect(shown([range("i1", { rules: [MeetingRule.Attendance, MeetingRule.VoiceEmbedding], evidence: {} })])).toEqual(
        {
            ...byVoice,
            nameScore: undefined,
        }
    );
    // An agent's guess that the voice makes plain names the voice; an agent's own sure name does not.
    expect(shown([range("i1", {}), range("i2", { ...stated, confidence: 0.5 })])).toEqual(byVoice);
    expect(shown([range("i1", {}), range("i2", { ...stated, confidence: 0.95 })])).toEqual(byOther);
});

test("an agent's range under the threshold wins its line as a guess; the user's answer names it plainly at any confidence", () => {
    const stated = item({
        id: "i1",
        kind: "speaker-range",
        status: "suggested",
        label: "Speaker 2",
        fromSec: 30,
        toSec: 30,
        speaker: "Alice Example",
        confidence: 0.4,
    });
    const automatic = item({
        ...stated,
        id: "i2",
        rules: [MeetingRule.VoiceEmbedding],
        evidence: { labeler: "voice", reason: "named" },
    });
    const shown = (one: ReturnType<typeof item>) =>
        correctTranscript({
            record: { ...base, items: [one] },
            transcript,
            config,
            format: "json",
            withSuggested: true,
        }).entries[3];

    expect(shown(stated)).toMatchObject({
        speaker: "[Alice Example: 40 %]",
        band: "guess",
        guess: true,
        confidence: 0.4,
    });
    expect(shown(automatic)).toMatchObject({ speaker: "[Alice Example: 40 %]", band: "guess", guess: true });
    expect(shown({ ...stated, rules: [MeetingRule.Agent, MeetingRule.User] })).toMatchObject({
        speaker: "Alice Example",
        band: "applied",
        guess: false,
        confidence: 0.4,
    });
    expect(shown({ ...stated, confidence: 0.8 })).toMatchObject({ speaker: "Alice Example", guess: false });

    // The agent's guess outranks a rule's sure range for another person, and shows as a guess; one for the same person
    // is backed by that range and shows the plain name.
    const several = (...items: ReturnType<typeof item>[]) =>
        correctTranscript({
            record: { ...base, items },
            transcript,
            config,
            format: "json",
            withSuggested: true,
        });
    const sure = (speaker: string) =>
        item({
            ...automatic,
            id: "i3",
            speaker,
            confidence: 0.9,
            evidence: { labeler: "seat", reason: "seat-of-one" },
        });
    const overBob = several(sure("Bob Example"), stated);
    expect(overBob.entries[3]).toMatchObject({ speaker: "[Alice Example: 40 %]", guess: true });
    expect(overBob.guesses).toEqual([{ name: "Alice Example", lines: 1 }]);
    // The number of a plain name is that of the finding that makes it plain, never the weaker one.
    expect(several(sure("Alice Example"), stated).entries[3]).toMatchObject({
        speaker: "Alice Example",
        guess: false,
        confidence: 0.9,
    });
});

test("a guess under the threshold for the person a line's label names keeps the plain name; one for another person is a guess", () => {
    const range = (
        speaker: string,
        {
            rules = [MeetingRule.VoiceEmbedding],
            label = "Carol Example",
            atSec = 20,
        }: Partial<{
            rules: MeetingRule[];
            label: string;
            atSec: number;
        }> = {}
    ) =>
        item({
            id: "i1",
            kind: "speaker-range",
            status: "suggested",
            label,
            fromSec: atSec,
            toSec: atSec,
            speaker,
            confidence: 0.6,
            rules,
            evidence: { labeler: "voice", reason: "named" },
        });
    const shown = (items: ReturnType<typeof item>[], labels: Record<string, string> = {}) =>
        correctTranscript({
            record: { ...base, items, speakers: { ...base.speakers, labels } },
            transcript,
            config,
            format: "json",
            withSuggested: true,
            dictionary: false,
        }).entries;

    // A rule's range and an agent's stated range alike: the label already names Carol, so her guess adds no doubt.
    for (const rules of [[MeetingRule.VoiceEmbedding], [MeetingRule.Agent]]) {
        expect(shown([range("Carol Example", { rules })])[2]).toMatchObject({ speaker: "Carol Example", guess: false });
        expect(shown([range("Alice Example", { rules })])[2]).toMatchObject({
            speaker: "[Alice Example: 60 %]",
            guess: true,
        });
    }

    expect(shown([range("Carol Example")])[2]?.band).toBeUndefined();
    expect(shown([range("Carol Example", { rules: [MeetingRule.Agent] })])[2]).not.toHaveProperty("confidence");

    // A rename names the label's lines as the label does.
    const renamed = shown([range("Alice Example", { label: "Speaker 2", atSec: 30 })], {
        "Speaker 2": "Alice Example",
    });
    expect(renamed[3]).toMatchObject({ speaker: "Alice Example", guess: false });

    // A label that tracks no one person names nobody, and an open question doubts the label: both keep the guess.
    const untracked = item({
        id: "i2",
        kind: "label",
        label: "Carol Example",
        fromSec: 0,
        toSec: 30,
        meaningless: true,
        status: "suggested",
        evidence: { reason: "two voices under one label" },
    });
    expect(shown([range("Carol Example"), untracked])[2]).toMatchObject({
        speaker: "[Carol Example: 60 %]",
        guess: true,
    });
    const asked = item({
        id: "i3",
        kind: "question",
        status: "suggested",
        about: "speaker",
        fromSec: 20,
        toSec: 20,
        question: "Who?",
        choices: ["Carol Example", "Alice Example"],
        decides: ["i1"],
    });
    expect(shown([range("Carol Example"), asked])[2]).toMatchObject({ speaker: "[Carol Example: 60 %]", guess: true });
});

test("later ranges shadow earlier outcomes", () => {
    const result = applyCorrections([line("Voice", 5, "Hello")], {
        ranges: [
            { item: "i1", label: "Voice", fromSec: 5, toSec: 5, speaker: "Alice" },
            { item: "i2", label: "Voice", fromSec: 5, toSec: 5, speaker: "Bob" },
        ],
    });
    expect(result.outcomes).toContainEqual(expect.objectContaining({ item: "i1", status: "shadowed", by: "i2" }));
    expect(result.outcomes).toContainEqual(expect.objectContaining({ item: "i2", status: "applied" }));
});

test("an addressed term does not move to another line at the same time", () => {
    const result = applyCorrections([line("Voice", 5, "Hello"), line("Voice", 5, "Ada")], {
        terms: [{ item: "i1", atSec: 5, line: 0, heard: "Ada", replacement: "Bob" }],
    });
    expect(result.entries[1]?.text).toBe("Ada");
    expect(result.outcomes).toContainEqual(expect.objectContaining({ item: "i1", status: "not-found" }));
});

test("an unsure fix that changes only an accent or a case leaves the word readable, another word gets its mark", () => {
    const low = (id: string, heard: string, proposed: string) =>
        item({ id, kind: "term", heard, proposed, confidence: 0.65, status: "suggested", atSec: 5 });
    const record = meetingRecordSchema.parse({
        id: "accents",
        title: "Practice",
        start: "2026-11-02T09:00:00.000Z",
        createdAt: "2026-11-02T09:00:00.000Z",
        createdBy: "new",
        items: [low("i1", "Zoe", "Zoé"), low("i2", "opus", "Opus"), low("i3", "redakt", "Redux")],
    });
    const { entries } = correctTranscript({
        record,
        transcript: [line("Dana Example", 5, "Zoe zkusila opus a redakt.")],
        config,
        format: "json",
        withSuggested: true,
    });
    expect(entries[0]?.text).toBe('Zoe zkusila opus a [nejasné: "redakt"; 1) Redux 65 %].');
});

test("a join after blank lines still reports a missing predecessor", () => {
    const result = applyCorrections([line("Voice", 0, ""), line("Voice", 5, "suffix")], {
        joins: [{ item: "i1", atSec: 5 }],
    });
    expect(result.outcomes).toContainEqual(expect.objectContaining({ item: "i1", status: "not-found" }));
});

describe("question-owned transcript uncertainty", () => {
    test.each([0.4, 0.5, 0.6, 0.69, 0.7, 0.95, 1])(
        "keeps a %s guess until a real answer, across readers",
        async (confidence) => {
            const record = meetingRecordSchema.parse({
                ...base,
                items: [
                    item({
                        id: "i1",
                        kind: "speaker-range",
                        status: "suggested",
                        label: "Voice",
                        fromSec: 5,
                        toSec: 5,
                        speaker: "B Example",
                        confidence,
                    }),
                    item({
                        id: "i2",
                        kind: "question",
                        status: "suggested",
                        about: "speaker",
                        fromSec: 0,
                        toSec: 10,
                        question: "Who?",
                        choices: ["A Example", "B Example", "both"],
                        decides: ["i1"],
                    }),
                ],
            });
            const source = [line("Voice", 5, "Raw words."), line("Other", 20, "Unchanged.")];
            const render = (withSuggested: boolean) =>
                correctTranscript({
                    record,
                    transcript: source,
                    config,
                    format: "txt",
                    withSuggested,
                    dictionary: false,
                });
            const guess = confidence < 0.7 ? `[B Example: ${Math.round(confidence * 100)} %]` : "[B Example]";
            expect(render(true).entries[0]).toMatchObject({ speaker: guess, guess: true, band: "guess", confidence });
            expect(render(false).entries[0]).toMatchObject({
                speaker: '[nejasné: "Voice"; 1) A Example 2) B Example 3) both]',
                band: "open",
                guess: false,
                unclear: { label: "Voice", readings: ["A Example", "B Example", "both"] },
            });
            expect(render(true).entries[0]?.unclear).toBeUndefined();
            const entries = render(true).entries;
            expect(transcriptTextLines(groupTurns(entries), false).join("\n")).toContain(guess);
            expect(transcriptMarkdown(groupTurns(entries), false)).toContain(guess);
            expect(SafeJSON.parse(SafeJSON.stringify(entries))).toEqual(entries);
            expect(source[0]).toEqual(line("Voice", 5, "Raw words."));
            expect(entries[1]).toEqual({ ...source[1]!, authority: "provider" });
            answerQuestion(record, "i2", { answer: "A Example", now: "2026-11-03T10:00:00.000Z" });
            const dir = await mkdtemp(join(tmpdir(), "uncertainty-answer-"));
            const stored = `${dir}/record.json`;
            await writeFile(stored, SafeJSON.stringify(record));
            const reopened = meetingRecordSchema.parse(SafeJSON.parse(await readFile(stored, "utf8")));
            expect(reopened.items[0]?.status).toBe("confirmed");
            expect(
                correctTranscript({ record: reopened, transcript: source, config, format: "json", withSuggested: true })
                    .entries[0]?.speaker
            ).toBe("A Example");
        }
    );

    test.each([0.5, 0.6])("unasked speaker suggestions of a rule use the configured threshold of %s", (applyAbove) => {
        const source = [line("Voice", 5, "Raw words.")];
        // A rule's range: under the threshold it is a guess, as an agent's range is.
        const range = item({
            id: "i1",
            kind: "speaker-range",
            status: "suggested",
            label: "Voice",
            fromSec: 5,
            toSec: 5,
            speaker: "B Example",
            rules: [MeetingRule.VoiceEmbedding],
        });
        const thresholdConfig = meetingsConfigSchema.parse({ global: { suggest: { applyAbove } } });
        const render = (status: "suggested" | "confirmed", confidence: number, withSuggested: boolean) =>
            correctTranscript({
                record: meetingRecordSchema.parse({ ...base, items: [{ ...range, status, confidence }] }),
                transcript: source,
                config: thresholdConfig,
                format: "txt",
                withSuggested,
                dictionary: false,
            }).entries[0];
        expect(render("suggested", applyAbove, false)?.speaker).toBe("Voice");
        expect(render("suggested", applyAbove, false)?.band).toBeUndefined();
        expect(render("suggested", applyAbove, true)).toMatchObject({ speaker: "B Example", band: "applied" });
        expect(render("suggested", 0.65, true)).toMatchObject({ speaker: "B Example", band: "applied" });
        const belowPercent = applyAbove * 100 - 1;
        expect(render("suggested", belowPercent / 100, true)).toMatchObject({
            speaker: `[B Example: ${belowPercent} %]`,
            band: "guess",
        });
        expect(render("confirmed", 0.4, false)).toMatchObject({ speaker: "B Example", band: "confirmed" });
    });

    test("a range with candidates but no proposed name keeps the speaker open above the threshold", () => {
        const record = meetingRecordSchema.parse({
            ...base,
            items: [
                item({
                    id: "i1",
                    kind: "speaker-range",
                    status: "suggested",
                    label: "Voice",
                    fromSec: 5,
                    toSec: 5,
                    candidates: ["A Example", "B Example"],
                    confidence: 0.95,
                }),
            ],
        });
        const { entries } = correctTranscript({
            record,
            transcript: [line("Voice", 5, "Raw words.")],
            config: meetingsConfigSchema.parse({ languages: { cs: { render: { unclearLabel: "unresolved" } } } }),
            format: "json",
            withSuggested: true,
        });
        expect(entries[0]).toMatchObject({
            speaker: '[unresolved: "Voice"; 1) A Example 2) B Example]',
            confidence: 0.95,
            band: "open",
            guess: false,
        });
    });

    test.each(["txt", "md", "json"] as const)("keeps a supplied final term mark once in %s", (format) => {
        const proposed = '[nejasné: "x"; 1) a 2) b]';
        const record = meetingRecordSchema.parse({
            ...base,
            items: [
                item({
                    id: "i1",
                    kind: "term",
                    status: "suggested",
                    heard: "x",
                    proposed,
                    confidence: 0.45,
                    scope: "line",
                    atSec: 5,
                }),
            ],
        });
        const source = [line("Voice", 5, "Use x here."), line("Voice", 10, "Keep x here.")];
        const result = correctTranscript({
            record,
            transcript: source,
            config,
            format,
            withSuggested: true,
            dictionary: false,
        });
        expect(result.entries.map((entry) => entry.text)).toEqual([`Use ${proposed} here.`, "Keep x here."]);
        expect(source[0]?.text).toBe("Use x here.");
    });
});

test("one persisted stem item keeps Czech endings across corrected lines", async () => {
    const transcript = [
        line("Alice", 5, "i na browsera"),
        line("Alice", 8, "i na browseru"),
        line("Alice", 10, "i na browserovéx"),
    ];
    const prepared = prepareFindings({
        items: [],
        transcript,
        findings: [
            findingSchema.parse({
                kind: "term",
                at: 5,
                heard: "i na browser",
                heardStem: "i na browser",
                proposedStem: "in-app browser",
                confidence: 0.9,
                reason: "confirmed stem",
            }),
        ],
    });
    const folder = await mkdtemp(join(tmpdir(), "stem-roundtrip-"));
    const file = join(folder, "meeting.json");
    await writeFile(
        file,
        SafeJSON.stringify({ ...base, items: prepared.added.map((item) => ({ ...item, status: "confirmed" })) })
    );
    const reopened = meetingRecordSchema.parse(SafeJSON.parse(await readFile(file, "utf8")));
    expect(reopened.items[0]).toMatchObject({ heardStem: "i na browser", proposedStem: "in-app browser" });
    const corrected = correctTranscript({ record: reopened, transcript, config, format: "md", dictionary: false });
    expect(corrected.entries.map((entry) => entry.text)).toEqual([
        "in-app browsera",
        "in-app browseru",
        "i na browserovéx",
    ]);
});

test("a persisted confirmed removal hides only the matched speech line", async () => {
    const transcript = [line("Alice", 5, "Fixture task done."), line("Alice", 100, "Fixture task done.")];
    const folder = await mkdtemp(join(tmpdir(), "speech-roundtrip-"));
    const file = join(folder, "meeting.json");
    const saved = {
        ...base,
        items: [item({ id: "i1", kind: "removal", fromSec: 5, toSec: 5, heard: "Fixture task done." })],
    };
    await writeFile(file, SafeJSON.stringify(saved));
    const reopened = meetingRecordSchema.parse(SafeJSON.parse(await readFile(file, "utf8")));
    expect(
        correctTranscript({ record: reopened, transcript, config, format: "txt", dictionary: false }).entries.map(
            (line) => line.startSec
        )
    ).toEqual([100]);
    expect(transcript).toHaveLength(2);
    const transformed = applyCorrections(transcript, {
        removals: [{ item: "i1", fromSec: 5, toSec: 5, heard: "Fixture task done." }],
        terms: [{ heard: "Fixture", replacement: "Changed" }],
    });
    expect(transformed.entries.map((line) => line.startSec)).toEqual([100]);
});

test("a confirmed removal names its line, so one of two identical lines at one second is hidden", () => {
    const transcript = [line("Alice", 5, "Fixture task done."), line("Alice", 5, "Fixture task done.")];
    const record = {
        ...base,
        items: [
            item({
                id: "i1",
                kind: "removal",
                fromSec: 5,
                toSec: 5,
                heard: "Fixture task done.",
                evidence: { transcriptLine: 1 },
            }),
        ],
    };
    const corrected = correctTranscript({ record, transcript, config, format: "txt", dictionary: false });
    expect(corrected.entries).toHaveLength(1);
    expect(corrected.outcomes).toContainEqual(expect.objectContaining({ item: "i1", status: "applied" }));
});

test("a line-scoped stem fixes the addressed inflected form and leaves its neighbour", () => {
    const transcript = [line("Alice", 5, "i na browserem"), line("Alice", 8, "i na browseru")];
    const prepared = prepareFindings({
        items: [],
        transcript,
        findings: [
            findingSchema.parse({
                kind: "term",
                at: 5,
                heard: "i na browser",
                heardStem: "i na browser",
                proposedStem: "in-app browser",
                scope: "line",
                confidence: 0.9,
                reason: "one addressed occurrence",
            }),
        ],
    });
    expect(prepared.warnings).toEqual([]);
    const record = meetingRecordSchema.parse({
        ...base,
        items: prepared.added.map((item) => ({ ...item, status: "confirmed" })),
    });
    expect(
        correctTranscript({ record, transcript, config, format: "txt", dictionary: false }).entries.map(
            (entry) => entry.text
        )
    ).toEqual(["in-app browserem", "i na browseru"]);
});

test("an assignment reaches a join's voice within the line tolerance once, never twice", () => {
    const joinsAt = (atSec: number) =>
        correctionsOf(
            meetingRecordSchema.parse({
                ...base,
                speakers: {
                    ...base.speakers,
                    assignments: [
                        {
                            id: "a1",
                            label: "Speaker 5",
                            fromSec: 10,
                            toSec: 10,
                            person: "Alice Example",
                            at: "2026-11-03T10:00:00.000Z",
                        },
                    ],
                },
                items: [item({ id: "i1", kind: "join", atSec, speaker: "Speaker 5" })],
            }),
            config,
            { format: "txt", dictionary: false }
        ).joins?.[0]?.speaker;

    expect(joinsAt(9.6)).toBe("Alice Example");
    expect(joinsAt(9.25)).toBe("Speaker 5");
});

test("a join with no line keeps its label where two addressed ranges at its second name different people", () => {
    const range = (id: string, speaker: string, transcriptLine: number) =>
        item({
            id,
            kind: "speaker-range",
            label: "Speaker 5",
            fromSec: 10,
            toSec: 10,
            speaker,
            evidence: { transcriptLine },
        });
    const joinAt = (items: MeetingItem[]) =>
        correctionsOf(
            meetingRecordSchema.parse({
                ...base,
                items: [...items, item({ id: "i9", kind: "join", atSec: 10, joined: "dotáhnu", speaker: "Speaker 5" })],
            }),
            config,
            { format: "txt", dictionary: false }
        ).joins?.find((join) => join.item === "i9")?.speaker;

    expect(joinAt([range("i1", "Alice Example", 1), range("i2", "Bob Example", 2)])).toBe("Speaker 5");
    // An older record: one addressed range and a join with no address still takes its voice.
    expect(joinAt([range("i1", "Alice Example", 1)])).toBe("Alice Example");
});

test("a marked term anchors on its literal heard word, as its mark applies", () => {
    const marked = findingSchema.parse({
        kind: "term",
        at: 5,
        heard: "browser",
        heardStem: "browser",
        proposedStem: "viewer",
        meaning: "the in-app viewer",
        confidence: 0.9,
        reason: "a marked stem",
    });
    const inflected = [line("Alice", 5, "otevři to v browserem")];
    expect(() => prepareFindings({ items: [], transcript: inflected, findings: [marked] })).toThrow(/browser/);
    const prepared = prepareFindings({ items: [], transcript: inflected, findings: [marked], force: true });
    expect(checkAnchors(prepared.added, inflected).warnings).toEqual([
        `${prepared.added[0]!.id}: no line with "browser" starts at 00:05`,
    ]);

    const literal = [line("Alice", 5, "otevři to v browser")];
    const record = meetingRecordSchema.parse({
        ...base,
        items: prepareFindings({ items: [], transcript: literal, findings: [marked] }).added.map((one) => ({
            ...one,
            status: "confirmed",
        })),
    });
    expect(
        correctTranscript({ record, transcript: literal, config, format: "txt", dictionary: false }).outcomes
    ).toMatchObject([{ status: "applied" }]);
});

test("an addressed speaker question never marks another voice at the same time", () => {
    const correct = (decides: string[]) =>
        correctTranscript({
            record: meetingRecordSchema.parse({
                ...base,
                items: [
                    item({
                        id: "i1",
                        kind: "speaker-range",
                        label: "Voice A",
                        status: "suggested",
                        fromSec: 10,
                        toSec: 10,
                        speaker: "Alice Example",
                        evidence: { transcriptLine: 1 },
                    }),
                    item({
                        id: "i2",
                        kind: "question",
                        status: "suggested",
                        about: "speaker",
                        fromSec: 9,
                        toSec: 11,
                        question: "Who spoke?",
                        decides,
                    }),
                ],
            }),
            transcript: [line("Voice B", 10, "One"), line("Voice A", 10, "Two"), line("Voice A", 10, "Three")],
            config,
            format: "json",
            dictionary: false,
            withSuggested: true,
        }).entries.map((entry) => Boolean(entry.questioned));
    expect(correct(["i1"])).toEqual([false, true, false]);
    expect(correct([])).toEqual([true, true, true]);
});

test("only an open speaker question marks its lines questioned", () => {
    const questioned = (fields: Record<string, unknown>) =>
        correctTranscript({
            record: meetingRecordSchema.parse({
                ...base,
                items: [item({ id: "i1", kind: "question", fromSec: 0, toSec: 0, question: "Who?", ...fields })],
            }),
            transcript: transcript.slice(0, 1),
            config,
            format: "txt",
            dictionary: false,
        }).entries[0]?.questioned;

    expect(questioned({ about: "speaker", status: "suggested" })).toBe(true);
    expect(questioned({ about: "speaker", status: "confirmed", answer: "Alice Example" })).toBeUndefined();
    expect(questioned({ about: "speaker", status: "rejected" })).toBeUndefined();
    expect(questioned({ about: "term", heard: "Jak", status: "suggested" })).toBeUndefined();
});

test("a speaker question's heard words stay as said; a term question's heard words are marked", () => {
    const rendered = (fields: Record<string, unknown>) =>
        correctTranscript({
            record: meetingRecordSchema.parse({
                ...base,
                items: [
                    item({
                        id: "i1",
                        kind: "question",
                        status: "suggested",
                        fromSec: 20,
                        toSec: 20,
                        question: "Is this the second voice?",
                        heard: "Pošlu to Adě",
                        choices: ["Yes", "No"],
                        ...fields,
                    }),
                ],
            }),
            transcript,
            config,
            format: "txt",
            withSuggested: true,
            dictionary: false,
        }).entries[2]!;

    const speaker = rendered({ about: "speaker" });
    expect(speaker.text).toBe(transcript[2]!.text);
    expect(speaker.speaker).toBe("Carol Example");
    expect(rendered({ about: "term" }).text).not.toBe(transcript[2]!.text);
});

test("speaker metadata uses each source line's own range when two lines start in one second", () => {
    const source: TranscriptEntry[] = [
        { id: "l1", speaker: "Voice A", startSec: 10, text: "The glimble is ready." },
        { id: "l2", speaker: "Voice B", startSec: 10, text: "The flomble is ready." },
    ];
    const record = meetingRecordSchema.parse({
        ...base,
        items: [
            item({
                id: "i1",
                kind: "speaker-range",
                status: "suggested",
                label: "Voice A",
                fromSec: 10,
                toSec: 10,
                speaker: "Alice Example",
                confidence: 0.6,
                // A rule's range under the threshold is a guess.
                rules: [MeetingRule.VoiceEmbedding],
            }),
            item({
                id: "i2",
                kind: "speaker-range",
                status: "suggested",
                label: "Voice B",
                fromSec: 10,
                toSec: 10,
                speaker: "Bob Example",
                confidence: 0.8,
            }),
        ],
    });
    const { entries } = correctTranscript({
        record,
        transcript: source,
        config,
        format: "json",
        withSuggested: true,
        applyAbove: 0.7,
        dictionary: false,
    });

    expect(entries).toMatchObject([
        {
            id: "l1",
            speaker: "[Alice Example: 60 %]",
            confidence: 0.6,
            suggestedSpeaker: "Alice Example",
            band: "guess",
            guess: true,
        },
        {
            id: "l2",
            speaker: "Bob Example",
            confidence: 0.8,
            suggestedSpeaker: "Bob Example",
            band: "applied",
            guess: false,
        },
    ]);
});

test("two lines of one label in one second with no ids each keep their own range's confidence and suggested name", () => {
    const source: TranscriptEntry[] = [
        { speaker: "Voice A", startSec: 10, text: "The glimble is ready." },
        { speaker: "Voice A", startSec: 10, text: "The flomble is ready." },
    ];
    const range = (id: string, line: number, speaker: string, confidence: number) =>
        item({
            id,
            kind: "speaker-range",
            status: "suggested",
            label: "Voice A",
            fromSec: 10,
            toSec: 10,
            speaker,
            confidence,
            evidence: { transcriptLine: line },
        });
    const record = meetingRecordSchema.parse({
        ...base,
        items: [range("i1", 0, "Alice Example", 0.6), range("i2", 1, "Bob Example", 0.8)],
    });
    const { entries } = correctTranscript({
        record,
        transcript: source,
        config,
        format: "json",
        withSuggested: true,
        dictionary: false,
    });

    expect(entries).toMatchObject([
        // An agent's range under the apply threshold shows as a guess on its own line only.
        { speaker: "[Alice Example: 60 %]", confidence: 0.6, suggestedSpeaker: "Alice Example", guess: true },
        { speaker: "Bob Example", confidence: 0.8, suggestedSpeaker: "Bob Example", guess: false },
    ]);
});

test("a multi-voice split cuts only its own source line, with distinct ids, words and times", () => {
    const timed = (location: number, length: number, startSec: number) => ({
        range: { location, length },
        startSec,
        endSec: startSec + 0.4,
        sourceId: "l1",
    });
    const source: TranscriptEntry[] = [
        {
            id: "l1",
            speaker: "Voice",
            startSec: 10,
            text: "First sentence. Second sentence.",
            words: [timed(0, 5, 10), timed(6, 9, 10.4), timed(16, 6, 11.5), timed(23, 9, 12)],
        },
        { id: "l2", speaker: "Voice", startSec: 15, text: "Another sentence here." },
    ];
    const record = meetingRecordSchema.parse({
        ...base,
        items: [
            item({
                id: "i1",
                kind: "speaker-range",
                label: "Voice",
                fromSec: 10,
                toSec: 15,
                speaker: "Alice Example + Bob Example",
                voices: ["Alice Example", "Bob Example"],
                segments: [
                    { fromWord: 0, speaker: "Alice Example" },
                    { fromWord: 2, speaker: "Bob Example" },
                ],
            }),
        ],
    });
    const entries = correctTranscript({
        record,
        transcript: source,
        config: meetingsConfigSchema.parse({ languages: { cs: { render: { unclearLabel: "unclear" } } } }),
        format: "json",
        dictionary: false,
    }).entries;

    expect(entries.map((entry) => [entry.id, entry.speaker, entry.text, entry.startSec])).toEqual([
        ["l1", "Alice Example", "First sentence.", 10],
        ["l1#1", "Bob Example", "Second sentence.", 11.5],
        ["l2", "[unclear: Alice Example + Bob Example]", "Another sentence here.", 15],
    ]);
    expect(entries[2]).toMatchObject({ band: "open", guess: false, voices: ["Alice Example", "Bob Example"] });
    expect(entries[2]?.unclear).toBeUndefined();
    expect(entries[0]?.words?.map((word) => word.range)).toEqual([
        { location: 0, length: 5 },
        { location: 6, length: 9 },
    ]);
    expect(entries[1]?.words?.map((word) => word.range)).toEqual([
        { location: 0, length: 6 },
        { location: 7, length: 9 },
    ]);
});

test("a guess that a finding from other evidence agrees with shows the plain name; with fusion off, or agreement from the same evidence, it stays a guess", () => {
    const stated = (agreeing?: Record<string, number>) =>
        item({
            id: "i1",
            kind: "speaker-range",
            status: "suggested",
            label: "Speaker 2",
            fromSec: 30,
            toSec: 30,
            speaker: "Alice Example",
            confidence: 0.4,
            ...(agreeing ? { evidence: { agreeing } } : {}),
        });
    const shown = (one: ReturnType<typeof item>, settings = config) =>
        correctTranscript({
            record: { ...base, items: [one] },
            transcript,
            config: settings,
            format: "json",
            withSuggested: true,
        }).entries[3];
    const off = meetingsConfigSchema.parse({ global: { speakerLabels: { fusion: { mode: "off" } } } });

    // The agent said 40 %; the seat's reading of the audio levels names the same person at 0.95.
    expect(shown(stated({ levels: 0.95 }))).toMatchObject({ speaker: "Alice Example", guess: false, confidence: 0.4 });
    expect(shown(stated({ voice: 0.55 }))).toMatchObject({ speaker: "Alice Example", guess: false });
    // Negative controls: no agreement, agreement too weak to reach the threshold, the agent's own kind of evidence,
    // and the old behaviour.
    expect(shown(stated())).toMatchObject({ speaker: "[Alice Example: 40 %]", guess: true });
    expect(shown(stated({ voice: 0.3 }))).toMatchObject({ speaker: "[Alice Example: 40 %]", guess: true });
    expect(shown(stated({ agent: 0.95 }))).toMatchObject({ speaker: "[Alice Example: 40 %]", guess: true });
    expect(shown(stated({ levels: 0.95 }), off)).toMatchObject({ speaker: "[Alice Example: 40 %]", guess: true });

    // A rule's own range under the threshold applies plainly once another kind of evidence agrees with it.
    const seat = (agreeing?: Record<string, number>) =>
        item({
            ...stated(),
            confidence: 0.62,
            rules: [MeetingRule.Attendance],
            evidence: { labeler: "seat", reason: "seat-of-one", score: 0.62, ...(agreeing ? { agreeing } : {}) },
        });
    expect(shown(seat({ voice: 0.7 }))).toMatchObject({ speaker: "Alice Example", guess: false });
    expect(shown(seat())).toMatchObject({ speaker: "[Alice Example: 62 %]", guess: true });
    expect(shown(seat({ voice: 0.7 }), off)).toMatchObject({ speaker: "[Alice Example: 62 %]", guess: true });
});

describe("one speaker per line in every view", () => {
    /**
     * The Meetings window's chip rule, ported (`TranscriptLine.who` after `TranscriptBlocksPane.shownLines`): a line
     * that carries a suggestion draws the suggested name, an open one "?", any other its speaker.
     */
    const chip = (entry: TranscriptEntry): string => {
        if (entry.voices?.length) {
            return entry.voices.join(" + ");
        }

        if (entry.suggestedSpeaker && entry.band !== "confirmed") {
            return entry.suggestedSpeaker;
        }

        return entry.unclear || entry.band === "open" ? "?" : entry.speaker;
    };
    /** The same line as `transcript --format json` names it: a guess mark's name, "?" for an unclear mark. */
    const named = (entry: TranscriptEntry): string => {
        const guess = /^\[(.+): \d+ %\]$/.exec(entry.speaker)?.[1];
        return guess ?? (entry.speaker.startsWith("[") ? "?" : entry.speaker);
    };
    const said = [
        line("Speaker 5", 0, "Začneme."),
        line("Speaker 5", 10, "Já jsem to upravil."),
        line("Speaker 5", 20, "Dobře, další bod."),
        line("Speaker 2", 30, "Souhlasím."),
    ];
    const at = "2026-11-03T10:00:00.000Z";

    test("a line a person assigned shows the assigned person in the window and the transcript, over a suggested range and a label that tracks no one", () => {
        const record = meetingRecordSchema.parse({
            ...base,
            speakers: {
                ...base.speakers,
                assignments: [{ id: "a1", label: "Speaker 5", fromSec: 10, toSec: 10, person: "Dana Example", at }],
            },
            items: [
                item({ id: "i1", kind: "label", label: "Speaker 5", fromSec: 0, toSec: 30, meaningless: true }),
                item({
                    id: "i2",
                    kind: "speaker-range",
                    status: "suggested",
                    label: "Speaker 5",
                    fromSec: 10,
                    toSec: 10,
                    speaker: "Petr Novák",
                    confidence: 0.9,
                }),
            ],
        });
        // As the window reads it (`meeting.transcript` with the suggestions) and as the command prints it.
        const window = correctTranscript({ record, transcript: said, config, format: "json", withSuggested: true });
        const command = correctTranscript({ record, transcript: said, config, format: "json" });
        const assigned = window.entries.find((entry) => entry.startSec === 10);

        expect(assigned).toMatchObject({ speaker: "Dana Example", band: "confirmed" });
        expect(assigned?.suggestedSpeaker).toBeUndefined();
        expect(assigned?.confidence).toBeUndefined();
        expect(window.entries.map(chip)).toEqual(window.entries.map(named));
        expect(command.entries.map(chip)).toEqual(command.entries.map(named));
        expect(command.entries.find((entry) => entry.startSec === 10)?.speaker).toBe("Dana Example");
    });

    test("a name that a person took off a line stays off it, whatever else gives it, and off no other line", () => {
        const lines = [...said, line("Petr Novák", 40, "Ano."), line("Petr Novák", 50, "Ne.")];
        const range = (id: string, fromSec: number, extra: Record<string, unknown> = {}) =>
            item({
                id,
                kind: "speaker-range",
                status: "suggested",
                label: "Speaker 5",
                fromSec,
                toSec: fromSec,
                speaker: "Petr Novák",
                confidence: 0.95,
                rules: [MeetingRule.VoiceEmbedding],
                ...extra,
            });
        const decided = (action: string, kind: string, extra: Record<string, unknown> = {}) => ({
            status: "rejected",
            decidedAt: at,
            decision: { token: "t1", previous: { status: "suggested" }, actor: { kind }, entry: { action, ...extra } },
        });
        const wide = range("i1", 0, { toSec: 20, confidence: 0.9 });
        const names = (items: MeetingItem[], withSuggested = true) => {
            const record = meetingRecordSchema.parse({ ...base, participants: [{ name: "Petr Novák" }], items });
            const { entries } = correctTranscript({ record, transcript: lines, config, format: "json", withSuggested });
            const facts = lineSpeakerFacts(record, { fromSec: 0, toSec: 60 });
            for (const [index, entry] of entries.entries()) {
                const { suggested } = facts({ index, label: lines[index]!.speaker, startSec: lines[index]!.startSec! });
                expect(entry.band === "confirmed" ? undefined : entry.suggestedSpeaker).toBe(suggested?.speaker);
            }
            return entries.map((entry) => entry.speaker);
        };
        const name = "Petr Novák";
        const rest = ["Speaker 2", name, name];

        expect(names([wide, range("i2", 10)])).toEqual([name, name, name, ...rest]);
        const refused = range("i2", 10, decided("reject", "window"));
        const off = [name, "Speaker 5", name, ...rest];
        expect(names([wide, refused])).toEqual(off);
        // The next run finds him there again by another way.
        expect(names([wide, refused, range("i3", 10, { rules: [MeetingRule.Voice] })])).toEqual(off);
        // Another person's guess stands there, and a name that somebody confirmed stands above the refusal.
        const other = range("i3", 10, { speaker: "Dana Example", confidence: 0.4 });
        expect(names([wide, refused, other])[1]).toBe("[Dana Example: 40 %]");
        expect(names([wide, refused, range("i3", 10, { status: "confirmed" })])[1]).toBe("Petr Novák");

        // "None of these" takes everybody off whom the question offered.
        const asked = item({
            id: "i4",
            kind: "question",
            about: "speaker",
            fromSec: 10,
            toSec: 14,
            question: "Who is it?",
            choices: ["Petr Novák", "Dana Example"],
            decides: ["i2"],
            answer: "none of these",
            priority: 3,
        });
        const none = range("i2", 10, decided("answer", "window", { question: "i4" }));
        expect(names([wide, none, asked, other])).toEqual(off);

        // The source itself wrote the name.
        const label = range("i2", 40, { label: "Petr Novák", ...decided("reject", "cli") });
        expect(names([label], false).slice(3)).toEqual(["Speaker 2", "[nejasné: not Petr Novák]", "Petr Novák"]);

        // The refusal holds under the person's present name too.
        const merge: PeopleMerge = {
            token: "m1",
            people: [{ name: "Petr Novák" }, { name: "Petr New" }],
            name: "Petr New",
            at,
        };
        const merged = correctTranscript({
            record: meetingRecordSchema.parse({ ...base, items: [refused, range("i3", 10, { speaker: "Petr New" })] }),
            transcript: lines,
            config,
            format: "json",
            withSuggested: true,
            merges: [merge],
        });
        expect(merged.entries[1]!.speaker).toBe("Speaker 5");

        // An agent that takes back its own finding, and a question that was cut into parts, say nothing of the person.
        for (const [action, kind] of [
            ["reject", "agent"],
            ["split", "window"],
        ] as const) {
            expect(names([wide, range("i2", 10, decided(action, kind))])[1]).toBe(name);
        }
    });

    test("a people-book merge shows the merged name on a label, a confirmed range, a guess and a suggestion", () => {
        const merges = [
            { token: "m1", people: [{ name: "ann.old@example.com" }, { name: "Ann Lee" }], name: "Ann Lee", at },
        ] satisfies PeopleMerge[];
        const lines = [
            line("ann.old@example.com", 0, "Začneme."),
            line("Speaker 2", 10, "Já jsem to upravil."),
            line("Speaker 2", 20, "Dobře, další bod."),
        ];
        const range = (id: string, fromSec: number, fields: Record<string, unknown>) =>
            item({
                id,
                kind: "speaker-range",
                label: "Speaker 2",
                fromSec,
                toSec: fromSec,
                speaker: "ann.old@example.com",
                ...fields,
            });
        const record = meetingRecordSchema.parse({
            ...base,
            items: [range("i1", 10, { status: "suggested", confidence: 0.5 }), range("i2", 20, {})],
        });
        const read = (withMerges: boolean) =>
            correctTranscript({
                record,
                transcript: lines,
                config,
                format: "json",
                withSuggested: true,
                ...(withMerges ? { merges } : {}),
            }).entries;

        expect(read(true).map((entry) => entry.speaker)).toEqual(["Ann Lee", "[Ann Lee: 50 %]", "Ann Lee"]);
        expect(read(true)[1]?.suggestedSpeaker).toBe("Ann Lee");
        expect(read(true).map(chip)).toEqual(read(true).map(named));
        // Without the merge every line keeps the name the record holds: the record itself is never rewritten.
        expect(read(false).map((entry) => entry.speaker)).toEqual([
            "ann.old@example.com",
            "[ann.old@example.com: 50 %]",
            "ann.old@example.com",
        ]);
    });

    test("a speaker question's choices show one name per person and keep the stored value", () => {
        const record = meetingRecordSchema.parse({
            ...base,
            items: [
                item({
                    id: "i1",
                    kind: "question",
                    status: "suggested",
                    about: "speaker",
                    fromSec: 10,
                    toSec: 10,
                    question: "Who?",
                    choices: ["ann.old@example.com", "Ann Lee", "Bob Roe"],
                    decides: [],
                }),
            ],
        });
        const name = meetingNamer(record, [
            { token: "m1", people: [{ name: "ann.old@example.com" }, { name: "Ann Lee" }], name: "Ann Lee", at },
        ]);
        // The voice library writes the merged person its own way, and no participant holds that name.
        const merge: PeopleMerge = {
            token: "m2",
            people: [{ name: "Example" }, { name: "Cy Example" }],
            name: "Cy Example (QT)",
            at,
        };
        const elsewhere = meetingNamer({ participants: [{ name: "Example", from: [] }] }, [merge]);
        expect(["Example", "Example, Cy", "Cy", "Dan Example"].map(elsewhere)).toEqual([
            "Cy Example (QT)",
            "Cy Example (QT)",
            "Cy",
            "Dan Example",
        ]);
        const people = (rows: ReturnType<typeof reviewRows>) =>
            rows.rows[0]?.choices
                .filter((choice) => choice.role === "candidate")
                .map((choice) => [choice.value, choice.label]);

        expect(people(reviewRows(record, { minPriority: 0, name }))).toEqual([
            ["ann.old@example.com", "Ann Lee"],
            ["Bob Roe", "Bob Roe"],
        ]);
        expect(people(reviewRows(record, { minPriority: 0 }))).toEqual([
            ["ann.old@example.com", "ann.old@example.com"],
            ["Ann Lee", "Ann Lee"],
            ["Bob Roe", "Bob Roe"],
        ]);
        // The row's own text names the person once too, where it listed the old spelling beside the name.
        expect(reviewRows(record, { minPriority: 0, name }).rows[0]?.what).toBe("00:10–00:10 Who? (Ann Lee / Bob Roe)");
        expect(reviewRows(record, { minPriority: 0 }).rows[0]?.what).toBe(
            "00:10–00:10 Who? (ann.old@example.com / Ann Lee / Bob Roe)"
        );
    });

    test("a row and an unclear mark show a merged person's old source label under the merge's name", () => {
        const merges = [
            { token: "m1", people: [{ name: "Annie" }, { name: "Ann Lee" }], name: "Ann Lee", at },
        ] satisfies PeopleMerge[];
        const record = meetingRecordSchema.parse({
            ...base,
            items: [
                item({
                    id: "i1",
                    kind: "speaker-range",
                    status: "suggested",
                    label: "Annie",
                    fromSec: 5,
                    toSec: 5,
                    speaker: "Annie + Bob Roe",
                    confidence: 0.5,
                }),
                item({
                    id: "i2",
                    kind: "label",
                    status: "confirmed",
                    label: "Annie",
                    fromSec: 20,
                    toSec: 20,
                    meaningless: true,
                }),
            ],
        });
        const name = meetingNamer(record, merges);
        const row = reviewRows(record, { minPriority: 0, name }).rows.find((one) => one.id === "i1");

        expect(row?.what).toBe("Ann Lee 00:05 → Ann Lee + Bob Roe");
        expect(row?.parts.find((part) => part.kind === "who")?.text).toBe("Ann Lee → Ann Lee + Bob Roe");

        const source = [line("Annie", 20, "A line nobody named.")];
        const marked = correctTranscript({ record, transcript: source, config, format: "json", merges }).entries;
        expect(marked[0]?.speaker).toContain('"Ann Lee"');
        expect(marked[0]?.speaker).not.toContain("Annie");
    });

    test('an answer "A, then B" with a word split takes the current names, stores two voices and renders two turns', () => {
        const merges = [
            { token: "m1", people: [{ name: "ann.old@example.com" }, { name: "Ann Lee" }], name: "Ann Lee", at },
            { token: "m2", people: [{ name: "jiri.old" }, { name: "Jiri Roe" }], name: "Jiri Roe", at },
        ] satisfies PeopleMerge[];
        const source = [line("Voice", 5, "one two three four five six")];
        const fresh = () =>
            meetingRecordSchema.parse({
                ...base,
                items: [
                    item({
                        id: "i1",
                        kind: "speaker-range",
                        status: "suggested",
                        label: "Voice",
                        fromSec: 5,
                        toSec: 5,
                    }),
                    item({
                        id: "i2",
                        kind: "question",
                        status: "suggested",
                        about: "speaker",
                        fromSec: 5,
                        toSec: 5,
                        question: "Who?",
                        choices: ["ann.old@example.com", "jiri.old"],
                        decides: ["i1"],
                    }),
                ],
            });
        const record = fresh();
        answerQuestion(record, "i2", {
            answer: "Ann Lee, then Jiri Roe",
            splitAtWords: [3],
            name: meetingNamer(record, merges),
            transcript: source,
            now: at,
        });

        expect(record.items[0]).toMatchObject({
            status: "confirmed",
            speaker: "Ann Lee + Jiri Roe",
            voices: ["Ann Lee", "Jiri Roe"],
            segments: [
                { fromWord: 0, speaker: "Ann Lee" },
                { fromWord: 3, speaker: "Jiri Roe" },
            ],
        });
        const entries = correctTranscript({ record, transcript: source, config, format: "json", merges }).entries;
        expect(entries.map((entry) => [entry.speaker, entry.text])).toEqual([
            ["Ann Lee", "one two three"],
            ["Jiri Roe", "four five six"],
        ]);

        // The stored names answer too, and store the current ones: never three voices for two people.
        const byOld = fresh();
        answerQuestion(byOld, "i2", {
            answer: "ann.old@example.com, then Jiri Roe",
            name: meetingNamer(byOld, merges),
            transcript: source,
            now: at,
        });
        expect(byOld.items[0]).toMatchObject({ voices: ["Ann Lee", "Jiri Roe"] });

        // A split needs one more person than word indexes.
        expect(() =>
            answerQuestion(fresh(), "i2", {
                answer: "Ann Lee",
                splitAtWords: [3],
                name: meetingNamer(record, merges),
                now: at,
            })
        ).toThrow("needs 2 people in order");

        // Without the names of the meeting the full names are two new people. Anything less stays a comment.
        const plain = fresh();
        answerQuestion(plain, "i2", { answer: "Ann Lee, then Jiri Roe", transcript: source, now: at });
        expect(plain.items[0]).toMatchObject({ status: "confirmed", voices: ["Ann Lee", "Jiri Roe"] });
        const less = fresh();
        answerQuestion(less, "i2", { answer: "Ann, then Jiri", transcript: source, now: at });
        expect(less.items[0]?.status).toBe("suggested");
    });

    test("a line cut at its voice turns settles an agent's several-voices question, shows each piece as a guess, and gives it back when the cut goes", () => {
        const source = [line("Voice", 5, "one two three four five six")];
        const stated = (speaker: string, rules: string[]) =>
            item({
                id: "i1",
                kind: "speaker-range",
                status: "suggested",
                label: "Voice",
                fromSec: 5,
                toSec: 5,
                speaker,
                confidence: 0.5,
                rules,
                evidence: { transcriptLine: 0 },
            });
        const question = item({
            id: "i2",
            kind: "question",
            status: "suggested",
            about: "speaker",
            fromSec: 5,
            toSec: 5,
            question: "Who speaks, and where do they change?",
            choices: ["Ann Lee", "Bob Roe"],
            decides: ["i1"],
            rules: [MeetingRule.User],
        });
        const cut = item({
            id: "i3",
            kind: "speaker-range",
            status: "suggested",
            label: "Voice",
            fromSec: 5,
            toSec: 5,
            speaker: "Ann Lee + Bob Roe",
            voices: ["Ann Lee", "Bob Roe"],
            segments: [
                { fromWord: 0, speaker: "Ann Lee" },
                { fromWord: 3, speaker: "Bob Roe" },
            ],
            confidence: 0.6,
            rules: [MeetingRule.VoiceEmbedding],
            evidence: { transcriptLine: 0, reviewOnly: true, voiceTurns: { placement: "share", scores: [0.72, 0.6] } },
        });
        const record = meetingRecordSchema.parse({
            ...base,
            items: [stated("Ann Lee", [MeetingRule.Agent]), question, cut],
        });

        expect(retireByVoiceTurns(record, { now: at, transcript: source })).toEqual({
            retired: ["i1", "i2"],
            reopened: [],
        });
        expect(record.items.slice(0, 2).map((one) => [one.status, one.evidence?.retired])).toEqual([
            ["rejected", VOICE_TURNS_RETIREMENT],
            ["rejected", VOICE_TURNS_RETIREMENT],
        ]);
        const entries = correctTranscript({
            record,
            transcript: source,
            config,
            format: "json",
            withSuggested: true,
        }).entries;
        expect(entries.map((entry) => [entry.speaker, entry.text, entry.band])).toEqual([
            ["[Ann Lee: 72 %]", "one two three", "guess"],
            ["[Bob Roe: 60 %]", "four five six", "guess"],
        ]);
        expect(retireByVoiceTurns(record, { now: at, transcript: source })).toEqual({ retired: [], reopened: [] });

        // The cut goes: the agent's range and its question are open again, as they were.
        record.items[2]!.status = "rejected";
        expect(retireByVoiceTurns(record, { now: at, transcript: source })).toEqual({
            retired: [],
            reopened: ["i1", "i2"],
        });
        expect(record.items.slice(0, 2).map((one) => [one.status, one.evidence?.retired, one.decidedAt])).toEqual([
            ["suggested", undefined, undefined],
            ["suggested", undefined, undefined],
        ]);

        // An agent who heard both voices, joined, is settled by a cut that hears them both.
        const both = meetingRecordSchema.parse({
            ...base,
            items: [stated("Ann Lee + Bob Roe", [MeetingRule.Agent]), question, cut],
        });
        expect(retireByVoiceTurns(both, { now: at, transcript: source })).toEqual({
            retired: ["i1", "i2"],
            reopened: [],
        });

        // A cut that does not hear the agent's person, and a person's own range, stay asked.
        for (const range of [stated("Cleo Roe", [MeetingRule.Agent]), stated("Ann Lee", [MeetingRule.User])]) {
            const other = meetingRecordSchema.parse({ ...base, items: [range, question, cut] });
            expect(retireByVoiceTurns(other, { now: at, transcript: source })).toEqual({ retired: [], reopened: [] });
        }

        // An agent's name that no question asks about is the line's name, not a doubt: the cut settles nothing.
        const unasked = meetingRecordSchema.parse({ ...base, items: [stated("Ann Lee", [MeetingRule.Agent]), cut] });
        expect(retireByVoiceTurns(unasked, { now: at, transcript: source })).toEqual({ retired: [], reopened: [] });
    });

    test("a range without a line address is about every line of its label at its second, so each of them must be cut", () => {
        const source = [line("Voice", 5, "one two three four"), line("Voice", 5, "five six seven eight")];
        const stated = (transcriptLine?: number) =>
            item({
                id: "i1",
                kind: "speaker-range",
                status: "suggested",
                label: "Voice",
                fromSec: 5,
                toSec: 5,
                speaker: "Ann Lee",
                confidence: 0.5,
                rules: [MeetingRule.Agent],
                evidence: transcriptLine === undefined ? {} : { transcriptLine },
            });
        const question = item({
            id: "i2",
            kind: "question",
            status: "suggested",
            about: "speaker",
            fromSec: 5,
            toSec: 5,
            question: "Who speaks, and where do they change?",
            choices: ["Ann Lee", "Bob Roe"],
            decides: ["i1"],
            rules: [MeetingRule.User],
        });
        const cut = (transcriptLine: number) =>
            item({
                id: `i${transcriptLine + 3}`,
                kind: "speaker-range",
                status: "suggested",
                label: "Voice",
                fromSec: 5,
                toSec: 5,
                speaker: "Ann Lee + Bob Roe",
                voices: ["Ann Lee", "Bob Roe"],
                segments: [
                    { fromWord: 0, speaker: "Ann Lee" },
                    { fromWord: 2, speaker: "Bob Roe" },
                ],
                confidence: 0.6,
                rules: [MeetingRule.VoiceEmbedding],
                evidence: { transcriptLine, reviewOnly: true, voiceTurns: { placement: "share", scores: [0.7, 0.6] } },
            });
        const retired = (...items: unknown[]) =>
            retireByVoiceTurns(meetingRecordSchema.parse({ ...base, items }), { now: at, transcript: source }).retired;

        expect(retired(stated(), question, cut(0))).toEqual([]);
        expect(retired(stated(), question, cut(0), cut(1))).toEqual(["i1", "i2"]);
        expect(retired(stated(1), question, cut(0))).toEqual([]);
        expect(retired(stated(0), question, cut(0))).toEqual(["i1", "i2"]);
    });

    test.each(["confirmed", "suggested"] as const)(
        "a %s split keeps its words when a term fix before the cut changes how many there are",
        (status) => {
            const source = [line("Voice", 5, "one two three four five six")];
            const shown = (heard: string, proposed: string) => {
                const record = meetingRecordSchema.parse({
                    ...base,
                    items: [
                        item({
                            id: "i1",
                            kind: "speaker-range",
                            status,
                            label: "Voice",
                            fromSec: 5,
                            toSec: 5,
                            speaker: "Ann Lee + Bob Roe",
                            voices: ["Ann Lee", "Bob Roe"],
                            segments: [
                                { fromWord: 0, speaker: "Ann Lee" },
                                { fromWord: 3, speaker: "Bob Roe" },
                            ],
                            confidence: 0.6,
                            rules: [MeetingRule.VoiceEmbedding],
                            evidence:
                                status === "suggested"
                                    ? {
                                          transcriptLine: 0,
                                          reviewOnly: true,
                                          voiceTurns: { placement: "share", scores: [0.72, 0.6] },
                                      }
                                    : { transcriptLine: 0 },
                        }),
                        item({ id: "i2", kind: "term", status: "confirmed", atSec: 5, heard, proposed }),
                    ],
                });
                return correctTranscript({
                    record,
                    transcript: source,
                    config,
                    format: "txt",
                    withSuggested: true,
                }).entries.map((entry) => entry.text);
            };

            expect(shown("two three", "twothree")).toEqual(["one twothree", "four five six"]);
            expect(shown("two", "two and a half")).toEqual(["one two and a half three", "four five six"]);
            expect(shown("five", "fifth")).toEqual(["one two three", "four fifth six"]);
            // The fix covers the words on both sides of the cut: no word says where the next voice starts.
            expect(shown("three four", "threefour")).toEqual(["one two threefour five six"]);
        }
    );

    test("a question's proposed split is the suggested choice first, and picking it splits the line at the given words", () => {
        const source = [line("Voice", 5, "Yes, I agree. But we should wait for the review.")];
        const range = item({
            id: "i1",
            kind: "speaker-range",
            status: "suggested",
            label: "Voice",
            fromSec: 5,
            toSec: 5,
            speaker: "Ann Lee",
            confidence: 0.59,
            rules: [MeetingRule.VoiceEmbedding],
        });
        const record = meetingRecordSchema.parse({
            ...base,
            items: [
                range,
                ...findingItems(
                    [
                        findingSchema.parse({
                            kind: "question",
                            from: 5,
                            to: 5,
                            question: "One line, two voices?",
                            choices: ["Ann Lee", "Bob Roe"],
                            proposed: { answer: "Ann Lee, then Bob Roe", from: "But we should" },
                            decides: ["i1"],
                        }),
                    ],
                    [range],
                    at
                ),
            ],
        });
        const choices = reviewRows(record, { minPriority: 0, transcript: source }).rows.find(
            (row) => row.kind === "question"
        )!.choices;

        expect(choices.slice(0, 3).map((choice) => [choice.label, choice.role, choice.hint])).toEqual([
            ["Ann Lee, then Bob Roe", "suggested", 'from "But we should"'],
            ["Ann Lee", "candidate", "voice model"],
            ["Bob Roe", "candidate", undefined],
        ]);
        expect(choices[0]?.action).toEqual({ kind: "answer", answer: "Ann Lee, then Bob Roe" });

        const question = record.items.find((one) => one.kind === "question")!;
        answerQuestion(record, question.id, { answer: "Ann Lee, then Bob Roe", transcript: source, now: at });
        expect(record.items[0]).toMatchObject({
            status: "confirmed",
            voices: ["Ann Lee", "Bob Roe"],
            segments: [
                { fromWord: 0, speaker: "Ann Lee" },
                { fromWord: 3, speaker: "Bob Roe" },
            ],
        });
        const entries = correctTranscript({ record, transcript: source, config, format: "json" }).entries;
        expect(entries.map((entry) => [entry.speaker, entry.text])).toEqual([
            ["Ann Lee", "Yes, I agree."],
            ["Bob Roe", "But we should wait for the review."],
        ]);
    });

    test("a merge of a merged person ends at one name, and an address names the person too", () => {
        const name = meetingNamer({ participants: [] }, [
            { token: "m1", people: [{ name: "A. Lee" }, { name: "Ann Lee" }], name: "Ann Lee", at },
            {
                token: "m2",
                people: [{ name: "Ann Lee", email: "ann@example.com" }, { name: "Ann Lee-Roe" }],
                name: "Ann Lee-Roe",
                at,
            },
        ]);

        expect(["A. Lee", "ann lee", "ann@example.com", "Bob Roe"].map(name)).toEqual([
            "Ann Lee-Roe",
            "Ann Lee-Roe",
            "Ann Lee-Roe",
            "Bob Roe",
        ]);
        // A value of several people reads each of them the same way and keeps its order.
        expect(name("A. Lee + Bob Roe")).toBe("Ann Lee-Roe + Bob Roe");
        expect(name("Bob Roe, then ann@example.com, then Bob Roe")).toBe("Bob Roe, then Ann Lee-Roe, then Bob Roe");
    });
});

test("the legacy polish comparison omits a review-only restriction visible in the transcript", () => {
    const transcript = [{ ...line("Speaker 1", 0, "A long enough sentence."), endSec: 10 }];
    const render = (reviewOnly: boolean) => {
        const range = item({
            id: "i1",
            status: "suggested",
            kind: "speaker-range",
            label: "Speaker 1",
            speaker: "Alex Elm",
            fromSec: 0,
            toSec: 0,
            confidence: 0.95,
            rules: [MeetingRule.Attendance],
            evidence: { reviewOnly, labeler: "seat", transcriptLine: 0 },
        });
        const record = { ...base, items: [range] };
        const entry = correctTranscript({ record, transcript, config, format: "json", withSuggested: true })
            .entries[0]!;
        const row = speakerRows(record, transcript, { confirmed: "heard" })[0]!;
        return { entry, diff: { name: row.name, score: row.confidence } };
    };
    const plain = render(false),
        review = render(true);
    expect(plain.entry).toMatchObject({ speaker: "Alex Elm", band: "applied" });
    expect(review.entry.band).toBe("guess");
    expect(review.diff).toEqual(plain.diff);
    const conflict = (result: typeof review) => result.entry.band === "guess" && result.diff.name === "Alex Elm";
    expect(conflict(review)).toBe(true);
    expect(conflict(plain)).toBe(false);
});

test("guarded review keeps a 0.95 measurement and preserves direct confirmation at zero apply threshold", () => {
    const transcript = [{ ...line("Speaker 1", 0, "A long enough sentence."), endSec: 10 }];
    const name = "Alex Elm";
    const range = item({
        id: "i1",
        status: "suggested",
        kind: "speaker-range",
        label: "Speaker 1",
        speaker: name,
        fromSec: 0,
        toSec: 0,
        confidence: 0.95,
        rules: [MeetingRule.Attendance],
        evidence: { reviewOnly: true, labeler: "seat", transcriptLine: 0 },
    });
    const record = { ...base, items: [range] };
    const speakers = new LineSpeakers({
        lines: [],
        meeting: {
            transcript,
            participants: [],
            speakers: [],
            folders: [],
            sourceMeetingId: "fixture",
            title: "Planning",
            start: base.start!,
        },
        record,
    });
    const protectedRange = guardSpeakerAttribution(range, speakers);
    const reopen = (item: MeetingItem) =>
        meetingRecordSchema.parse(SafeJSON.parse(SafeJSON.stringify({ ...record, items: [item] })));
    const render = (record: ReturnType<typeof reopen>) =>
        correctTranscript({ record, transcript, config, format: "json", withSuggested: true, applyAbove: 0 })
            .entries[0];
    const pending = reopen(protectedRange);
    expect(protectedRange).toMatchObject({ confidence: 0.95, evidence: { reviewOnly: true } });
    expect(render(pending)?.band).toBe("guess");
    expect(speakerRows(pending, transcript, { confirmed: "heard" })[0]).toMatchObject({
        name: null,
        confidence: null,
    });
    expect(
        lineSpeakerFacts(pending, { fromSec: 0, toSec: 10 })({ index: 0, label: "Speaker 1", startSec: 0 }).suggested
    ).toBeUndefined();
    const confirmed = reopen({ ...protectedRange, status: "confirmed" });
    expect(render(confirmed)).toMatchObject({ speaker: name, band: "confirmed" });
    expect(speakerRows(confirmed, transcript, { confirmed: "heard" })[0]).toMatchObject({ name, confidence: 1 });
});

test("a deferred guarded guess cannot borrow certainty from the same provider name", () => {
    const name = "Carol Example";
    const held = item({
        id: "i1",
        status: "suggested",
        kind: "speaker-range",
        label: name,
        speaker: name,
        fromSec: 20,
        toSec: 20,
        confidence: 0.95,
        rules: [MeetingRule.Attendance, MeetingRule.Muted],
        evidence: { reviewOnly: true, attributionGuard: "review-only", transcriptLine: 2 },
    });
    const read = (range: MeetingItem, withSuggested: boolean) =>
        correctTranscript({
            record: { ...base, items: [range] },
            transcript,
            config,
            format: "json",
            withSuggested,
            applyAbove: 0,
        });
    const preview = read(held, true);
    expect(preview.entries[2]).toMatchObject({
        band: "guess",
        guess: true,
        speaker: "[Carol Example: 95 %]",
        confidence: 0.95,
        speakerReviewOnly: true,
    });
    expect(preview.entries[2]?.questioned).toBeUndefined();
    expect(preview.entries[2]?.suggestedSpeaker).toBe(name);
    expect(read({ ...held, status: "confirmed" }, true).entries[2]?.speakerReviewOnly).toBeUndefined();
    expect(preview.guesses).toEqual([{ name, lines: 1 }]);
    expect(preview.entries[1]?.speaker).toBe(name);
    expect(read(held, false).entries[2]?.band).toBe("open");
    expect(read({ ...held, status: "confirmed" }, true).entries[2]).toMatchObject({ speaker: name, band: "confirmed" });
    expect(read({ ...held, status: "rejected" }, true).entries[2]?.band).toBeUndefined();
});

test("a name no person confirmed is marked in the note and says who stands behind it in JSON", () => {
    const by = (actor: Record<string, unknown>) => ({ token: "t", previous: { status: "suggested" }, actor });
    const agent = { kind: "agent", harness: "codex", session: null };
    const range = (id: string, label: string, atSec: number, speaker: string, actor: Record<string, unknown>) =>
        item({ id, kind: "speaker-range", label, fromSec: atSec, toSec: atSec, speaker, decision: by(actor) });
    const record = meetingRecordSchema.parse({
        ...base,
        items: [
            range("i1", "Speaker 5", 0, "Ada Example", { kind: "window" }),
            range("i2", "Speaker 2", 30, "Ben Example", agent),
        ],
        speakers: {
            labels: {},
            assignments: [
                { id: "a1", label: "Carol Example", fromSec: 10, toSec: 10, person: "Dee Example", at: base.createdAt },
            ],
        },
    });
    const render = (input: { items?: MeetingItem[]; settings?: MeetingsConfig }) =>
        exportedMarkdown({
            record: input.items ? { ...record, items: input.items, speakers: { labels: {} } } : record,
            transcript,
            config: input.settings ?? config,
            deciders: { assignments: new Map([[base.createdAt, "agent"]]), renames: new Map() },
            frontmatter: true,
            timestamps: false,
            playLinks: false,
        });
    const { markdown, applied } = render({});
    expect(applied.entries.map((entry) => entry.authority)).toEqual(["direct", "agent", "provider", "agent"]);
    expect(markdown).toContain("**Ada Example:**");
    expect(markdown).toContain("**Dee Example°:**");
    expect(markdown).toContain("**Carol Example°:**");
    expect(markdown).toContain("**Ben Example°:**");
    expect(markdown.match(/no person confirmed it/g)).toHaveLength(1);

    const everyNameConfirmed = [
        range("i1", "Speaker 5", 0, "Ada Example", { kind: "window" }),
        range("i2", "Speaker 2", 30, "Ben Example", { kind: "listen" }),
        range("i3", "Carol Example", 10, "Carol Example", { kind: "cli" }),
        range("i4", "Carol Example", 20, "Carol Example", { kind: "request", request: "r1" }),
    ];
    const off = meetingsConfigSchema.parse({ version: 8, global: { export: { markUnconfirmed: false } } });
    const confirmed = render({ items: everyNameConfirmed }).markdown;
    expect(confirmed).toBe(render({ items: everyNameConfirmed, settings: off }).markdown);
    expect(confirmed).not.toContain("°");
    expect(render({ settings: off }).markdown).not.toContain("°");
});

test("a name that a person took off a line is not suggested there under a name that was merged with it", () => {
    const at = "2026-11-02T15:00:00.000Z";
    const record = {
        ...base,
        items: [
            item({
                id: "i1",
                kind: "speaker-range",
                status: "rejected",
                label: "Speaker 2",
                fromSec: 30,
                toSec: 30,
                speaker: "Alice Example",
                decision: {
                    token: "t",
                    previous: { status: "suggested" },
                    actor: { kind: "listen" },
                    entry: { action: "reject" },
                },
            }),
            item({
                id: "i2",
                kind: "speaker-range",
                status: "suggested",
                label: "Speaker 2",
                fromSec: 30,
                toSec: 30,
                speaker: "Alicia Novak",
                confidence: 0.9,
            }),
        ],
    };
    const merges: PeopleMerge[] = [
        { token: "m1", people: [{ name: "Alice Example" }, { name: "Alicia Novak" }], name: "Alice", at },
    ];
    const corrected = correctTranscript({ record, transcript, config, format: "json", withSuggested: true, merges });
    const facts = lineSpeakerFacts(
        record,
        { fromSec: 0, toSec: 40 },
        meetingNamer(record, merges)
    )({ index: 3, label: "Speaker 2", startSec: 30 });

    const polished = speakerRows(record, transcript, { confirmed: "heard", nameOf: meetingNamer(record, merges) });

    expect(corrected.entries[3]?.suggestedSpeaker).toBeUndefined();
    expect(facts.suggested).toBeUndefined();
    expect(polished[3]?.name).toBeNull();
    expect(speakerRows(record, transcript, { confirmed: "heard" })[3]?.name).toBe("Alicia Novak");
});

test("a join takes no suggested name that a person took off its line", () => {
    const guess = item({
        id: "i2",
        kind: "speaker-range",
        status: "suggested",
        label: "Carol Example",
        fromSec: 20,
        toSec: 20,
        speaker: "Alice Example",
        confidence: 0.9,
    });
    const join = item({ id: "i3", kind: "join", atSec: 20, speaker: "Carol Example" });
    const refusal = item({
        id: "i1",
        kind: "speaker-range",
        status: "rejected",
        label: "Carol Example",
        fromSec: 20,
        toSec: 20,
        speaker: "Alice Example",
        decision: {
            token: "t",
            previous: { status: "suggested" },
            actor: { kind: "listen" },
            entry: { action: "reject" },
        },
    });
    const joined = (items: MeetingItem[]) =>
        correctionsOf({ ...base, items }, config, { withSuggested: true, format: "json" }).joins?.[0]?.speaker;

    expect(joined([guess, join])).toBe("Alice Example");
    expect(joined([refusal, guess, join])).toBe("Carol Example");
});
