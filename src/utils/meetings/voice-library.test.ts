import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { withPathArbitrationSync } from "@genesiscz/utils/process/path-arbitration";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { meetingsConfigSchema } from "./config";
import { PeopleBook } from "./people-book";
import { JOIN_PART_FILE, JOINED_RECORD_VERSION, MeetingStore } from "./record";
import type { ConfirmedSampleInput, LibraryV2, VoiceOwner } from "./voice-library";
import { addVoicePrint, readVoiceStore, removeVoicePrint, type VoicePrint, voicePrintSchema } from "./voice-store";

let restoreHome: string;
beforeEach(() => {
    restoreHome = env.tools.getHome();
    env.testing.set("GENESIS_TOOLS_HOME", mkdtempSync(join(tmpdir(), "voice-library-")));
});
afterEach(() => env.testing.set("GENESIS_TOOLS_HOME", restoreHome));

const model = "fixture-model";
const first = { name: "River Example", email: "river.one@example.test" };
const second = { name: first.name, email: "river.two@example.test" };
const libraryPath = () => toolDataDir("meetings", "voice-library", "library.json");
const persisted = (): LibraryV2 => SafeJSON.parse(readFileSync(libraryPath(), "utf8"), { strict: true });
const library = () => import("./voice-library");

function print(n: number): VoicePrint {
    return {
        meeting: `fixture-meeting-${n % 3}`,
        sourceSha: `digest-${n % 3}`,
        seat: n % 2 ? "call" : "mic",
        track: n % 2 ? "system" : "source-mic",
        fromSec: n,
        toSec: n + 1.25,
        embedding: [-0.125 - n * 0.03125, 0, n + 0.125],
        confirmedAt: "2026-10-10T14:00:00Z",
        ...(n % 2 ? { question: `i${n}` } : {}),
    };
}

