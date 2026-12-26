import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { type DecisionActor, MeetingStore, meetingItemSchema } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import {
    insertVoiceSample,
    predictionPrints,
    readVoiceLibrary,
    type SampleId,
    sourceForVoicePrint,
    type VoicePrint,
    type VoiceSample,
} from "@genesiscz/utils/meetings/voice-library";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";
import type { JournalEntry } from "./decision-actions";
import { DecisionJournal } from "./decision-journal";
import { GUESS_LOST_NOTE } from "./lost-guesses";
import { SAMPLE_LOST_NOTE } from "./voice-confirms";
import { VOICE_PASS_HISTORY } from "./voice-readiness";
import { editVoice, followSamples, payOwedFollows, recheckVoiceConfirms } from "./voices";

let original: string;
beforeEach(() => {
    original = env.tools.getHome();
    env.testing.set("GENESIS_TOOLS_HOME", mkdtempSync(join(tmpdir(), "quality-")));
});
afterEach(() => env.testing.set("GENESIS_TOOLS_HOME", original));

function add(name: string, meeting: string, embedding: number[], extra: Partial<VoicePrint> = {}): SampleId {
    const print: VoicePrint = {
        meeting,
        embedding,
        sourceSha: meeting,
        seat: "mic",
        track: "source-mic",
        fromSec: 1,
        toSec: 3,
        confirmedAt: "2026-10-01",
        ...extra,
    };
    const result = insertVoiceSample({
        project: "orchard",
        owner: { name },
        model: "fixture",
        print,
        source: sourceForVoicePrint(print),
        origin: "enrol",
        acquiredBy: "manual",
    });
    if (result.status !== "added") {
        throw new Error("Fixture attachment was not added.");
    }
    return result.id;
}
async function quality() {
    const { learntVoices } = await import("./voice-quality");
    const { library, conflicts } = readVoiceLibrary();
    return learntVoices({ model: library.model, samples: library.samples, conflicts }, { outlierBelow: 0.5 });
}

test("P2 quality holds out the planted foreign voice and identifies its independent compatible neighbor without writing", async () => {
    for (const meeting of ["a", "b", "c"]) {
        add("Reed Example", meeting, [3, 0]);
    }
    const foreign = add("Reed Example", "d", [0, 8]);
    const neighbor = add("Vale Example", "e", [0, 1]);
    add("Fenn Example", "f", [0, 1], { track: "mic-raw" });
    add("Fenn Example", "g", [0, 1, 0]);
    const file = toolDataDir("meetings", "voice-library", "library.json");
    const bytes = readFileSync(file);
    const group = (await quality()).find((row) => row.owner.name === "Reed Example")!;
    expect(group.independent).toBe(4);
    expect(group.meanCosine).toBeCloseTo(Math.sqrt(10) / 4);
    expect(group.samples.filter((s) => s.outlier)).toEqual([
        expect.objectContaining({
            id: foreign,
            score: 0,
            neighbor: { id: neighbor, owner: { name: "Vale Example" }, score: 1 },
        }),
    ]);
    expect(readFileSync(file)).toEqual(bytes);
});

test("P2 quality marks overlap, zero centroids and absent compatible neighbors as insufficient evidence", async () => {
    add("Reed Example", "a", [1, 0]);
    add("Reed Example", "a", [1, 0], { fromSec: 2, toSec: 5 });
    add("Reed Example", "b", [-1, 0]);
    add("Reed Example", "c", [0, 0]);
    for (const [i, vector] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
    ].entries()) {
        add("Vale Example", `balanced-${i}`, vector, { track: "mic-raw" });
    }
    const rows = await quality();
    const reed = rows.find((r) => r.owner.name === "Reed Example")!;
    expect(reed.independent).toBe(2);
    expect(reed.samples.every((s) => s.score === null && s.neighbor === null && !s.outlier)).toBe(true);
    const vale = rows.find((r) => r.owner.name === "Vale Example")!;
    expect(vale.meanCosine).toBeNull();
    expect(vale.samples.map((sample) => sample.score)).toEqual([-1, -1, -1, -1]);
});

test("P2 correction receipts refuse occupied and rejected destinations, preserve IDs on Undo and block superseded Undo", async () => {
    const { correctVoiceSample } = await import("@genesiscz/utils/meetings/voice-library");
    const id = add("Reed Example", "source", [1, 0]);
    const move = { kind: "move" as const, id, to: { name: "Vale Example" }, token: "transfer" };
    const transfer = correctVoiceSample(move);
    expect(correctVoiceSample(move)).toEqual(transfer);
    const moved = readVoiceLibrary().library.samples[0]!;
    expect(moved).toMatchObject({ id, owner: move.to, origin: "enrol", acquiredBy: "manual" });
    const before = readFileSync(toolDataDir("meetings", "voice-library", "library.json"));
    expect(() => correctVoiceSample({ kind: "move", id, to: { name: "Reed Example" } })).toThrow("wrong-person");
    expect(readFileSync(toolDataDir("meetings", "voice-library", "library.json"))).toEqual(before);
    const undo = correctVoiceSample({ kind: "revert", correction: transfer.token });
    expect(readVoiceLibrary().library.samples[0]).toEqual(transfer.before[0]!);
    expect(readVoiceLibrary().library.rejected).toEqual([]);
    correctVoiceSample({ kind: "revert", correction: undo.token });
    expect(readVoiceLibrary().library.samples).toEqual([moved]);
    correctVoiceSample({ kind: "reject", id, reason: "bad-audio" });
    expect(() => correctVoiceSample({ kind: "revert", correction: transfer.token })).toThrow("Stale");
    expect(readVoiceLibrary().library.samples).toEqual([]);
});

