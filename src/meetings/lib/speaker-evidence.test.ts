import { describe, expect, test } from "bun:test";
import type { PeopleMerge } from "@genesiscz/utils/meetings/people-book";
import { meetingItemSchema, meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { type LineEvidence, SELF } from "@genesiscz/utils/transcribe/evidence";
import { SharedMicrophone, UNCLEAR_VOICE_MAX } from "./engine/evidence/SharedMicrophone";
import type { Hearing } from "./engine/input/RecordingObservations";
import {
    type EvidenceInput,
    evidenceItems,
    independentIndicatorLines,
    LineSpeakers,
    retireContradictedSeats,
    speakerEvidence,
} from "./speaker-evidence";
import { isolatedRoutes } from "./testing/public-drivers";

const dana = "Dana Example";
const eli = "Eli Example";
const start = "2026-11-01T12:00:00Z";
const applyAbove = 0.8;

function callLine(index: number, startSec: number): LineEvidence {
    return {
        index,
        startSec,
        endSec: startSec + 8,
        label: dana,
        text: "The call is open.",
        micShare: 0,
        energyMic: 0.1,
        winner: eli,
        speaking: { [eli]: 1 },
        liveName: eli,
    };
}

function scene(lines: LineEvidence[]): EvidenceInput {
    return {
        lines,
        record: meetingRecordSchema.parse({
            id: "speaker-evidence",
            title: "Planning",
            start,
            createdAt: start,
            createdBy: "new",
            participants: [{ name: dana, self: true }, { name: eli }],
        }),
        meeting: {
            sourceMeetingId: "planning",
            title: "Planning",
            start,
            participants: [],
            speakers: [{ name: eli, origin: "platform", speakerId: 1 }],
            folders: [],
            transcript: lines.map((line) => ({ startSec: line.startSec, speaker: line.label, text: line.text })),
        },
        evidence: { selfName: dana, segments: [], speaking: [], files: [] },
    };
}

function evaluate(input: EvidenceInput, threshold = applyAbove) {
    const evidence = speakerEvidence(input);
    return { evidence, items: evidenceItems(input).items, seeds: independentIndicatorLines(evidence, threshold) };
}

describe("per-line speaker evidence", () => {
    test("an indicator and live name on a call line seed at the apply threshold", () => {
        const { evidence, items, seeds } = evaluate(scene([callLine(7, 0)]));
        expect(evidence.labels[0]?.outcomes[0]).toMatchObject({
            kind: "finding",
            finding: {
                speaker: eli,
                confidence: applyAbove,
                rules: [MeetingRule.Channel, MeetingRule.SpeakingIndicator, MeetingRule.LiveName],
            },
        });
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({ speaker: eli, evidence: { channel: "system", lines: 1 } });
        expect([...seeds]).toEqual([[7, eli]]);
    });

    test("the same indicator line with both channels needs a listen and cannot seed", () => {
        const { evidence, items, seeds } = evaluate(scene([{ ...callLine(7, 0), micShare: 0.2 }]));
        expect(evidence.labels[0]?.outcomes[0]).toMatchObject({
            kind: "finding",
            finding: { speaker: eli, listen: true, confidence: applyAbove },
        });
        expect(items[0]).toMatchObject({ evidence: { listen: true } });
        expect(seeds.size).toBe(0);
    });

    test("a microphone echo is counted in the range and cannot seed", () => {
        const line = { ...callLine(0, 0), label: eli, micShare: 1, energyMic: 1, winner: SELF, echo: 0.8 };
        const { evidence, items, seeds } = evaluate(scene([line]), 0);
        expect(evidence.labels[0]?.outcomes[0]).toMatchObject({ kind: "finding", finding: { echo: true } });
        expect(items[0]).toMatchObject({ evidence: { echoLines: 1 } });
        expect(seeds.size).toBe(0);
    });

    test("two rows of one label in one second keep their own ranges and addresses", () => {
        const input = scene([callLine(7, 0), callLine(8, 0)]);
        expect(evidenceItems(input).items).toHaveLength(1);
        const items = evidenceItems({ ...input, ties: new Set([7, 8]) }).items;
        expect(items.map((item) => item.evidence?.transcriptLine)).toEqual([7, 8]);
    });

    test("a named indicator line below the apply threshold cannot seed", () => {
        const { evidence, seeds } = evaluate(scene([callLine(0, 0)]), 0.81);
        expect(evidence.labels[0]?.outcomes[0]).toMatchObject({
            kind: "finding",
            finding: { speaker: eli, confidence: 0.8 },
        });
        expect(seeds.size).toBe(0);
    });

    test("an indicator name rejected by full-line attendance cannot seed or make a range", () => {
        const input = scene([callLine(0, 0)]);
        input.presence = [{ name: eli, fromSec: 0, toSec: 3 }];
        const { evidence, items, seeds } = evaluate(input);
        expect(evidence.labels[0]?.outcomes[0]).toMatchObject({ kind: "none", reason: "ineligible-speaker" });
        expect(items).toEqual([]);
        expect(seeds.size).toBe(0);
    });

    test("a swap produces items first and no second finding for its lines", () => {
        // Two swapped windows bridge an empty window after a normal one. One line contradicts its swapped label.
        const lines = Array.from({ length: 90 }, (_, index) => {
            const selfLabel = index % 2 === 0;
            const mic = selfLabel === index < 30 ? 1 : 0;
            return {
                ...callLine(index, index * 10 + (index >= 60 ? 300 : 0)),
                label: selfLabel ? dana : eli,
                micShare: index === 36 ? 1 : mic,
                energyMic: mic,
                winner: mic ? SELF : eli,
                speaking: {},
                liveName: undefined,
            };
        });
        const { evidence, items, seeds } = evaluate(scene(lines));
        expect(evidence.swaps).toHaveLength(1);
        expect(evidence.swaps[0]).toMatchObject({ fromSec: 300, toSec: 1190, skipped: [360] });
        const swapped = evidence.labels.flatMap(({ outcomes }) => outcomes.filter(({ line }) => line.startSec >= 300));
        expect(swapped).toHaveLength(60);
        for (const outcome of swapped) {
            expect(outcome).toMatchObject({
                kind: "none",
                reason: outcome.line.index === 36 ? "swap-skipped" : "in-swap",
            });
        }
        expect(evidence.swapItems).toHaveLength(59);
        expect(items.slice(0, 59)).toEqual(evidence.swapItems);
        expect(seeds.size).toBe(0);

        const timed = scene(lines);
        timed.record.seats = {
            room: [
                { name: dana, fromSec: 0, toSec: 305 },
                { name: "Finch Example", fromSec: 305 },
            ],
            remote: [{ name: eli, fromSec: 0, toSec: 305 }],
        };
        const bounded = evaluate(timed).evidence;
        expect(bounded.swaps).toHaveLength(1);
        expect(bounded.swapItems.some((item) => item.kind === "speaker-range" && item.fromSec === 300)).toBe(false);
        expect(bounded.swapItems.some((item) => item.kind === "speaker-range" && item.fromSec === 310)).toBe(false);
    });

    test("equal adjacent findings group, and a 200 second gap starts another range", () => {
        const { items, seeds } = evaluate(scene([callLine(0, 0), callLine(1, 10), callLine(2, 210)]));
        expect(items).toHaveLength(2);
        expect(items[0]).toMatchObject({ speaker: eli, fromSec: 0, toSec: 10, evidence: { lines: 2, endSec: 18 } });
        expect(items[1]).toMatchObject({ speaker: eli, fromSec: 210, toSec: 210, evidence: { lines: 1, endSec: 218 } });
        expect([...seeds]).toEqual([
            [0, eli],
            [1, eli],
            [2, eli],
        ]);
    });

    test("a direct voice item and a line with no finding each close the preceding range", () => {
        const input = scene([
            callLine(0, 0),
            callLine(1, 10),
            callLine(2, 20),
            { ...callLine(3, 30), winner: undefined },
            callLine(4, 40),
        ]);
        input.voiceMatches = {
            "1": { person: eli, quality: "matched", reason: "matched", model: "fixture", candidates: [] },
        };
        const { evidence, items, seeds } = evaluate(input);
        expect(evidence.labels[0]?.outcomes.map(({ kind }) => kind)).toEqual([
            "finding",
            "direct",
            "finding",
            "none",
            "finding",
        ]);
        expect(
            items.filter((item) => item.kind === "speaker-range").map(({ fromSec, toSec }) => [fromSec, toSec])
        ).toEqual([
            [0, 0],
            [10, 10],
            [20, 20],
            [40, 40],
        ]);
        expect(items[1]).toMatchObject({ rules: [MeetingRule.VoiceEmbedding] });
        expect([...seeds.keys()]).toEqual([0, 2, 4]);

        const confirmed = {
            id: "i1",
            kind: "speaker-range",
            label: "Overlapping label",
            status: "confirmed",
            fromSec: 0,
            toSec: 20,
            speaker: eli,
            rules: [],
            suggestedAt: start,
        } as const;
        input.items = [{ ...confirmed, rules: [] }];
        expect(evaluate(input).evidence.labels[0]?.outcomes[1]?.kind).toBe("direct");
        input.items = [{ ...confirmed, rules: [], label: dana }];
        expect(evaluate(input).evidence.labels[0]?.outcomes[1]?.kind).not.toBe("direct");
    });

    test("a seat name the calibrated share no longer supports is set aside; with seat.retire contradicted only when the line names someone else", () => {
        const seatRecord = (others: unknown[] = []) =>
            meetingRecordSchema.parse({
                id: "2026-11-01_12-00-planning",
                title: "Planning",
                start,
                createdAt: start,
                createdBy: "new",
                items: [
                    {
                        kind: "speaker-range",
                        id: "i1",
                        status: "suggested",
                        label: dana,
                        fromSec: 10,
                        toSec: 10,
                        speaker: eli,
                        confidence: 0.95,
                        rules: [MeetingRule.Attendance],
                        suggestedAt: start,
                        evidence: { labeler: "seat", reason: "seat-of-one", seat: "mic", transcriptLine: 0 },
                    },
                    ...others,
                ],
            });
        const quiet = (energyMic: number): LineEvidence => ({
            ...callLine(0, 10),
            energyMic,
            speaking: {},
            liveName: undefined,
        });
        const statusAfter = (options: {
            mode?: "calibration" | "contradicted";
            line: LineEvidence;
            others?: unknown[];
        }) => {
            const record = seatRecord(options.others);
            retireContradictedSeats({ record, lines: [options.line], ...(options.mode ? { mode: options.mode } : {}) });
            return [record.items[0]?.status, record.items[0]?.evidence?.retired];
        };

        expect(statusAfter({ line: quiet(0.2) })).toEqual(["rejected", "calibrated-seat"]);
        expect(statusAfter({ mode: "contradicted", line: quiet(0.2) })).toEqual(["suggested", undefined]);
        // The speaking indicator shows someone else, or another range names someone else: the name goes in both modes.
        expect(statusAfter({ mode: "contradicted", line: { ...quiet(0.2), speaking: { [dana]: 1 } } })).toEqual([
            "rejected",
            "calibrated-seat",
        ]);
        const other = {
            kind: "speaker-range",
            id: "i2",
            status: "suggested",
            label: dana,
            fromSec: 10,
            toSec: 10,
            speaker: dana,
            confidence: 0.5,
            rules: [MeetingRule.Agent],
            suggestedAt: start,
        };
        expect(statusAfter({ mode: "contradicted", line: quiet(0.2), others: [other] })).toEqual([
            "rejected",
            "calibrated-seat",
        ]);
        // Negative control: a share that still supports the seat retires nothing in either mode.
        expect(statusAfter({ line: quiet(0.9) })).toEqual(["suggested", undefined]);

        // A share that only leans to the seat keeps the name at the share, unless a voice agreed with the seat.
        const confidenceAfter = (evidence: Record<string, unknown> = {}) => {
            const record = seatRecord();
            const [seat] = record.items;
            seat!.evidence = { ...seat!.evidence, ...evidence };
            retireContradictedSeats({ record, lines: [quiet(0.55)] });
            return [seat?.status, seat?.confidence];
        };
        expect(confidenceAfter()).toEqual(["suggested", 0.55]);
        expect(confidenceAfter({ agreeing: { voice: 0.8 } })).toEqual(["suggested", 0.95]);
    });
});

test("a zero threshold keeps a disputed indicator out of the anchors and two observations of it are one event", () => {
    const ordinary = evaluate(scene([callLine(7, 0)]), 0);
    expect([...ordinary.seeds]).toEqual([[7, eli]]);
    const disputed = evaluate(scene([{ ...callLine(7, 0), micShare: 0.2 }]), 0);
    expect([...disputed.seeds]).toEqual([]);
    // The future evidence report must preserve the identity of the event that
    // a caption and a tile describe. This is a corruption control on reports.
    const platform = { source: "platform", event: "call-7", at: 0, person: eli };
    const views = [
        { ...platform, view: "tile" },
        { ...platform, view: "caption" },
    ];
    const independent = new Set(views.map((v) => [v.source, v.event, v.at].join("/")));
    const inflated = (claimed: number) => claimed > independent.size;
    expect(inflated(views.length)).toBe(true);
    expect(inflated(ordinary.seeds.size)).toBe(false);
});

test("the private publication comparison detects a wrong reader, silent policy and unearned confirmation", async () => {
    using _offline = isolatedRoutes();
    const { publicationPolicyExperiment } = await import("../../../scripts/benchmarks/meetings/publication-policy");
    const result = await publicationPolicyExperiment();

    expect(result.controls.wrongReader).toMatchObject({ falsePlainNames: 1, readerDisagreements: 1 });
    expect(result.controls.silent.omissions).toBe(3);
    expect(result.controls.promoted.refusedPromotions).toBe(1);
    expect(result.guarded).toMatchObject({ targets: 6, falsePlainNames: 0, omissions: 1, unresolvedTargets: 3 });
    expect(result.x5).toMatchObject({
        targets: 6,
        falsePlainNames: 0,
        omissions: 0,
        refusedPromotions: 0,
        unresolvedTargets: 3,
        unresolvedOwnerRisk: 2,
    });
    expect(result.cases.find(({ id }) => id === "clean-seat")).toMatchObject({
        authority: "supported",
        guarded: { display: { transcript: { kind: "plain", name: "Alex Elm" } } },
        x5: { confirmation: "pending", ranking: 0.95, reuse: "disabled" },
    });
    expect(result.cases.find(({ id }) => id === "missing-energy")).toMatchObject({ authority: "provisional" });
    expect(result.cases.find(({ id }) => id === "sparse-indicator")).toMatchObject({
        signal: { legacy: "named", guarded: "unsampled-present" },
        authority: "unresolved",
    });
    expect(result.cases.find(({ id }) => id === "review-only")).toMatchObject({
        authority: "provisional",
        x5: { confirmation: "pending", ranking: 0.95, display: { transcript: { kind: "caveated" } } },
    });
});

describe("several voices at a microphone without seats", () => {
    const flo = "Flo Example";
    const own = (index: number, group: string, extra: Partial<Hearing> = {}): Hearing => ({
        index,
        fromSec: index * 10,
        toSec: index * 10 + 8,
        side: "mic",
        verified: true,
        kind: "single",
        digest: "d",
        samples: 1,
        group,
        main: { group, share: 1, seconds: 8 },
        share: 0.4,
        seconds: 80,
        ...extra,
    });
    /** Two guests speak ten lines each, and a third voice two lines. */
    const hearings = [
        ...Array.from({ length: 20 }, (_, index) => own(index, index % 2 ? "guest-one" : "guest-two")),
        own(20, "brief"),
        own(21, "brief"),
    ];
    const groups = [
        { group: "guest-one", seconds: 80 },
        { group: "guest-two", seconds: 80 },
        { group: "brief", seconds: 16 },
    ];
    const lines = hearings.map(
        ({ index, fromSec, toSec }): LineEvidence => ({
            index,
            startSec: fromSec,
            endSec: toSec,
            label: eli,
            text: "A sentence.",
            micShare: 0.9,
            energyMic: 0.9,
            winner: SELF,
            speaking: {},
        })
    );
    const said = (id: string, speaker: string, fromSec: number, toSec = fromSec) => ({
        id,
        kind: "speaker-range",
        status: "confirmed",
        label: eli,
        speaker,
        fromSec,
        toSec,
        confidence: 1,
        rules: [MeetingRule.User],
        suggestedAt: start,
    });
    const heardBy = (
        items: unknown[],
        rows = hearings,
        transcript = lines,
        voices: Parameters<typeof SharedMicrophone.of>[0]["groups"] = groups
    ) => {
        const record = meetingRecordSchema.parse({ ...scene(transcript).record, items });
        const microphone = SharedMicrophone.of({ record, hearings: rows, groups: voices, transcript, selfName: dana });
        return { record, microphone };
    };

    test("an answer makes a voice the owner's however short it is, and no answer leaves a short voice alone", () => {
        const { microphone } = heardBy([said("i1", dana, 200)]);
        expect(microphone?.at(20)).toMatchObject({ voice: "owner" });
        expect(microphone?.excludesOwner(21)).toBe(false);
        expect(microphone?.voices.get("brief")).toMatchObject({ voice: "owner", name: { person: dana } });
        expect(microphone?.at(0)?.voice).toBe("other");
        expect(heardBy([]).microphone?.at(20)?.voice).toBe("unknown");
    });

    test("a short voice that is far from the owner's own one, and not far enough for a stranger, is only maybe the owner", () => {
        const rows = [own(0, "self"), own(1, "self"), own(2, "second"), own(3, "second"), own(4, "second")];
        const transcript = lines.slice(0, 5);
        const at = (owner: number, items: unknown[] = []) => {
            const record = meetingRecordSchema.parse({ ...scene(transcript).record, items });
            return SharedMicrophone.of({
                record,
                hearings: rows,
                groups: [
                    { group: "self", seconds: 60, owner: 0.77 },
                    { group: "second", seconds: 80, owner },
                ],
                transcript,
                selfName: dana,
            });
        };

        const doubt = at(0.47);
        expect(doubt?.at(0)).toEqual({ voice: "owner", group: "self" });
        expect(doubt?.at(2)).toEqual({ voice: "unclear", group: "second" });
        expect(doubt?.voices.get("second")).toEqual({ voice: "unknown" });
        expect(doubt?.unnamed).toMatchObject([{ group: "second", ownerKnown: true, maybeOwner: true }]);
        // The owner's name stays a guess there, never a certain one.
        const input = scene(transcript);
        const speakers = new LineSpeakers({ ...input, selfName: dana, microphone: doubt });
        expect(speakers.ownerCeiling({ fromSec: 20, toSec: 20, label: eli, speaker: dana })).toBe(UNCLEAR_VOICE_MAX);

        expect(at(0.6)).toBeUndefined();
        expect(at(0.3)?.at(2)).toEqual({ voice: "other", group: "second" });
        expect(at(0.3)?.unnamed[0]).not.toHaveProperty("maybeOwner");
        // One answer decides it.
        expect(at(0.47, [said("i1", dana, 20)])?.at(3)).toMatchObject({ voice: "owner", group: "second" });
        expect(at(0.47, [said("i1", flo, 20)])?.at(3)).toMatchObject({ voice: "other", named: { person: flo } });
    });

    test("a voice that a person said is not the owner takes no owner's name from a line confirmed before", () => {
        const none = {
            id: "i2",
            kind: "question",
            status: "confirmed",
            about: "speaker",
            fromSec: 200,
            toSec: 218,
            question: "Who is it?",
            choices: [dana],
            decides: [],
            answer: "none of these",
            decidedAt: start,
            suggestedAt: start,
            rules: [MeetingRule.User],
            evidence: { voiceGroup: "brief", witnesses: { state: "voice-only", people: "voices" } },
        };

        expect(heardBy([said("i1", dana, 200)]).microphone?.voices.get("brief")?.name?.person).toBe(dana);
        const refused = heardBy([said("i1", dana, 200), none]).microphone;
        expect(refused?.voices.get("brief")?.name?.person).not.toBe(dana);
        expect(refused?.voices.get("brief")?.voice).not.toBe("owner");
    });

    test("a short answered owner voice leaves no other voice to be the owner by elimination", () => {
        const { microphone } = heardBy([said("i1", dana, 200), said("i2", eli, 0)]);
        expect(microphone?.voices.get("brief")?.voice).toBe("owner");
        expect(microphone?.voices.get("guest-one")?.voice).toBe("other");
        expect(microphone?.at(1)?.voice).toBe("other");
    });

    test("a short answered owner voice does not take the owner's name from the voice that his samples match", () => {
        const near = [{ ...groups[0]!, owner: 0.9 }, { ...groups[1]!, owner: 0.1 }, groups[2]!];
        const { microphone } = heardBy([said("i1", dana, 200)], hearings, lines, near);
        expect(["brief", "guest-one"].map((voice) => microphone?.voices.get(voice)?.voice)).toEqual(["owner", "owner"]);
        expect(microphone?.voices.get("guest-two")?.voice).toBe("other");
    });

    test("one answer that names many lines of a voice counts once for how sure the voice is", () => {
        // One act names all ten lines of the voice, a second one agrees and a third one does not.
        const { microphone } = heardBy([said("i1", eli, 0, 190), said("i2", eli, 0), said("i3", flo, 20)]);
        expect(microphone?.voices.get("guest-two")?.name).toMatchObject({ person: eli, confidence: 3 / 5 });
    });

    test("a line that its voice names still asks for a listen when the two channels disagree", () => {
        const disputed = lines.map((line) => (line.index === 2 ? { ...line, micShare: 0.3 } : line));
        const { record, microphone } = heardBy([said("i1", eli, 0)], hearings, disputed);
        const input = { ...scene(disputed), record };
        const speakers = new LineSpeakers({ ...input, selfName: dana, microphone });
        const found = speakerEvidence({ ...input, speakers }).labels[0]!.outcomes;
        expect(speakers.eligibility.get(2)?.channel.side).toBe("mixed");
        expect(found[2]).toMatchObject({ finding: { speaker: eli, listen: true, conflict: true } });
        expect(found[4]).toMatchObject({ finding: { speaker: eli } });
        expect(found[4]).not.toHaveProperty("finding.listen");
    });
});

test("a voice saved under a merged name names the person of the meeting, and nobody else's voice does", () => {
    const alias = "Elias Sample";
    const voice = (person: string) => ({
        person,
        quality: "matched" as const,
        reason: "matched" as const,
        model: "fixture",
        candidates: [],
    });
    const run = (person: string, how: "line" | "matches") => {
        const line = { ...callLine(0, 0), ...(how === "line" ? { voice: voice(person) } : {}) };
        const input = scene([line]);
        const merges: PeopleMerge[] = [{ token: "m1", people: [{ name: eli }, { name: alias }], name: eli, at: start }];
        const speakers = new LineSpeakers({
            ...input,
            selfName: dana,
            heard: new Map([
                [alias, [0]],
                [person, [0]],
            ]),
            merges,
        });
        return speakerEvidence({
            ...input,
            speakers,
            ...(how === "matches" ? { voiceMatches: { "0": voice(person) } } : {}),
        }).labels[0]!.outcomes[0];
    };
    expect(run(alias, "line")).toMatchObject({ finding: { speaker: eli, rules: [MeetingRule.Voice] } });
    expect(run(alias, "matches")).toMatchObject({ kind: "direct", item: { speaker: eli } });
    const other = run("Flo Example", "matches");
    expect(other).not.toMatchObject({ item: { speaker: eli } });
});

test("a person whom only a line's own voice match names stays a candidate on that line", () => {
    const flo = "Flo Example";
    const line = {
        ...callLine(0, 0),
        voice: { person: flo, quality: "matched" as const, reason: "matched", model: "fixture", candidates: [] },
    };
    const presence = [dana, eli].map((name) => ({ name, fromSec: 0, toSec: 1200 }));
    const speakers = new LineSpeakers({ ...scene([line]), selfName: dana, presence });
    expect(speakers.eligibility.get(0)?.choices).toContain(flo);
});

test("somebody whom only a voice shows is a candidate around that voice, and is not who the mute list leaves over", () => {
    const flo = "Flo Example";
    const quiet = (index: number, startSec: number) => ({
        ...callLine(index, startSec),
        label: "Speaker 1",
        speaking: {},
        liveName: undefined,
        winner: undefined,
        muted: [eli],
        present: [dana, eli],
    });
    const input = scene([quiet(0, 0), quiet(1, 100), quiet(2, 1000)]);
    const presence = [dana, eli].map((name) => ({ name, fromSec: 0, toSec: 1200 }));
    const heard = new Map([[flo, [1]]]);
    const known = new LineSpeakers({ ...input, selfName: dana, presence, heard });
    expect(known.eligibility.get(1)?.choices).toEqual([flo]);
    expect(known.eligibility.get(2)?.choices).not.toContain(flo);
    const evidence = speakerEvidence({ ...input, speakers: known });
    expect(evidence.labels.flatMap((label) => label.outcomes)).not.toContainEqual(
        expect.objectContaining({ finding: expect.objectContaining({ speaker: flo }) })
    );
    // Nothing says who was there, or the voices have no names yet: the voice stays a candidate on each line.
    const guessed = (options: Partial<ConstructorParameters<typeof LineSpeakers>[0]>) => {
        const record = structuredClone(input.record);
        record.items.push(
            meetingItemSchema.parse({
                id: "i1",
                kind: "speaker-range",
                label: "Speaker 1",
                fromSec: 100,
                toSec: 108,
                speaker: flo,
                status: "suggested",
                rules: [MeetingRule.Voice],
                evidence: { labeler: "voice", transcriptLine: 1 },
                suggestedAt: start,
            })
        );
        return new LineSpeakers({ ...input, record, selfName: dana, ...options }).eligibility.get(2)?.choices;
    };
    expect(guessed({ presence })).not.toContain(flo);
    expect(guessed({ presence, heard: "unnamed" })).toContain(flo);
    expect(guessed({})).toContain(flo);
    expect(guessed({ presence: presence.slice(0, 1) })).toContain(flo);
});