function legacy(project: string, samples: VoicePrint[], owner: VoiceOwner = { name: first.name }, voiceModel = model) {
    const dir = toolDataDir("meetings", "voices");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${project}.json`);
    const document = {
        version: 1,
        model: voiceModel,
        people: { [owner.name]: { ...(owner.email ? { email: owner.email } : {}), samples } },
    };
    const bytes = `${SafeJSON.stringify(document, null, 2)}\n`;
    atomicWriteFileSync(file, bytes);
    return { file, bytes };
}

test("listing and planning preserve all source bytes; a write imports every attachment once, including the 87-row store", async () => {
    const prints = Array.from({ length: 87 }, (_, i) => print(i === 86 ? 3 : i));
    const fixtures = [
        { project: "garden", owner: { name: first.name }, prints },
        { project: "library", owner: first, prints: [print(2)] },
        { project: "demo-app.v1", owner: second, prints: [print(4), print(4)] },
    ];
    const sources = fixtures.map((f) => legacy(f.project, f.prints, f.owner));
    sources.push(legacy("aaa-empty", [], first, "unused-model"));
    const inventory = () => readdirSync(toolDataDir("meetings"), { recursive: true }).sort();
    const files = inventory();
    const { readVoiceLibrary, upgradeVoiceLibrary, voicesIn } = await library();
    const view = readVoiceLibrary();
    expect(view.conflicts).toEqual([]);
    const list = voicesIn(view, { kind: "all" }).flatMap((r) => r.samples);
    expect(list).toHaveLength(90);
    expect(list.every((s) => !("embedding" in s) && s.origin === "legacy" && s.acquiredBy === "migration")).toBe(true);
    expect(upgradeVoiceLibrary({ dryRun: true })).toEqual({ revision: 0, imported: 90, changed: true });
    expect(inventory()).toEqual(files);
    for (const f of sources) {
        expect(readFileSync(f.file, "utf8")).toBe(f.bytes);
    }

    addVoicePrint("another", "Avery Example", print(100), model);
    const disk = persisted();
    expect(disk.model).toBe(model);
    expect(disk.samples).toHaveLength(91);
    expect(new Set(disk.samples.map((s) => s.id)).size).toBe(91);
    expect(disk.imports.map((m) => [m.project, m.rows.length])).toEqual([
        ["aaa-empty", 0],
        ["demo-app.v1", 2],
        ["garden", 87],
        ["library", 1],
    ]);
    for (const f of fixtures) {
        const rows = disk.samples.filter((s) => s.project === f.project);
        expect(rows.map((s) => [s.owner, voicePrintSchema.parse(s)])).toEqual(f.prints.map((p) => [f.owner, p]));
        expect(rows.map((s) => s.id)).toEqual(list.filter((s) => s.project === f.project).map((s) => s.id));
        expect(readVoiceStore(f.project)).toEqual({
            version: 1,
            model,
            people: { [first.name]: { samples: f.prints } },
        });
    }
    expect(readVoiceLibrary().library).toEqual(disk);
    const bytes = readFileSync(libraryPath());
    expect(
        upgradeVoiceLibrary({
            publish: () => {
                throw new Error("unexpected second publish");
            },
        })
    ).toEqual({ changed: false, imported: 0, revision: disk.revision });
    expect(readFileSync(libraryPath())).toEqual(bytes);
    for (const f of sources) {
        expect(readFileSync(f.file, "utf8")).toBe(f.bytes);
    }
});

test("colliding IDs compare the whole original tuple and keep distinct identical occurrences across reorder and removal", async () => {
    const a = print(1),
        b = { ...a, embedding: [1, 0] };
    legacy("garden", [b, a, a]);
    const { readVoiceLibrary, upgradeVoiceLibrary } = await library();
    const options = { idDigest: () => "123" };
    const before = readVoiceLibrary(options).library.samples;
    const ids = before.map((s) => s.id);
    expect(ids).toContain("vs_123");
    expect(new Set(ids).size).toBe(3);
    legacy("garden", [a, a, b]);
    expect(readVoiceLibrary(options).library.samples.map((s) => s.id)).toEqual([ids[1], ids[2], ids[0]]);
    upgradeVoiceLibrary(options);
    expect(persisted().imports[0]!.rows.map((r) => r.occurrence)).toEqual([0, 1, 0]);
    const duplicated = readFileSync(libraryPath());
    expect(() => addVoicePrint("garden", first.name, a, model)).toThrow("attachment conflict");
    expect(readFileSync(libraryPath())).toEqual(duplicated);
    expect(removeVoicePrint("garden", first.name)).toBe(3);
    const late = legacy("garden", [b, a, a, a]);
    expect(readVoiceLibrary(options).library.samples).toHaveLength(1);
    expect(upgradeVoiceLibrary(options).imported).toBe(1);
    const disk = persisted();
    expect(disk.samples).toHaveLength(1);
    expect(ids).not.toContain(disk.samples[0]!.id);
    expect(disk.imports[0]!.rows).toHaveLength(4);
    expect(readFileSync(late.file, "utf8")).toBe(late.bytes);
});

test("a busy v1 writer and failures on both sides of publication recover the late print and its ID", async () => {
    const original = legacy("garden", [print(1)]);
    const { readVoiceLibrary, upgradeVoiceLibrary } = await library();
    const originalId = readVoiceLibrary().library.samples[0]!.id;
    const busy = /already being held|ELOCKED/i;
    let late = original;
    withPathArbitrationSync(original.file, () => {
        expect(() => upgradeVoiceLibrary()).toThrow(busy);
        expect(existsSync(libraryPath())).toBe(false);
        late = legacy("garden", [print(1), print(2)]);
    });
    const preview = readVoiceLibrary().library.samples.map((s) => s.id);
    expect(preview[0]).toBe(originalId);
    expect(() =>
        upgradeVoiceLibrary({
            publish: () => {
                expect(() => withPathArbitrationSync(late.file, () => undefined)).toThrow(busy);
                throw new Error("before rename");
            },
        })
    ).toThrow("before rename");
    expect(existsSync(libraryPath())).toBe(false);
    expect(() =>
        upgradeVoiceLibrary({
            publish: (file, bytes) => {
                atomicWriteFileSync(file, bytes);
                throw new Error("after rename");
            },
        })
    ).toThrow("after rename");
    expect(persisted().samples.map((s) => s.id)).toEqual(preview);
    expect(upgradeVoiceLibrary()).toEqual({ changed: false, revision: 1, imported: 0 });
    expect(readFileSync(late.file, "utf8")).toBe(late.bytes);

    const oldLibrary = readFileSync(libraryPath());
    // Force another publication. An older writer creates a new project after inventory but before the rename.
    legacy("garden", [print(1), print(2), print(3)]);
    const newPath = toolDataDir("meetings", "voices", "late-project.json");
    let lateBytes = "";
    expect(
        upgradeVoiceLibrary({
            publish: (file, bytes) => {
                withPathArbitrationSync(newPath, () => {
                    lateBytes = legacy("late-project", [print(4)]).bytes;
                });
                atomicWriteFileSync(file, bytes);
            },
        })
    ).toEqual({ changed: true, revision: 2, imported: 1 });
    expect(readFileSync(libraryPath())).not.toEqual(oldLibrary);
    const published = readFileSync(libraryPath());
    const nextIds = readVoiceLibrary().library.samples.map((s) => s.id);
    expect(nextIds).toHaveLength(4);
    expect(readFileSync(libraryPath())).toEqual(published);
    expect(upgradeVoiceLibrary()).toEqual({ changed: true, revision: 3, imported: 1 });
    expect(persisted().samples.map((s) => s.id)).toEqual(nextIds);
    expect(nextIds.slice(0, 2)).toEqual(preview);
    expect(readFileSync(newPath, "utf8")).toBe(lateBytes);
});

test("a leftover file with another model is the conflict even when its name sorts first, so the real samples stay", async () => {
    legacy("aaa-leftover", [print(1)], first, "other-model");
    legacy("garden", [print(2), print(3)]);
    legacy("studio", [print(4)], second);
    const { readVoiceLibrary, predictionPrints } = await library();
    const view = readVoiceLibrary();
    expect(view.library.model).toBe(model);
    expect(view.conflicts.map((conflict) => conflict.project)).toEqual(["aaa-leftover"]);
    expect(predictionPrints({ project: "garden", scope: "all", view }).samples.map((s) => s.project)).toEqual([
        "garden",
        "garden",
        "studio",
    ]);
});

test("model and validation conflicts identify the source, allow scoped recovery and prevent partial first or later writes", async () => {
    const one = legacy("garden", [print(1)]);
    const other = legacy("studio", [print(2)], second, "incompatible");
    const { changeVoiceLearning, readVoiceLibrary, predictionPrints, sourceForVoicePrint, upgradeVoiceLibrary } =
        await library();
    const sample: ConfirmedSampleInput = {
        project: "third",
        model,
        owner: first,
        print: print(3),
        source: sourceForVoicePrint(print(3)),
        origin: "answer",
        acquiredBy: "live",
    };
    for (const dryRun of [true, false]) {
        expect(() => changeVoiceLearning({ add: [sample], dryRun })).toThrow(other.file);
    }
    expect(readVoiceLibrary().conflicts).toMatchObject([{ project: "studio", file: other.file }]);
    expect(() => upgradeVoiceLibrary()).toThrow(other.file);
    expect(() => addVoicePrint("third", first.name, print(3), model)).toThrow("incompatible");
    expect(existsSync(libraryPath())).toBe(false);
    expect(predictionPrints({ project: "garden", scope: "all" }).samples.map((s) => s.project)).toEqual(["garden"]);
    expect(readVoiceStore("studio")).toEqual({
        version: 1,
        model: "incompatible",
        people: { [first.name]: { samples: [print(2)] } },
    });
    for (const fixture of [one, other]) {
        expect(readFileSync(fixture.file, "utf8")).toBe(fixture.bytes);
    }
    legacy("studio", [print(2)], second);
    upgradeVoiceLibrary();
    const snapshot = readFileSync(libraryPath());
    const bad = legacy("invalid", [print(5)]);
    writeFileSync(bad.file, '{"version":1,"model":"fixture-model","people":{"unknown":{"samples":[{}]}}}');
    expect(() => upgradeVoiceLibrary()).toThrow(bad.file);
    expect(readVoiceStore("garden").people[first.name]!.samples).toEqual([print(1)]);
    expect(readFileSync(libraryPath())).toEqual(snapshot);
});

test("a directory merge and its undo preserve raw homonyms, unresolved ownership, sources and binding refusals", async () => {
    legacy("one", [print(1)], first);
    legacy("two", [print(2)], second);
    legacy("unknown", [print(3)]);
    const { readVoiceLibrary, voicesIn, upgradeVoiceLibrary, sourceForVoicePrint } = await library();
    upgradeVoiceLibrary();
    const disk = persisted();
    disk.rejected.push({
        source: sourceForVoicePrint(print(2)),
        owner: first,
        reason: "wrong-person",
        at: print(1).confirmedAt,
        token: "wrong-binding",
    });
    atomicWriteFileSync(libraryPath(), SafeJSON.stringify(disk));
    const bytes = readFileSync(libraryPath());
    const rows = () => voicesIn(readVoiceLibrary(), { kind: "all" });
    const original = rows();
    expect(original.map((r) => r.owner)).toEqual([first, second, { name: first.name }]);

    const book = new PeopleBook();
    const merge = await book.merge({ people: [first, second], name: "River Joined" });
    expect(rows().map((r) => [r.owner.name, r.samples.map((s) => s.owner)])).toEqual([
        ["River Joined", [first, second]],
        [first.name, [{ name: first.name }]],
    ]);
    expect(voicesIn(readVoiceLibrary(), { kind: "project", project: "two" }, first)[0]?.projects).toEqual(["two"]);
    expect(readVoiceStore("one").people[first.name]!.samples).toEqual([print(1)]);
    await new PeopleBook().unmerge(merge.token);
    expect(rows()).toEqual(original);
    expect(readVoiceLibrary().library).toEqual(disk);
    expect(readFileSync(libraryPath())).toEqual(bytes);
});

test("undoing a replacement restores the earlier print under an owner an older version accepted", async () => {
    const { changeVoiceLearning, readVoiceLibrary } = await library();
    const owner = { name: "Ann Example,Bea Example" };
    legacy("one", [print(2)], owner);

    changeVoiceLearning({
        add: [],
        remove: [{ project: "one", owner, model, print: print(2), before: print(4) }],
    });

    expect(readVoiceLibrary().library.samples.map((row) => [row.owner.name, row.fromSec])).toEqual([
        [owner.name, print(4).fromSec],
    ]);
});

test("simultaneous transcript entries can persist distinct samples and undo only their own attachment", async () => {
    const { changeVoiceLearning, insertVoiceSample, sourceForVoicePrint } = await library();
    const p = print(2);
    const sample: ConfirmedSampleInput = {
        project: "one",
        owner: first,
        print: p,
        model,
        source: sourceForVoicePrint(p, p.meeting, "line-a"),
        origin: "answer",
        acquiredBy: "live",
        decision: { token: "first", item: "i1" },
    };
    for (const name of ["Has control of production tools", "Ann Example,Bea Example"]) {
        expect(() => insertVoiceSample({ ...sample, owner: { name } })).toThrow(/one person/i);
    }
    const one = insertVoiceSample(sample);
    const two = insertVoiceSample({
        ...sample,
        source: sourceForVoicePrint(p, p.meeting, "line-b"),
        decision: { token: "second", item: "i2" },
    });
    expect(one.status).toBe("added");
    expect(two.status).toBe("added");
    if (!("id" in one) || !("id" in two)) {
        throw new Error("Expected two sample IDs");
    }
    expect(persisted().samples.map((row) => [row.id, row.source.lineKey])).toEqual([
        [one.id, "line-a"],
        [two.id, "line-b"],
    ]);
    const remove = { ...sample, id: one.id, token: "first" };
    changeVoiceLearning({
        add: [],
        remove: [
            { ...remove, id: two.id },
            { ...remove, id: undefined },
        ],
    });
    expect(persisted().samples).toHaveLength(2);
    changeVoiceLearning({ add: [], remove: [remove] });
    expect(persisted().samples.map((row) => row.id)).toEqual([two.id]);
});

test("a confirmation withdrawn after a rename to another name key removes the renamed sample, and another confirmation's withdrawal does not", async () => {
    const { changeVoiceLearning, correctVoiceSample, insertVoiceSample, sourceForVoicePrint } = await library();
    const p = print(2);
    const sample: ConfirmedSampleInput = {
        project: "one",
        owner: { name: "Speaker Example" },
        print: p,
        model,
        source: sourceForVoicePrint(p, p.meeting, "line-a"),
        origin: "answer",
        acquiredBy: "live",
        decision: { token: "first", item: "i1" },
    };
    const second = {
        ...sample,
        source: sourceForVoicePrint(p, p.meeting, "line-b"),
        decision: { token: "second", item: "i2" },
    };
    const one = insertVoiceSample(sample);
    const two = insertVoiceSample(second);
    if (!("id" in one) || !("id" in two)) {
        throw new Error("Expected two sample IDs");
    }
    correctVoiceSample({ kind: "rename", ids: [one.id, two.id], to: { name: "Finch Example" } });
    expect(persisted().samples.map((row) => row.owner)).toEqual([{ name: "Finch Example" }, { name: "Finch Example" }]);

    changeVoiceLearning({ add: [], remove: [{ ...sample, id: one.id, token: "second" }] });
    expect(persisted().samples).toHaveLength(2);
    // The confirmation still owns its renamed sample: by its ID, and by its print when the journal has no ID.
    changeVoiceLearning({ add: [], remove: [{ ...sample, id: one.id, token: "first" }] });
    expect(persisted().samples.map((row) => row.id)).toEqual([two.id]);
    changeVoiceLearning({ add: [], remove: [{ ...second, id: undefined, token: "second" }] });
    expect(persisted().samples).toEqual([]);
});

test("a line named by ear and a whole voice give no name, and never hide the answer about the same line", async () => {
    const { insertVoiceSample, predictionPrints, readVoiceLibrary, sourceForVoicePrint } = await library();
    const save = (print: VoicePrint, origin: ConfirmedSampleInput["origin"], line?: string) =>
        insertVoiceSample({
            project: "one",
            owner: first,
            print,
            model,
            source: sourceForVoicePrint(print, print.meeting, line),
            origin,
            acquiredBy: "manual",
        });
    // Two samples repeat each other only on one transcript line, so the answer has the key of a line.
    save(print(2), "answer", '["entry-v1",2]');
    save(print(30), "enrol");
    save(print(60), "assign");
    const view = readVoiceLibrary();
    const [answer] = view.library.samples;
    view.library.samples.unshift({ ...answer!, id: "vs_by-ear", origin: "assign" });
    const source = { ...answer!.source, lineKey: '["voice-v1","v"]' };
    view.library.samples.push({ ...answer!, ...print(90), id: "vs_voice", origin: "voice", source });
    const origins = (tier?: "strict" | "guess") =>
        predictionPrints({ project: "one", scope: "project", view, tier }).samples.map((sample) => sample.origin);

    expect(origins()).toEqual(["answer", "enrol"]);
    expect(origins("guess").toSorted()).toEqual(["answer", "assign", "enrol", "voice"]);
    const guesses = predictionPrints({ project: "one", scope: "project", view, tier: "guess" }).samples;
    expect(guesses.some((sample) => sample.id === "vs_by-ear")).toBe(false);
    expect(predictionPrints({ project: "one", scope: "project" }).samples).toHaveLength(2);
});

test("checked insertion reuses its persisted receipt and prediction holds out only related speech", async () => {
    const { insertVoiceSample, predictionPrints, sourceForVoicePrint, voicesIn, readVoiceLibrary } = await library();
    const p = print(2),
        source = sourceForVoicePrint(p);
    const input: ConfirmedSampleInput = {
        project: "one",
        owner: first,
        print: p,
        model,
        source,
        origin: "answer",
        acquiredBy: "live",
        decision: { token: "decision-one", item: "i2" },
    };
    const inserted = insertVoiceSample(input);
    expect(inserted.status).toBe("added");
    if (!("id" in inserted)) {
        throw new Error("the first insert must answer an added receipt with its id");
    }
    const saved = readFileSync(libraryPath());
    expect(insertVoiceSample(input)).toEqual({ ...inserted, status: "already-present" });
    expect(insertVoiceSample({ ...input, owner: second, decision: undefined }).status).toBe("conflict");
    expect(insertVoiceSample({ ...input, print: { ...p, embedding: [4, 8] } }).status).toBe("conflict");
    expect(readFileSync(libraryPath())).toEqual(saved);
    const other = (print: VoicePrint, related: Partial<typeof source> = {}) =>
        insertVoiceSample({
            ...input,
            decision: undefined,
            project: "two",
            print,
            source: { ...sourceForVoicePrint(print), ...related },
        });
    other({ ...p, meeting: "retimed-copy", fromSec: 19, toSec: 20 }, source);
    other({ ...p, meeting: "other-recording" });
    const cross = { ...p, fromSec: 3, toSec: 4 };
    other(cross);
    expect(predictionPrints({ project: "one", scope: "project" }).samples).toHaveLength(1);
    expect(
        predictionPrints({
            project: "one",
            scope: "all",
            target: { ...source, fromSec: p.fromSec, toSec: p.toSec },
        }).samples.map((s) => s.meeting)
    ).toEqual(["other-recording"]);
    expect(predictionPrints({ project: "one", scope: "all", owners: [second] }).samples).toEqual([]);
    expect(voicesIn(readVoiceLibrary(), { kind: "meeting", meeting: p.meeting })[0]!.samples).toHaveLength(2);
    const reopened = persisted();
    expect(reopened.samples).toHaveLength(4);
    expect(reopened.receipts).toHaveLength(1);
    reopened.rejected.push({ source, owner: first, reason: "wrong-person", token: "wrong", at: p.confirmedAt });
    atomicWriteFileSync(libraryPath(), SafeJSON.stringify(reopened));
    const rejected = readFileSync(libraryPath());
    expect(insertVoiceSample(input)).toMatchObject({ status: "refused", reason: "wrong-person" });
    expect(readFileSync(libraryPath())).toEqual(rejected);
});

test("the default predictor can use all projects and the outlier threshold is a configurable cosine", () => {
    const settings = (voice: object) =>
        meetingsConfigSchema.parse({ global: { speakerLabels: { voice } } }).global.speakerLabels.voice;
    expect(settings({})).toMatchObject({ sampleScope: "all", outlierBelow: 0.5 });
    expect(settings({ sampleScope: "project", outlierBelow: -0.3 })).toMatchObject({
        sampleScope: "project",
        outlierBelow: -0.3,
    });
    expect(() => settings({ sampleScope: "meeting" })).toThrow();
    expect(() => settings({ outlierBelow: 1.01 })).toThrow();
});

test("a print of the old model never returns beside prints of a new one: rollback, undo and a rewritten legacy file", async () => {
    const {
        changeVoiceLearning,
        correctVoiceSample,
        insertVoiceSample,
        readVoiceLibrary,
        sourceForVoicePrint,
        upgradeVoiceLibrary,
    } = await library();
    const input = (n: number, voiceModel: string): ConfirmedSampleInput => ({
        project: "garden",
        owner: first,
        print: print(n),
        model: voiceModel,
        source: sourceForVoicePrint(print(n)),
        origin: "answer",
        acquiredBy: "live",
    });
    const kept = insertVoiceSample(input(2, model));
    if (!("id" in kept)) {
        throw new Error("Expected a sample ID");
    }

    // One batch removes the last old-model print and enrols a new model; its rollback restores the old model too.
    const batch = changeVoiceLearning({
        remove: [{ project: "garden", owner: first, model, print: print(2), id: kept.id }],
        add: [input(4, "other-model")],
    });
    expect(persisted().model).toBe("other-model");
    expect(batch.rollback()).toEqual({ notRestored: [] });
    expect(persisted()).toMatchObject({ model, samples: [{ id: kept.id }] });

    // Undoing the removal of the last old-model print is refused while a new model holds the library.
    const removal = correctVoiceSample({ kind: "remove", ids: [kept.id] });
    expect(removal.model).toBe(model);
    const enrolled = insertVoiceSample(input(4, "other-model"));
    if (!("id" in enrolled)) {
        throw new Error("Expected a sample ID");
    }
    expect(() => correctVoiceSample({ kind: "revert", correction: removal.token })).toThrow("another voice model");
    correctVoiceSample({ kind: "remove", ids: [enrolled.id] });
    correctVoiceSample({ kind: "revert", correction: removal.token });
    expect(persisted()).toMatchObject({ model, samples: [{ id: kept.id }] });

    // An imported legacy print keeps its model: a rewrite of its file that adds no print is no model conflict.
    correctVoiceSample({ kind: "remove", ids: persisted().samples.map((s) => s.id) });
    const old = legacy("studio", [print(5)], first, "legacy-model");
    upgradeVoiceLibrary();
    expect(persisted()).toMatchObject({ model: "legacy-model", samples: [{ project: "studio" }] });
    correctVoiceSample({ kind: "remove", ids: persisted().samples.map((s) => s.id) });
    insertVoiceSample(input(3, "other-model"));
    writeFileSync(old.file, `${old.bytes}\n`);
    expect(readVoiceLibrary().conflicts).toEqual([]);
    legacy("studio", [print(5), print(6)], first, "legacy-model");
    expect(readVoiceLibrary().conflicts).toMatchObject([{ project: "studio" }]);
});

test("a batch rollback keeps another writer's new-model print and reports the old print it cannot restore", async () => {
    const { changeVoiceLearning, insertVoiceSample, sourceForVoicePrint } = await library();
    const input = (n: number, voiceModel: string): ConfirmedSampleInput => ({
        project: "garden",
        owner: first,
        print: print(n),
        model: voiceModel,
        source: sourceForVoicePrint(print(n)),
        origin: "answer",
        acquiredBy: "live",
    });
    const kept = insertVoiceSample(input(2, model));
    if (!("id" in kept)) {
        throw new Error("Expected a sample ID");
    }

    const batch = changeVoiceLearning({
        remove: [{ project: "garden", owner: first, model, print: print(2), id: kept.id }],
        add: [input(4, "other-model")],
    });
    // Another writer enrols a second print of the new model before the batch is rolled back.
    const other = insertVoiceSample(input(7, "other-model"));
    if (!("id" in other)) {
        throw new Error("Expected a sample ID");
    }

    expect(batch.rollback().notRestored).toMatchObject([{ id: kept.id }]);
    expect(persisted()).toMatchObject({ model: "other-model", samples: [{ id: other.id }] });
    expect(persisted().samples).toHaveLength(1);
});

test("a correction receipt written before receipts recorded a model reverts only while its model holds the library", async () => {
    const { correctVoiceSample, insertVoiceSample, sourceForVoicePrint } = await library();
    const input = (n: number, voiceModel: string): ConfirmedSampleInput => ({
        project: "garden",
        owner: first,
        print: print(n),
        model: voiceModel,
        source: sourceForVoicePrint(print(n)),
        origin: "answer",
        acquiredBy: "live",
    });
    // Rewrites the receipt on disk the way an older writer left it: with no model.
    const removeLegacy = (id: `vs_${string}`) => {
        const { token } = correctVoiceSample({ kind: "remove", ids: [id] });
        const stored = persisted();
        for (const receipt of stored.receipts) {
            if (receipt.kind === "correct" && receipt.token === token) {
                delete receipt.model;
            }
        }
        atomicWriteFileSync(libraryPath(), SafeJSON.stringify(stored));
        expect(persisted().receipts.find((r) => r.kind === "correct" && r.token === token)).not.toHaveProperty("model");
        return token;
    };
    const kept = insertVoiceSample(input(2, model));
    if (!("id" in kept)) {
        throw new Error("Expected a sample ID");
    }

    // Before any model switch the revision fallback names the library's model, so the undo restores the print.
    correctVoiceSample({ kind: "revert", correction: removeLegacy(kept.id) });
    expect(persisted()).toMatchObject({ model, samples: [{ id: kept.id }] });

    // After a switch, a receipt older than the switch cannot tell its model, so its print never returns.
    const stale = removeLegacy(kept.id);
    const enrolled = insertVoiceSample(input(4, "other-model"));
    if (!("id" in enrolled)) {
        throw new Error("Expected a sample ID");
    }
    correctVoiceSample({ kind: "remove", ids: [enrolled.id] });
    expect(() => correctVoiceSample({ kind: "revert", correction: stale })).toThrow("another voice model");
    expect(persisted().samples).toEqual([]);
});

test("a people-book merge joins a name-only owner to the one addressed owner of its name, its alias reaches all samples, and a move between the two is refused as the same owner", async () => {
    const alice = { name: "Alice Example", email: "alice@example.com" };
    const alias = "alice.example@example.org";
    legacy("one", [print(1)], alice);
    legacy("two", [print(2), print(4)], { name: alice.name });
    const { correctVoiceSample, groupedOwners, oneNamePerVoiceOwner, predictionPrints, readVoiceLibrary, voicesIn } =
        await library();
    // Without the people book's word, a same-name owner with no address may be someone else.
    expect(voicesIn(readVoiceLibrary(), { kind: "all" }).map((r) => [r.owner, r.samples.length])).toEqual([
        [alice, 1],
        [{ name: alice.name }, 2],
    ]);

    await new PeopleBook().merge({ people: [{ name: alias }, alice], name: alice.name });
    const view = readVoiceLibrary();
    expect(voicesIn(view, { kind: "all" }).map((r) => [r.owner.name, r.samples.length])).toEqual([[alice.name, 3]]);
    const directory = groupedOwners(view);
    expect(directory.select({ name: alias })).toBeDefined();
    expect(directory.select({ name: alias })).toBe(directory.select({ name: alice.name }));
    const prints = predictionPrints({ project: "two", scope: "all", owners: [{ name: alias }], view });
    expect(prints.samples).toHaveLength(3);
    // The roster address and the seat name of one person are one person of the voice pass, under the merged name.
    const shownAs = oneNamePerVoiceOwner({}, [alias, alice.name], directory);
    expect([shownAs(alias), shownAs(alice.name), shownAs("Bob Example")]).toEqual([
        alice.name,
        alice.name,
        "Bob Example",
    ]);

    const nameOnly = view.library.samples.find((s) => !s.owner.email)!;
    expect(() => correctVoiceSample({ kind: "move", id: nameOnly.id, to: alice })).toThrow(
        "the sample already belongs to Alice Example"
    );
    expect(readVoiceLibrary().library.samples).toHaveLength(3);
});

test("two spellings of one name key without an address stay two owners until a people-book merge holds both", async () => {
    legacy("one", [print(1)], { name: "alice.example" });
    legacy("two", [print(2), print(4)], { name: "Example Alice (QT)" });
    const { readVoiceLibrary, voicesIn } = await library();
    const rows = () => voicesIn(readVoiceLibrary(), { kind: "all" }).map((r) => [r.owner.name, r.samples.length]);
    // The people list joins the two by their name key; the voice library waits for an explicit merge.
    expect(rows()).toEqual([
        ["alice.example", 1],
        ["Example Alice (QT)", 2],
    ]);

    const request = {
        people: [{ name: "alice.example" }, { name: "Example Alice (QT)" }] as [VoiceOwner, VoiceOwner],
        name: "Example Alice (QT)",
        token: "spelling-merge",
    };
    const merge = await new PeopleBook().merge(request);
    // A retried request with the same token answers its merge and writes no second one.
    expect(await new PeopleBook().merge(request)).toEqual(merge);
    expect(new PeopleBook().read().merges).toEqual([merge]);
    expect(rows()).toEqual([["Example Alice (QT)", 3]]);
    await new PeopleBook().unmerge(merge.token);
    expect(rows()).toHaveLength(2);
});

test("a rename re-keys every sample of the owner with no refusal, joins an existing owner, and its undo restores them", async () => {
    legacy("one", [print(1), print(3)], { name: "Speaker Example" });
    legacy("two", [print(2)], { name: "Wren Example" });
    const { correctVoiceSample, readVoiceLibrary, refused, upgradeVoiceLibrary, voicesIn } = await library();
    upgradeVoiceLibrary();
    const original = readVoiceLibrary().library;
    const rows = () => voicesIn(readVoiceLibrary(), { kind: "all" }).map((r) => [r.owner.name, r.samples.length]);
    const ids = original.samples.filter((s) => s.owner.name === "Speaker Example").map((s) => s.id);
    expect(ids).toHaveLength(2);

    const renamed = correctVoiceSample({ kind: "rename", ids, to: { name: "Finch Example" } });
    expect(renamed.addedRefusals).toEqual([]);
    expect(rows()).toEqual([
        ["Finch Example", 2],
        ["Wren Example", 1],
    ]);
    const after = readVoiceLibrary().library;
    expect(after.rejected).toEqual([]);
    expect(after.samples.filter((s) => ids.includes(s.id)).map((s) => [s.owner, s.transferred])).toEqual([
        [{ name: "Finch Example" }, undefined],
        [{ name: "Finch Example" }, undefined],
    ]);
    expect(after.samples.map((s) => refused(after, s.source, { name: "Speaker Example" }))).toEqual([
        undefined,
        undefined,
        undefined,
    ]);
    expect(() => correctVoiceSample({ kind: "rename", ids, to: { name: "Finch Example" } })).toThrow(
        "Voice attachment conflict: the samples already belong to Finch Example"
    );

    correctVoiceSample({ kind: "revert", correction: renamed.token });
    expect(readVoiceLibrary().library.samples).toEqual(original.samples);

    correctVoiceSample({ kind: "rename", ids, to: { name: "Wren Example" } });
    expect(rows()).toEqual([["Wren Example", 3]]);
    expect(() => correctVoiceSample({ kind: "rename", ids: ["vs_missing"], to: { name: "Wren Example" } })).toThrow(
        "Stale voice sample selection."
    );
});

describe("a line of a recording a join absorbed", () => {
    const later = "2026-11-01_10-11-later-fixture";
    const owner = { name: "Wren Example" };
    const lineKey = SafeJSON.stringify(["entry-v1", "source-later-fixture", "line-7"]);
    const before: VoicePrint = {
        meeting: later,
        sourceSha: "digest-later",
        seat: "mic",
        track: "source-mic",
        fromSec: 10,
        toSec: 12,
        embedding: [0.25, 0.5, 0.75],
        confirmedAt: "2026-11-01T10:20:00Z",
        question: "i7",
    };
    const repeatId = "vs_repeat-fixture";

    /**
     * The defect's store: one answer saved before the join, and the same line saved again after it, as a backfill
     * did before this fix.
     */
    async function repeatedLine() {
        const { insertVoiceSample, sourceForVoicePrint } = await library();
        const store = new MeetingStore();
        const kept = await store.create(
            { title: "Joined fixture", start: "2026-11-01T09:00:00Z", createdBy: "new" },
            { command: "test", change: "fixture" }
        );
        const learned = insertVoiceSample({
            project: "work",
            owner,
            print: before,
            model,
            source: sourceForVoicePrint(before, later, lineKey),
            origin: "answer",
            acquiredBy: "live",
            decision: { token: "answer-one", item: "i7" },
        });
        if (!("id" in learned)) {
            throw new Error("the answer before the join must add a sample");
        }
        const part = (record: string, offsetMs: number) => ({
            record,
            title: "Fixture",
            sourceId: "wisprflow",
            sourceMeetingId: `m-${record}`,
            zeroAt: new Date(Date.UTC(2026, 10, 1, 9) + offsetMs).toISOString(),
            offsetMs,
            endSec: 100,
        });
        await store.update(kept.id, { command: "test", change: "join fixture" }, (current) => {
            current.version = JOINED_RECORD_VERSION;
            current.join = {
                version: 1,
                at: "2026-11-01T12:00:00Z",
                backup: "/backup",
                parts: [part(kept.id, 0), part(later, 654273)],
            };
        });
        mkdirSync(store.folder(later), { recursive: true });
        writeFileSync(join(store.folder(later), JOIN_PART_FILE), SafeJSON.stringify({ joinedInto: kept.id }));
        const after: VoicePrint = { ...before, meeting: kept.id, fromSec: 664.273, toSec: 666.273 };
        const source = sourceForVoicePrint(after, kept.id, lineKey);
        const onDisk = persisted();
        onDisk.samples.push({ ...onDisk.samples[0]!, ...after, id: repeatId, source, acquiredBy: "backfill" });
        onDisk.receipts.push({
            kind: "learn",
            token: "answer-one",
            item: "i7",
            project: "work",
            owner,
            source,
            id: repeatId,
            revision: onDisk.revision + 1,
            requestDigest: "fixture-digest",
        });
        onDisk.revision++;
        atomicWriteFileSync(libraryPath(), SafeJSON.stringify(onDisk));
        return { kept, learned, after };
    }

    test("its row under the old id and its row under the joined record count once, and a new answer adds none", async () => {
        const { insertVoiceSample, predictionPrints, readVoiceLibrary, sourceForVoicePrint, voicesIn } =
            await library();
        const { kept, learned, after } = await repeatedLine();
        const bytes = readFileSync(libraryPath());

        const view = readVoiceLibrary();
        expect(view.library.samples.map((s) => s.source.rootMeeting)).toEqual([kept.id, kept.id]);
        expect(voicesIn(view, { kind: "all" }).flatMap((row) => row.samples.map((s) => s.id))).toEqual([learned.id]);
        expect(predictionPrints({ project: "work", scope: "project", view }).samples.map((s) => s.id)).toEqual([
            learned.id,
        ]);
        expect(readVoiceStore("work").people[owner.name]?.samples).toHaveLength(1);

        const answer: ConfirmedSampleInput = {
            project: "work",
            owner,
            print: after,
            model,
            source: sourceForVoicePrint(after, kept.id, lineKey),
            origin: "answer",
            acquiredBy: "live",
        };
        expect(insertVoiceSample({ ...answer, decision: { token: "answer-two", item: "i9" } })).toMatchObject({
            status: "already-present",
            id: learned.id,
        });
        // The first answer learned again on the joined clock, as the service's start-up backfill does.
        expect(
            insertVoiceSample({ ...answer, acquiredBy: "backfill", decision: { token: "answer-one", item: "i7" } })
        ).toMatchObject({ status: "already-present", id: learned.id });
        expect(readFileSync(libraryPath())).toEqual(bytes);
    });

    test("a new answer after the join, with no repeat on disk, saves nothing and the old id stays as saved", async () => {
        const { insertVoiceSample, sourceForVoicePrint } = await library();
        const { kept, learned, after } = await repeatedLine();
        const onDisk = persisted();
        onDisk.samples = onDisk.samples.filter((s) => s.id !== repeatId);
        onDisk.receipts = onDisk.receipts.filter((r) => r.kind !== "learn" || r.id !== repeatId);
        atomicWriteFileSync(libraryPath(), SafeJSON.stringify(onDisk));

        const answer: ConfirmedSampleInput = {
            project: "work",
            owner,
            print: after,
            model,
            source: sourceForVoicePrint(after, kept.id, lineKey),
            origin: "answer",
            acquiredBy: "live",
            decision: { token: "answer-two", item: "i9" },
        };
        expect(insertVoiceSample(answer)).toMatchObject({ status: "already-present", id: learned.id });
        // Another line of the absorbed recording, first learned after the join, is a new sample of the joined record.
        const next: VoicePrint = { ...after, fromSec: 700, toSec: 702 };
        const nextKey = SafeJSON.stringify(["entry-v1", "source-later-fixture", "line-8"]);
        const added = insertVoiceSample({
            ...answer,
            print: next,
            source: sourceForVoicePrint(next, kept.id, nextKey),
        });
        expect(added.status).toBe("added");
        // A pre-join answer replayed under the absorbed id is read on the joined record and saved under its own id.
        const replayed: VoicePrint = { ...before, fromSec: 30, toSec: 32, question: "i11" };
        const replayKey = SafeJSON.stringify(["entry-v1", "source-later-fixture", "line-11"]);
        expect(
            insertVoiceSample({
                ...answer,
                print: replayed,
                source: sourceForVoicePrint(replayed, later, replayKey),
                decision: { token: "answer-three", item: "i11" },
            }).status
        ).toBe("added");
        expect(persisted().samples.map((s) => [s.meeting, s.source.rootMeeting])).toEqual([
            [later, later],
            [kept.id, kept.id],
            [later, later],
        ]);
    });

    test("the time-overlap check puts a print saved under the absorbed recording's id on the joined clock", async () => {
        const { overlapsVoiceSource, readVoiceLibrary, sourceClockMs, sourceForVoicePrint } = await library();
        const { kept, learned } = await repeatedLine();
        const saved = readVoiceLibrary().library.samples.find((s) => s.id === learned.id)!;
        expect(sourceClockMs(saved.source)).toBe(654273);
        const { copyVoiceView } = await library();
        const copy = copyVoiceView(readVoiceLibrary());
        expect(copy.library.samples.map((sample) => sample.id)).toEqual([learned.id, repeatId]);
        expect(copy.library.receipts.map((row) => row.kind === "learn" && row.id)).toEqual([learned.id, repeatId]);
        expect(sourceClockMs(copy.library.samples[0]!.source)).toBe(654273);
        expect(sourceClockMs(copy.library.samples[1]!.source)).toBe(0);
        const otherKey = SafeJSON.stringify(["entry-v1", "source-later-fixture", "line-9"]);
        const joinedLine = (fromSec: number, toSec: number) => ({
            ...sourceForVoicePrint({ ...before, meeting: kept.id, fromSec, toSec }, kept.id, otherKey),
            fromSec,
            toSec,
        });
        // Its own seconds 10-12 are 664.273-666.273 on the joined clock; 10-12 there is another stretch of the audio.
        expect(overlapsVoiceSource(saved, joinedLine(10, 12))).toBe(false);
        expect(overlapsVoiceSource(saved, joinedLine(665, 667))).toBe(true);
        // A target that is itself a print saved under the absorbed id says so with its offset, as voice quality does.
        expect(overlapsVoiceSource(saved, { ...joinedLine(11, 13), offsetMs: 654273 })).toBe(true);
    });

    test("a refusal saved under the absorbed recording's id holds out only the stretch it covers on the joined clock", async () => {
        const { readVoiceLibrary, refused, sourceForVoicePrint } = await library();
        const { kept } = await repeatedLine();
        const lineV1 = (n: number) => SafeJSON.stringify(["line-v1", "source-later-fixture", n, `hash-${n}`]);
        const onDisk = persisted();
        onDisk.rejected.push({
            source: sourceForVoicePrint(before, later, lineV1(3)),
            reason: "bad-audio",
            token: "refusal-fixture",
            at: "2026-11-01T10:30:00Z",
        });
        atomicWriteFileSync(libraryPath(), SafeJSON.stringify(onDisk));
        const read = readVoiceLibrary().library;
        const joinedLine = (n: number, fromSec: number, toSec: number) =>
            sourceForVoicePrint({ ...before, meeting: kept.id, fromSec, toSec }, kept.id, lineV1(n));
        expect(refused(read, joinedLine(4, 10, 12), owner)).toBeUndefined();
        expect(refused(read, joinedLine(5, 665, 667), owner)).toBe("ambiguous-source");
    });

    test("undoing the answer removes the line's repeated row too", async () => {
        const { changeVoiceLearning, sourceForVoicePrint } = await library();
        const { learned } = await repeatedLine();
        changeVoiceLearning({
            add: [],
            remove: [
                {
                    project: "work",
                    owner,
                    model,
                    print: before,
                    source: sourceForVoicePrint(before, later, lineKey),
                    id: learned.id,
                    token: "answer-one",
                },
            ],
        });
        const saved = persisted();
        expect(saved.samples).toEqual([]);
        expect(saved.receipts.map((r) => (r.kind === "learn" ? [r.id, r.active] : []))).toEqual([
            [learned.id, false],
            [repeatId, false],
        ]);
    });

    test("voices dedupe lists the repeat without saving, then removes it into one correction receipt", async () => {
        const { dedupeVoiceLines } = await library();
        const { kept, learned } = await repeatedLine();
        const bytes = readFileSync(libraryPath());

        const plan = dedupeVoiceLines({ dryRun: true });
        expect(plan).toMatchObject({
            dryRun: true,
            rows: [{ id: repeatId, keeps: learned.id, owner, project: "work", meeting: kept.id, fromSec: 664.273 }],
        });
        expect(readFileSync(libraryPath())).toEqual(bytes);

        const applied = dedupeVoiceLines();
        expect(applied.rows.map((row) => row.id)).toEqual([repeatId]);
        const saved = persisted();
        expect(saved.samples.map((s) => [s.id, s.source.rootMeeting])).toEqual([[learned.id, later]]);
        const receipt = saved.receipts.find((r) => r.kind === "correct" && r.token === applied.token);
        expect(receipt?.kind === "correct" && receipt.before.map((s) => s.id)).toEqual([repeatId]);
        expect(dedupeVoiceLines({ dryRun: true }).rows).toEqual([]);
    });
});