test("T6 a human correction retires the dependent rival suggestion and leaves direct answers and other projects intact", async () => {
    const store = new MeetingStore();
    const start = "2026-10-02T08:00:00Z";
    const reed = "Reed Example";
    const vale = "Vale Example";
    const anchor = add(reed, "previous-a", [1, 0]);
    add(reed, "previous-b", [1, 0]);
    const suspect = add(reed, "previous-c", [0, 1]);
    const prediction = () => predictionPrints({ project: "orchard", scope: "project" }).samples;
    const stored = prediction();
    const row = (await quality())
        .find((group) => group.owner.name === reed)
        ?.samples.find((sample) => sample.id === suspect);
    expect(row).toMatchObject({ id: suspect, score: 0, outlier: true });
    expect(prediction()).toEqual(stored);
    expect(stored.map((sample) => sample.id)).toContain(suspect);

    const range = (id: string, fromSec: number, speaker: string, rival?: string) =>
        meetingItemSchema.parse({
            id,
            fromSec,
            toSec: fromSec + 5,
            speaker,
            kind: "speaker-range",
            status: "suggested",
            label: "Voice",
            suggestedAt: start,
            rules: [MeetingRule.VoiceEmbedding],
            ...(rival ? { evidence: { next: { person: rival } } } : {}),
        });
    const create = (project: string) =>
        store.create(
            {
                title: "Field notes",
                start,
                createdBy: "new",
                project,
                items: [range("i1", 0, vale, reed), range("i2", 10, reed), range("i3", 20, "Fenn Example")],
            },
            { command: "fixture", change: "three independently addressed lines" }
        );
    const future = await create("orchard");
    const other = await create("nursery");
    const journal = new DecisionJournal({ store, now: () => new Date(start) });
    const direct = await journal.apply({
        meeting: future.id,
        actor: { kind: "listen" },
        action: { kind: "confirm", items: ["i2"] },
    });
    const otherBefore = readFileSync(store.path(other.id));
    const futureBefore = store.read(future.id)!;
    const config = async () =>
        meetingsConfigSchema.parse({ global: { speakerLabels: { voice: { sampleScope: "project" } } } });
    const action = { kind: "reject", id: suspect, reason: "wrong-person", token: "wrong-binding" } as const;
    const preview = await editVoice({ store, config, action, preview: true });
    const affected = [{ meeting: future.id, item: "i1", fromSec: 0, toSec: 5 }];
    expect(preview).toMatchObject({ status: "preview", ids: [suspect], affected });
    expect(store.read(future.id)).toEqual(futureBefore);
    expect(prediction()).toEqual(stored);
    if (preview.status !== "preview") {
        throw new Error("Expected a persisted voice correction preview");
    }
    const applied = await editVoice({ store, config, action, planToken: preview.planToken });
    expect(applied).toMatchObject({ status: "applied", token: action.token, ids: [suspect], affected });
    const { VoiceRounds } = await import("./engine-jobs/voice-round");
    expect(new VoiceRounds().open()?.emptied).toEqual([future.id]);
    expect(await editVoice({ store, config, action })).toMatchObject({
        status: "applied",
        token: action.token,
        ids: [suspect],
        affected,
    });
    expect(readFileSync(store.path(other.id))).toEqual(otherBefore);
    expect(prediction()).toEqual(stored.filter((sample) => sample.id !== suspect));
    expect(prediction().map((sample) => sample.id)).toContain(anchor);
    const reopened = new MeetingStore();
    // The guess keeps its line until a run looks again: a meeting without saved voices gets no run by itself.
    expect(reopened.read(future.id)?.items).toEqual(
        futureBefore.items.map((item) =>
            item.id === "i1"
                ? { ...item, evidence: { ...item.evidence, reviewOnly: true, note: GUESS_LOST_NOTE } }
                : item
        )
    );
    expect(
        new DecisionJournal({ store: reopened }).read(future.id).map((entry) => [entry.token, entry.action.kind])
    ).toEqual([
        [action.token, "voice-correction"],
        [direct.entry!.token, "confirm"],
    ]);
    expect(readVoiceLibrary().library.receipts.filter((entry) => entry.kind === "correct")).toMatchObject([
        { token: action.token, before: [{ id: suspect }], after: [], impact: { affected } },
    ]);
    // A second correction leaves the open guess to the first one, whose Undo needs it as it is.
    const second = await editVoice({ store, config, action: { kind: "remove", ids: [anchor] }, preview: true });
    expect(second).toMatchObject({ status: "preview", affected: [] });
    // Its Undo gives the guess back, so that meeting needs no run for it any more.
    const undone = await editVoice({ store, config, action: { kind: "revert", correction: action.token } });
    expect(undone).toMatchObject({ status: "applied", restored: [future.id] });
    expect(store.read(future.id)?.items).toEqual(futureBefore.items);
    expect(new VoiceRounds().open()?.emptied).toBeUndefined();
});

describe("the guesses that a correction reaches", () => {
    const alice = "Alice Example";
    const config = async () => meetingsConfigSchema.parse({ meetings: { voices: { guessFrom: "enrolments" } } });

    /** A meeting with two guesses of Alice: one of the engine that checks each sample, and an older one. */
    async function guessed() {
        const store = new MeetingStore();
        const create = (title: string, items: object[] = []) =>
            store.create(
                {
                    title,
                    start: "2026-10-02T08:00:00Z",
                    createdBy: "new",
                    project: "orchard",
                    items: items.map((item) => meetingItemSchema.parse(item)),
                },
                { command: "fixture", change: title }
            );
        const range = (id: string, sec: number, evidence: object) => ({
            id,
            kind: "speaker-range",
            status: "suggested",
            label: "Room",
            fromSec: sec,
            toSec: sec,
            speaker: alice,
            confidence: 0.7,
            suggestedAt: "2026-10-02T09:00:00Z",
            rules: [MeetingRule.VoiceEmbedding],
            evidence: { transcriptLine: sec / 10, ...evidence },
        });
        const taught = await create("Kickoff");
        const checked = range("i1", 0, { band: "check" });
        const record = await create("Retro", [checked, range("i2", 10, {})]);
        const own = await create("Its own sample", [checked]);
        return { store, taught, record, own };
    }

    async function opens(store: MeetingStore, id: SampleId) {
        const action = { kind: "reject", id, reason: "wrong-person" } as const;
        const { affected } = z
            .object({ affected: z.array(z.object({ meeting: z.string(), item: z.string() })) })
            .parse(await editVoice({ store, config, action, preview: true }));
        return affected.map(({ meeting, item }) => [meeting, item]);
    }

    test("with every sample in use, a removal reaches the guesses of a meeting without a project", async () => {
        const { store, taught } = await guessed();
        const loose = await store.create(
            {
                title: "Loose",
                start: "2026-10-02T08:00:00Z",
                createdBy: "new",
                items: [
                    meetingItemSchema.parse({
                        id: "i1",
                        kind: "speaker-range",
                        status: "suggested",
                        label: "Room",
                        fromSec: 0,
                        toSec: 0,
                        speaker: alice,
                        confidence: 0.7,
                        suggestedAt: "2026-10-02T09:00:00Z",
                        rules: [MeetingRule.VoiceEmbedding],
                        evidence: { transcriptLine: 0, band: "check" },
                    }),
                ],
            },
            { command: "fixture", change: "Loose" }
        );
        const id = add(alice, taught.id, [1, 0]);
        const action = { kind: "reject", id, reason: "wrong-person" } as const;
        const reached = async (predictionScope: "all" | "project") =>
            z
                .object({ affected: z.array(z.object({ meeting: z.string() })) })
                .parse(
                    await editVoice({
                        store,
                        action,
                        preview: true,
                        config: async () =>
                            meetingsConfigSchema.parse({
                                global: { speakerLabels: { voice: { sampleScope: predictionScope } } },
                                meetings: { voices: { guessFrom: "enrolments" } },
                            }),
                    })
                )
                .affected.map(({ meeting }) => meeting);

        expect(await reached("all")).toContain(loose.id);
        expect(await reached("project")).not.toContain(loose.id);
    });

    test("a sample that supports no guess takes away only the guesses of the engine that checked nothing", async () => {
        const { store, taught, record, own } = await guessed();
        // Its recording is gone, so the engine counts it for nobody.
        const unusable = add(alice, "no-such-meeting", [1, 0]);
        const usable = add(alice, taught.id, [1, 0]);
        const ofOwn = add(alice, own.id, [1, 0]);
        const later = add(alice, taught.id, [1, 0], { fromSec: 5, toSec: 8, confirmedAt: "2099-01-01" });

        expect(await opens(store, unusable)).toEqual([[record.id, "i2"]]);
        expect(await opens(store, usable)).toEqual(
            [
                [record.id, "i1"],
                [record.id, "i2"],
                [own.id, "i1"],
            ].sort()
        );
        // A recording never compares its voices with its own samples.
        expect(await opens(store, ofOwn)).toEqual([
            [record.id, "i1"],
            [record.id, "i2"],
        ]);
        // The engine counted it at its last look, so a guess may have been checked against it.
        const { VoiceRounds } = await import("./engine-jobs/voice-round");
        const at = "2026-10-01T10:00:00Z";
        await new VoiceRounds().close({ since: at, last: at, meetings: {} }, [
            { id: unusable, owner: { name: alice } },
        ]);
        expect(await opens(store, unusable)).toContainEqual([record.id, "i1"]);
        expect(await opens(store, later)).toEqual([]);

        // It stopped counting before the next look. The guess is from before that, so it can still rest on the sample.
        await new VoiceRounds().close({ since: at, last: at, meetings: {} }, []);
        expect(await opens(store, unusable)).toContainEqual([record.id, "i1"]);
        // A run that compared the voices after that made the guess without it, and the other meeting had none.
        await store.update(record.id, { command: "suggest", change: VOICE_PASS_HISTORY }, () => {});
        const open = await opens(store, unusable);
        expect(open).not.toContainEqual([record.id, "i1"]);
        expect(open).toContainEqual([own.id, "i1"]);
        // It counts again, and then it does for every guess.
        await new VoiceRounds().close({ since: at, last: at, meetings: {} }, [
            { id: unusable, owner: { name: alice } },
        ]);
        expect(new VoiceRounds().read().stopped).toBeUndefined();
        expect(await opens(store, unusable)).toContainEqual([record.id, "i1"]);
    });

    test("a move takes nothing from the person who gains the sample", async () => {
        const { store, taught } = await guessed();
        const id = add("Bob Example", taught.id, [1, 0]);
        const action = { kind: "move", id, to: { name: alice } } as const;
        expect(await editVoice({ store, config, action, preview: true })).toMatchObject({ affected: [] });
    });
});

describe("names that an agent confirmed from the voice alone", () => {
    const reed = "Reed Example";
    const day = (n: number) => `2026-10-${String(n).padStart(2, "0")}T08:00:00Z`;
    const config = async () => meetingsConfigSchema.parse({});
    const reason = "wrong-person";
    const agent = { kind: "agent", harness: "claude", session: "fixture" } as const;

    /** Seven suggested lines of Reed; an agent confirms i1 to i6 on day 5 and a person i7. Only i1 rests on the voice alone. */
    async function confirmed() {
        const store = new MeetingStore();
        const wrong = add(reed, "previous-a", [1, 0], { confirmedAt: day(1) });
        const range = (id: string, fromSec: number, extra: object = {}) =>
            meetingItemSchema.parse({
                id,
                fromSec,
                toSec: fromSec,
                speaker: reed,
                confidence: 0.8,
                kind: "speaker-range",
                status: "suggested",
                label: "Voice",
                suggestedAt: day(2),
                rules: [MeetingRule.VoiceEmbedding],
                evidence: { labeler: "voice", reason: "named", transcriptLine: fromSec / 10, endSec: fromSec + 4 },
                ...extra,
            });
        const record = await store.create(
            {
                title: "Field notes",
                start: day(2),
                createdBy: "new",
                project: "orchard",
                items: [
                    range("i1", 0),
                    range("i2", 10),
                    range("i3", 20, { rules: [MeetingRule.VoiceEmbedding, MeetingRule.Channel] }),
                    range("i4", 30, { rules: [MeetingRule.Agent, MeetingRule.VoiceEmbedding] }),
                    range("i5", 40, { speaker: "Vale Example" }),
                    range("i6", 50, { speaker: "Fenn Example" }),
                    range("i7", 60),
                ],
                evidence: {
                    indicator: [
                        { tSec: 0, validUntilSec: 9, speaking: [] },
                        { tSec: 10, validUntilSec: 14, speaking: [reed] },
                        { tSec: 14, validUntilSec: 70, speaking: [] },
                    ],
                },
            },
            { command: "fixture", change: "seven lines" }
        );
        const journal = new DecisionJournal({ store, now: () => new Date(day(5)) });
        const confirm = (actor: DecisionActor, items: string[]) =>
            journal.apply({ meeting: record.id, actor, action: { kind: "confirm", items } });
        await confirm(agent, ["i1", "i2", "i3", "i4", "i5", "i6"]);
        await confirm({ kind: "cli" }, ["i7"]);
        const items = () => store.read(record.id)!.items;
        return {
            store,
            journal,
            record,
            wrong,
            items,
            open: () => items().filter((one) => one.status === "suggested"),
        };
    }

    test("a rejected sample opens the one that rests on it, the preview counts it and Undo confirms it again", async () => {
        const { store, record, wrong, items, open } = await confirmed();
        const before = items();
        const action = { kind: "reject", id: wrong, reason, token: "wrong-voice" } as const;
        const affected = [{ meeting: record.id, item: "i1", fromSec: 0, toSec: 0, confirmed: true }];

        expect(await editVoice({ store, config, action, preview: true })).toMatchObject({
            status: "preview",
            affected,
        });
        expect(items()).toEqual(before);
        expect(await editVoice({ store, config, action })).toMatchObject({ status: "applied", affected });
        expect(open()).toMatchObject([
            { id: "i1", speaker: reed, rules: [MeetingRule.VoiceEmbedding], evidence: { reviewOnly: true } },
        ]);
        expect(open()[0]).not.toHaveProperty("decision");

        await editVoice({ store, config, action: { kind: "revert", correction: "wrong-voice" } });
        expect(items()).toEqual(before);
    });

    test("an Undo that gets only one person's sample back leaves the other person's name open", async () => {
        const { store, record, items, open } = await confirmed();
        const before = items();
        const printOf = (meeting: string): VoicePrint => ({
            meeting,
            embedding: [1, 0],
            sourceSha: meeting,
            seat: "mic",
            track: "source-mic",
            fromSec: 1,
            toSec: 3,
            confirmedAt: day(1),
        });
        const sample = (id: SampleId, name: string, meeting: string): VoiceSample => ({
            ...printOf(meeting),
            id,
            project: "orchard",
            owner: { name },
            source: sourceForVoicePrint(printOf(meeting)),
            origin: "answer",
            acquiredBy: "live",
        });
        const entry = (action: JournalEntry["action"]): JournalEntry => ({
            token: action.kind === "revert" ? "the-undo" : "the-answer",
            at: day(6),
            meeting: "elsewhere",
            actor: { kind: "window" },
            action,
            decided: [],
            settled: [],
            skipped: [],
            changes: [],
            labels: [],
            corrections: [],
        });
        const removed = [sample("vs_reed", reed, "previous-c"), sample("vs_vale", "Vale Example", "previous-b")];
        const answered = entry({ kind: "answer", question: "i1", answer: reed });
        // A follow-up that fails stays owed, and a later one does it.
        const unreadable = async () => {
            throw new Error("fixture config unreadable");
        };
        await followSamples({ store, config: unreadable, entry: answered, removed, added: 0 });
        expect(open()).toEqual([]);
        await payOwedFollows({ store, config });
        expect(open().map((one) => one.id)).toEqual(["i1", "i5"]);

        const vale = { project: "orchard", person: "Vale Example", model: "fixture", id: removed[1]!.id };
        await followSamples({
            store,
            config,
            entry: entry({ kind: "revert", token: "the-answer" }),
            removed: [],
            added: 1,
            absent: [{ ...vale, before: printOf("previous-b"), after: printOf("previous-b") }],
        });

        expect(open().map((one) => one.id)).toEqual(["i5"]);
        expect(items()[0]).toEqual(before[0]!);
        expect(new DecisionJournal({ store }).read(record.id)[0]?.action.kind).toBe("revert");
    });

    test("the Undo of the answer that gave the sample opens them too, and undoing that Undo confirms them again", async () => {
        const { store, record, items, open } = await confirmed();
        // A guess of the engine in the same meeting, from after the answer.
        await store.update(record.id, { command: "fixture", change: "one guess" }, (draft) => {
            draft.items.push(
                meetingItemSchema.parse({
                    id: "i8",
                    kind: "speaker-range",
                    status: "suggested",
                    label: "Voice",
                    fromSec: 70,
                    toSec: 70,
                    speaker: "Vale Example",
                    candidates: ["Vale Example", reed],
                    rules: [MeetingRule.VoiceEmbedding],
                    evidence: { band: "check", transcriptLine: 7 },
                    suggestedAt: day(6),
                })
            );
        });
        const question = {
            id: "i1",
            kind: "question",
            status: "suggested",
            about: "speaker",
            question: "Who speaks?",
            choices: [reed, "Vale Example"],
            fromSec: 0,
            toSec: 0,
            decides: ["i2"],
            suggestedAt: day(1),
            rules: [],
        };
        const line = { kind: "speaker-range", status: "suggested", label: "Voice", fromSec: 0, toSec: 0, rules: [] };
        const asked = await store.create(
            {
                title: "Kickoff",
                start: day(1),
                createdBy: "new",
                project: "orchard",
                items: [question, { ...line, id: "i2", suggestedAt: day(1) }].map((item) =>
                    meetingItemSchema.parse(item)
                ),
            },
            { command: "fixture", change: "one question" }
        );
        const journal = new DecisionJournal({ store, now: () => new Date(day(1)) });
        const person = { kind: "window" } as const;
        const { entry } = await journal.apply({
            meeting: asked.id,
            actor: person,
            action: { kind: "answer", question: "i1", answer: reed },
        });
        const print: VoicePrint = {
            meeting: asked.id,
            embedding: [1, 0],
            sourceSha: "clip",
            seat: "mic",
            track: "source-mic",
            fromSec: 0,
            toSec: 4,
            question: "i1",
            confirmedAt: entry!.at,
        };
        const change = { project: "orchard", person: reed, model: "fixture", token: entry!.token, item: "i1" };
        expect(journal.publishBackfilledVoices(asked.id, [{ ...change, after: print }], false)).toMatchObject([
            { status: "added" },
        ]);
        const before = items();

        const undone = await journal.revert({ meeting: asked.id, token: entry!.token, actor: person });
        expect(open().map((one) => [one.id, one.evidence?.note])).toEqual([
            ["i1", SAMPLE_LOST_NOTE],
            ["i8", GUESS_LOST_NOTE],
        ]);
        expect(items()).toHaveLength(before.length);
        const { VoiceRounds } = await import("./engine-jobs/voice-round");
        expect(new VoiceRounds().open()?.emptied).toEqual([record.id]);

        await journal.revert({ meeting: asked.id, token: undone.entry!.token, actor: person });
        expect(items()).toEqual(before);
        expect(new VoiceRounds().open()?.emptied).toBeUndefined();

        // Another answer to the question takes the sample back as well.
        await journal.apply({
            meeting: asked.id,
            actor: person,
            action: { kind: "answer", question: "i1", answer: "Vale Example", replaces: entry!.token },
        });
        expect(open().map((one) => one.id)).toEqual(["i1", "i8"]);
    });

    test("the next guess run puts its own finding in the place of the opened name", async () => {
        const { store, wrong, open } = await confirmed();
        await editVoice({ store, config, action: { kind: "reject", id: wrong, reason } });
        const [stored] = open();
        const { ProposalReconciler } = await import("./engine/evidence/ProposalReconciler");
        const { GuardedAttribution } = await import("./engine/evidence/AttributionPolicy");
        const policy = new GuardedAttribution();
        policy.judge = (item) => item;
        const context = {
            speakers: { linesFor: () => [], isRoomDevice: () => false, ownerCeiling: () => undefined },
        } as unknown as Parameters<InstanceType<typeof ProposalReconciler>["reconcile"]>[2];
        const reconciler = new ProposalReconciler({ existing: [stored!], now: day(6) });
        const { id: _id, suggestedAt: _at, ...finding } = structuredClone(stored!);
        const vale = {
            ...finding,
            speaker: "Vale Example",
            confidence: 0.95,
            evidence: { labeler: "voice", reason: "named", transcriptLine: 0 },
        } as Parameters<typeof reconciler.reconcile>[0][number];
        reconciler.reconcile([vale], policy, context, { recheck: false, applyAbove: 0.9 });

        expect(reconciler.taken.map((item) => item.kind === "speaker-range" && item.speaker)).toEqual(["Vale Example"]);
    });

    test("a sample saved after the confirm, and a new name for the owner, open nothing", async () => {
        const { store, wrong, open } = await confirmed();
        const later = add(reed, "previous-b", [0, 1], { confirmedAt: day(8) });
        await editVoice({ store, config, action: { kind: "reject", id: later, reason } });
        expect(open()).toEqual([]);

        await editVoice({
            store,
            config,
            action: { kind: "rename", ids: [wrong], to: { name: "Reed B. Example" } },
        });
        expect(open()).toEqual([]);
    });

    test("voices recheck does the same for a correction made before this rule, once, with a backup and an Undo", async () => {
        const { store, journal, record, wrong, items, open } = await confirmed();
        const before = items();
        await editVoice({ store, config, action: { kind: "reject", id: wrong, reason, token: "old" } });
        // As the correction was before the rule: the name it opened is confirmed again.
        await store.update(record.id, { command: "fixture", change: "the old correction" }, (draft) => {
            draft.items = structuredClone(before);
        });
        const access = { store, config, actor: agent };

        const preview = await recheckVoiceConfirms(access);
        expect(preview).toMatchObject({
            status: "preview",
            samples: 1,
            affected: [{ item: "i1", confirmed: true }],
            people: [{ person: reed, ranges: 1, meetings: 1 }],
        });
        expect(items()).toEqual(before);
        await expect(recheckVoiceConfirms({ ...access, apply: true, planToken: "stale" })).rejects.toThrow("Stale");

        const applied = await recheckVoiceConfirms({ ...access, apply: true, planToken: preview.planToken });
        expect(open().map((one) => one.id)).toEqual(["i1"]);
        expect(existsSync(join(applied.backup!, "library.json"))).toBe(true);
        expect(SafeJSON.parse(readFileSync(join(applied.backup!, record.id, "meeting.json"), "utf8"))).toMatchObject({
            items: before.map(({ id, status }) => ({ id, status })),
        });
        expect(await recheckVoiceConfirms({ ...access, apply: true })).toMatchObject({ affected: [] });
        expect(journal.read(record.id).find((entry) => entry.token === applied.token)).toMatchObject({
            actor: { kind: "agent" },
            action: { kind: "voice-correction", reopened: ["i1"] },
        });

        const undo = { kind: "revert", correction: applied.token! } as const;
        expect(await editVoice({ store, config, action: undo })).toMatchObject({ restored: [record.id] });
        expect(items()).toEqual(before);
    });
});

test("X6 never shares a comparison between different model or channel evidence", async () => {
    const { readLearningSnapshot } = await import("./engine/learning/profile-view");
    const { compareCorrections } = await import("./engine/learning/correction-draft");
    const store = new MeetingStore();
    const project = "orchard";
    const name = "Orchid Example";
    const start = "2026-10-02T08:00:00Z";
    add(name, "early", [1, 0]);
    const { id: meeting } = await store.create(
        { title: "One voice", start, createdBy: "new", project },
        { command: "fixture", change: "meeting" }
    );
    const { support } = readLearningSnapshot({
        store,
        project,
        meeting,
        model: "fixture",
        policy: "current",
        owners: [{ name }],
        proofs: [],
    });
    const space = { seat: "mic", track: "source-mic", dimension: 2 };
    await store.update(meeting, { command: "fixture", change: "same prior digest" }, (record) => {
        record.items = [
            { ...support, space },
            { ...support, space, model: "another-model" },
            { ...support, space: { ...space, track: "mic-raw" } },
            { ...support, space, digest: "0".repeat(64) },
        ].map((learning, index) =>
            meetingItemSchema.parse({
                id: `i${index + 1}`,
                kind: "speaker-range",
                label: "Voice",
                fromSec: index * 4,
                toSec: index * 4 + 3,
                status: "suggested",
                speaker: name,
                suggestedAt: start,
                rules: [MeetingRule.VoiceEmbedding],
                evidence: { learning },
            })
        );
    });
    const preview = compareCorrections({ store, meeting });
    expect(preview.changes.map((change) => change.item)).toEqual(["i2", "i3"]);
    expect(preview.unavailable).toEqual(["i4"]);
});

test("X6 stale profile flags, private preparation, and an explicit current withdrawal through Undo", async () => {
    const { readLearningSnapshot } = await import("./engine/learning/profile-view");
    const { applyCorrectionDraft, compareCorrections, prepareCorrectionDraft } = await import(
        "./engine/learning/correction-draft"
    );
    const { MeetingsConfigStore } = await import("@genesiscz/utils/meetings/config");
    const { setConfigValue } = await import("./config-edit");
    const { MeetingVoiceJobs } = await import("./service/voice-jobs");
    const config = new MeetingsConfigStore();
    const setting = "global.speakerLabels.voice.prepareCorrectionDrafts";
    const store = new MeetingStore();
    const project = "orchard";
    const owner = "Orchid Example";
    const rival = "Fern Example";
    const start = "2026-10-02T08:00:00Z";
    add(owner, "before", [1, 0]);
    const record = await store.create(
        { title: "Field notes", start, createdBy: "new", project },
        { command: "fixture", change: "meeting" }
    );
    const meeting = record.id;
    const support = readLearningSnapshot({
        store,
        project,
        meeting,
        model: "fixture",
        policy: "current",
        owners: [{ name: owner }, { name: rival }],
        proofs: [],
    }).support;
    const inputs = { store, meeting };
    await store.update(meeting, { command: "fixture", change: "suggest" }, (current) => {
        current.items = ["i1", "i2"].map((id, index) =>
            meetingItemSchema.parse({
                id,
                kind: "speaker-range",
                label: "Voice",
                fromSec: 1 + 4 * index,
                toSec: 3 + 4 * index,
                status: "suggested",
                speaker: owner,
                suggestedAt: start,
                rules: [MeetingRule.VoiceEmbedding],
                evidence: { learning: support },
            })
        );
    });
    const journal = new DecisionJournal({ store });
    await journal.apply({ meeting, actor: { kind: "window" }, action: { kind: "confirm", items: ["i2"] } });
    const file = join(store.folder(meeting), "voice-correction-draft.json");
    const published = join(store.folder(meeting), "published.md");
    writeFileSync(published, "Preserve this line.");
    const before = readFileSync(store.path(meeting));
    expect(compareCorrections(inputs).changes).toEqual([]);
    add("Another Example", "unrelated", [0, 1]);
    expect(compareCorrections(inputs).changes).toEqual([]);
    add(rival, "new-rival", [0, 1]);
    expect(await prepareCorrectionDraft(inputs)).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    const preview = compareCorrections(inputs);
    expect(preview.changes).toEqual([{ item: "i1", before: owner, after: null, reason: "Voice support changed" }]);
    await setConfigValue(config, setting, true);
    const jobs = new MeetingVoiceJobs({ store, notify: () => {} });
    try {
        await jobs.discover(store.read(meeting)!, "answer-samples", "unrelated");
    } finally {
        jobs.stop();
    }
    const saved = readFileSync(file, "utf8");
    expect(saved).not.toContain("embedding");
    expect((await prepareCorrectionDraft(inputs))?.key).toBe(preview.key);
    expect(readFileSync(file, "utf8")).toEqual(saved);
    expect(readFileSync(store.path(meeting))).toEqual(before);
    const { Command } = await import("commander");
    const { registerVoicesCommand } = await import("../commands/voices");
    const { out } = await import("@genesiscz/utils/logger");
    const { spyOn } = await import("bun:test");
    const clients = await import("./service/client");
    const { actorOfCall } = await import("./service/decision-handlers");
    expect(actorOfCall({ caller: { role: "agent", protocol: 1 }, local: true }).kind).toBe("agent");
    const client = new clients.InProcessMeetingsClient({ hello: { role: "window", protocol: 1 } });
    const agent = new clients.InProcessMeetingsClient({ hello: { role: "agent", protocol: 1 } });
    const events: string[] = [];
    await client.subscribe({ meeting }, (event) => events.push(event.method));
    const connect = spyOn(clients, "withMeetingsClient").mockImplementation(async (use) => use(client));
    const printed = spyOn(out, "result").mockImplementation(() => {});
    try {
        const program = new Command().exitOverride();
        registerVoicesCommand(program);
        await program.parseAsync(["voices", "corrections", meeting, "--json"], { from: "user" });
        expect(printed.mock.calls[0]?.[0]).toContain(preview.key);
        expect(connect).toHaveBeenCalledTimes(1);
        expect(await agent.call("voices.corrections", { meeting })).toMatchObject({ key: preview.key, prepared: true });
        const request = { meeting, key: preview.key, item: "i1" };
        await expect(agent.call("voices.withdraw", request)).rejects.toMatchObject({ code: "wrong-actor" });
        await expect(client.call("voices.withdraw", { ...request, item: "i2" })).rejects.toThrow("Stale");
        expect(events).toEqual([]);
        expect(readFileSync(store.path(meeting))).toEqual(before);
        const withdraw = new Command().exitOverride();
        registerVoicesCommand(withdraw);
        await withdraw.parseAsync(
            ["voices", "corrections", meeting, "--item", "i1", "--apply", preview.key, "--json"],
            { from: "user" }
        );
        const entry = journal.read(meeting)[0]!;
        expect(entry).toMatchObject({ actor: { kind: "window" }, action: { kind: "reject", items: ["i1"] } });
        expect(printed.mock.calls[1]?.[0]).toContain(entry.token);
        await expect(client.call("voices.withdraw", request)).rejects.toThrow("Stale");
        await client.call("decision.revert", { meeting, token: entry.token });
        expect(events).toEqual(["decision.applied", "decision.reverted"]);
        expect(store.read(meeting)!.items.map((i) => i.status)).toEqual(["suggested", "confirmed"]);
    } finally {
        printed.mockRestore();
        connect.mockRestore();
        agent.close();
        client.close();
    }
    await expect(
        applyCorrectionDraft({
            ...inputs,
            key: preview.key,
            item: "i1",
            actor: { kind: "agent", harness: "fixture", session: null },
        })
    ).rejects.toThrow("person");
    const actor = { kind: "cli" as const };
    const apply = (key: string) => applyCorrectionDraft({ ...inputs, key, item: "i1", actor });
    add(rival, "another-rival", [1, 0]);
    await expect(apply(preview.key)).rejects.toThrow("Stale");
    const second = compareCorrections(inputs);
    expect(second.prepared).toBe(false);
    await store.update(meeting, { command: "fixture", change: "hand edit" }, (current) => {
        current.title = "Updated";
    });
    await expect(apply(second.key)).rejects.toThrow("Stale");
    await setConfigValue(config, setting, false);
    expect(await prepareCorrectionDraft(inputs)).toBeUndefined();
    expect(readFileSync(file, "utf8")).toEqual(saved);
    const current = compareCorrections(inputs);
    const library = readVoiceLibrary();
    const items = store.read(meeting)!.items;
    const applied = await apply(current.key);
    expect(store.read(meeting)!.items.map((i) => i.status)).toEqual(["rejected", "confirmed"]);
    await new DecisionJournal({ store: new MeetingStore() }).revert({ meeting, actor, token: applied.entry!.token });
    expect(store.read(meeting)!.items).toEqual(items);
    expect(readVoiceLibrary()).toEqual(library);
    expect(readFileSync(published, "utf8")).toBe("Preserve this line.");
});

// These are candidate observations. The current matcher exposes neither historical cutoffs nor an exact dependency graph.
interface LearningObservation {
    enrolled: Array<{ source: string; owner: string; decision: string }>;
    nextMatch: { target: string; printIds: string[] };
    invalidated: string[];
    historicalAliases: string[];
    archivedDocument: string;
    decisionHistory: string[];
}

function expectedLearning(): LearningObservation {
    return {
        enrolled: [{ source: "call-b/line-3", owner: "Vale Example", decision: "direct-3" }],
        nextMatch: { target: "call-e/line-2", printIds: [] },
        invalidated: ["call-c/line-4", "call-d/line-7"],
        historicalAliases: ["Vale Example"],
        archivedDocument: "Call A: speaker unknown\n",
        decisionHistory: ["original-claim", "retraction", "direct-3"],
    };
}

function learningDifferences(observation: LearningObservation): Array<keyof LearningObservation> {
    const expected = expectedLearning();
    return (Object.keys(expected) as Array<keyof LearningObservation>).filter(
        (field) => !isDeepStrictEqual(observation[field], expected[field])
    );
}

test("T6 future-policy detector accepts a verified clean enrollment and a safely abstaining future match", () => {
    const observed: LearningObservation = {
        enrolled: [{ source: "call-b/line-3", owner: "Vale Example", decision: "direct-3" }],
        nextMatch: { target: "call-e/line-2", printIds: [] },
        invalidated: ["call-c/line-4", "call-d/line-7"],
        historicalAliases: ["Vale Example"],
        archivedDocument: "Call A: speaker unknown\n",
        decisionHistory: ["original-claim", "retraction", "direct-3"],
    };
    expect(learningDifferences(observed)).toEqual([]);
});

test.each([
    [
        "a relayed label produces a learning receipt",
        {
            enrolled: [
                { source: "call-b/line-1", owner: "Vale Example", decision: "relay-1" },
                ...expectedLearning().enrolled,
            ],
        },
        "enrolled",
    ],
    [
        "a guest excluded by elimination produces a receipt",
        {
            enrolled: [
                { source: "call-b/line-2", owner: "Fenn Example", decision: "elimination" },
                ...expectedLearning().enrolled,
            ],
        },
        "enrolled",
    ],
    [
        "a withdrawn print votes through a cached match",
        { nextMatch: { target: "call-e/line-2", printIds: ["withdrawn-print"] } },
        "nextMatch",
    ],
    [
        "the only suggestion that used the withdrawn sample goes unreported",
        { invalidated: ["call-d/line-7"] },
        "invalidated",
    ],
    [
        "the first sample for a previously unsampled rival goes unreported",
        { invalidated: ["call-c/line-4"] },
        "invalidated",
    ],
    [
        "a later alias leaks into the historical run",
        { historicalAliases: ["Vale Example", "New alias"] },
        "historicalAliases",
    ],
    [
        "opening Call A overwrites its published result",
        { archivedDocument: "Call A: Vale Example\n" },
        "archivedDocument",
    ],
    ["retraction erases its original decision", { decisionHistory: ["retraction", "direct-3"] }, "decisionHistory"],
] satisfies Array<[string, Partial<LearningObservation>, keyof LearningObservation]>)(
    "T6 future-policy detector catches when %s",
    (_, corrupt, field) => {
        expect(learningDifferences({ ...expectedLearning(), ...corrupt })).toEqual([field]);
    }
);
