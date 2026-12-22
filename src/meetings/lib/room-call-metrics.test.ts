import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
    chmodSync,
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    realpathSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { removeRecursive } from "@genesiscz/utils/fs/remove";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    alignTargets,
    assertFreshReceipts,
    freezeInventory,
    guardInputs,
    type HistoricalInput,
    inspectInventory,
    priorControl,
    readArchive,
    writeReceipts,
} from "../../../scripts/benchmarks/meetings/regression-inputs";
import { classifyTargets, mutationChecks } from "../../../scripts/benchmarks/meetings/regression-score";
import {
    freezeRoomCall,
    type HoldoutManifest,
    measureRoomCall,
    type RoomCallPrediction,
    type RoomCallSnapshot,
} from "./room-call-metrics";

const owner = "Wren Vale";
const guest = "Iris Pike";
const remote = "Tobin Lake";
const source = { rootMeeting: "orchard", audioSha256: "a".repeat(64) };
const external = {
    id: "vs_independent",
    meeting: "garden-copy",
    rootMeeting: "garden",
    audioSha256: "b".repeat(64),
    person: guest,
    fromSec: 4,
    toSec: 8,
    origin: "confirm" as const,
};

function fixture(speakers: string[]) {
    const entries = speakers.map((speaker, i) => ({
        id: `line-${i}`,
        startSec: Math.floor(i / 2),
        endSec: Math.floor(i / 2) + 1,
        speaker,
    }));
    const reference = { meeting: source.rootMeeting, entries };
    const keys = entries.map(({ id, startSec, endSec }) => ({ id, startSec, endSec }));
    const candidateSeats = { room: [owner, guest], remote: [{ name: remote }] };
    const holdout: HoldoutManifest = {
        source,
        referenceHash: sha256Json(reference),
        people: { owner, room: [guest], remote: [remote] },
        roomTarget: guest,
        lateRemote: { person: remote, fromSec: 0, toSec: 12 },
        mute: { lastPositiveSec: 1, firstOmittedSec: 3 },
        lines: keys,
        originalRemote: keys.filter((_, index) => speakers[index] === remote),
        history: [],
        libraryHash: "c".repeat(64),
        runs: {
            baseline: { revision: "1111111", seats: null },
            candidate: { revision: "2222222", seats: candidateSeats },
        },
    };
    const rows: RoomCallPrediction[] = keys.map((key, i) => ({ ...key, named: speakers[i], choices: [] }));
    const common = {
        source,
        holdoutHash: sha256Json(holdout),
        libraryHash: holdout.libraryHash,
        configHash: "d".repeat(64),
        inputHash: "e".repeat(64),
        training: [external],
        cachedDecisions: 0,
        temporarySeeds: 0,
        muteHint: { person: guest, included: 2, explicit: 3, missing: 4 },
        warnings: [],
    };
    const baseline: RoomCallSnapshot = { ...common, ...holdout.runs.baseline, rows };
    const candidate: RoomCallSnapshot = {
        ...structuredClone(common),
        ...holdout.runs.candidate,
        rows: structuredClone(rows),
    };
    return { reference, baseline, candidate, holdout };
}

function offer(names: string[], scores: Array<number | null> = []) {
    return names.map((person, i) => ({ person, score: scores[i] ?? null }));
}

describe("held-out room/call measurement", () => {
    test("freezes the archived remote loss before the candidate exists, including equal-time siblings", () => {
        const { reference, holdout } = fixture([remote, remote, guest]);
        const question = {
            ...reference.entries[0]!,
            speaker: "[open]",
            band: "open",
            confidence: 0.4,
            unclear: { readings: [remote, guest] },
        };
        const head = { ...reference, entries: [reference.entries[2], question, reference.entries[1]] };
        const result = freezeRoomCall({
            reference,
            scenario: holdout,
            remote,
            archives: [
                { revision: "old", transcript: reference },
                { revision: "lost", transcript: head },
                { revision: "recovered", transcript: reference },
            ],
        });
        expect(result.originalRemote).toEqual([holdout.lines[0]!]);
        expect(result.history.map((run) => run.correctOnOriginalRemote)).toEqual([1, 0, 1]);
    });
    test("offering the room guest on all 1518 lines fails the blanket-offer control", () => {
        const input = fixture(Array.from({ length: 1518 }, (_, i) => (i < 167 ? guest : i < 800 ? remote : owner)));
        for (const row of input.candidate.rows) {
            row.named = null;
            row.choices = offer([remote, guest], [0.8, 0.2]);
        }
        const result = measureRoomCall(input);
        expect(result.targets.room).toMatchObject({ correctNameOrFirst: 0, met: false });
        expect(result.controls.blanketRoomOffer).toBe(true);
        expect(result.candidate.populations.room.counts.offeredOnly).toBe(167);
        expect(result.candidate.falseOffers[guest]).toBe(1351);
        expect(result.candidate.wrongFirst[remote]).toBe(885);
        // A candidate can also game a top-one target by putting that guest first everywhere.
        for (const row of input.candidate.rows) {
            row.choices = offer([guest], [1]);
        }
        const gaming = measureRoomCall(input);
        expect(gaming.targets.room.correctNameOrFirst).toBe(167);
        expect(gaming.controls.blanketRoomOffer).toBe(true);
        expect(gaming.qualityPassed).toBe(false);
        input.candidate.rows[0]!.choices = [];
        expect(measureRoomCall(input).controls.blanketRoomOffer).toBe(true);
    });

    test("six exclusive outcomes sum to the denominator; ties never earn first and unknown truth stays separate", () => {
        const input = fixture([guest, guest, guest, guest, guest, guest, guest, owner, remote, "[unclear]"]);
        const rows = input.candidate.rows;
        rows[1]!.named = owner;
        const choices = [
            offer([remote, guest], [0.2, 0.8]),
            offer([owner, guest], [0.8, 0.2]),
            offer([remote]),
            [],
            offer([guest, remote], [0.7, 0.7]),
        ];
        for (const [i, offered] of choices.entries()) {
            Object.assign(rows[i + 2]!, { named: null, choices: offered });
        }
        input.candidate.rows.reverse();
        const result = measureRoomCall(input);
        const room = result.candidate.populations.room;
        expect(room.denominator).toBe(7);
        expect(room.counts).toEqual({
            namedCorrect: 1,
            namedWrong: 1,
            firstChoiceCorrect: 1,
            offeredOnly: 2,
            unofferedReview: 1,
            abstained: 1,
        });
        expect(room.tiedFirst).toBe(1);
        expect(result.candidate.speakers[guest]?.namedAs[owner]).toBe(1);
        expect(result.candidate.wrongFirst).toEqual({ [owner]: 1, [remote]: 1 });
        expect(result.unscored.map((row) => row.id)).toEqual(["line-9"]);
    });

    test("one lost remote name survives a compensating gain, including its ID and mute-read cohort", () => {
        const input = fixture([remote, owner, remote, guest, remote, guest, remote, owner]);
        Object.assign(input.candidate.rows[0]!, { named: null, choices: offer([guest, remote]) });
        input.baseline.rows[6]!.named = guest;
        input.candidate.rows[4]!.named = guest;
        const result = measureRoomCall(input);
        expect(result.cohorts.originalRemote.ids).toEqual(["line-0", "line-2", "line-4", "line-6"]);
        expect(result.cohorts.originalRemote.correctNameToReview).toEqual(["line-0"]);
        expect(result.cohorts.originalRemote.correctNameToWrong).toEqual(["line-4"]);
        expect(result.cohorts.originalRemote.wrongNameDelta).toBe(0);
        expect(result.cohorts.beforeMuteRead.correctNameToReview).toEqual(["line-0"]);
        expect(result.cohorts.betweenMuteReads.correctNameToWrong).toEqual(["line-4"]);
        expect(result.cohorts.afterMuteRead.recoveredName).toEqual(["line-6"]);
        expect(result.cohorts.lateRemote.correctNameToReview).toEqual(["line-0"]);
        expect(result.targets.remote.met).toBe(false);
    });

    test("duplicate IDs, missing lines, shifted spans and an altered reference fail the join", () => {
        for (const defect of ["duplicate", "missing", "shifted", "reference", "cohort", "holdout"] as const) {
            const input = fixture([owner, guest, remote]);
            if (defect === "duplicate") {
                input.candidate.rows[1]!.id = input.candidate.rows[0]!.id;
            } else if (defect === "missing") {
                input.baseline.rows.pop();
            } else if (defect === "shifted") {
                input.candidate.rows[0]!.endSec += 0.5;
            } else if (defect === "reference") {
                input.reference.entries[1]!.speaker = owner;
            } else if (defect === "holdout") {
                input.holdout.lines.splice(1, 1);
                input.baseline.holdoutHash = input.candidate.holdoutHash = sha256Json(input.holdout);
            } else {
                input.holdout.originalRemote[0] = input.holdout.lines[0]!;
                input.baseline.holdoutHash = input.candidate.holdoutHash = sha256Json(input.holdout);
            }
            expect(() => measureRoomCall(input)).toThrow(/duplicate|missing|span|reference|remote cohort/i);
        }
    });

    test("copied audio, shared root, cached decisions, temporary seeds and unfrozen inputs fail closed", () => {
        for (const defect of ["audio", "root", "cache", "seed", "library", "seats", "version"] as const) {
            const input = fixture([owner, guest, remote]);
            const snap = input.candidate;
            if (defect === "audio") {
                snap.training[0]!.audioSha256 = source.audioSha256;
            } else if (defect === "root") {
                snap.training[0]!.rootMeeting = source.rootMeeting;
            } else if (defect === "cache") {
                snap.cachedDecisions = 1;
            } else if (defect === "seed") {
                snap.temporarySeeds = 1;
            } else if (defect === "library") {
                snap.libraryHash = "f".repeat(64);
            } else if (defect === "seats") {
                snap.seats = null;
            } else {
                snap.revision = "3333333";
            }
            expect(() => measureRoomCall(input)).toThrow(/overlap|cached|seed|library|seats|revision/i);
        }
    });
});

describe("recording families and held-out comparisons", () => {
    const target = { family: "orchard", sha256: "a".repeat(64), cutoff: 100 };
    const prior: HistoricalInput = {
        id: "stable",
        kind: "voice",
        at: 40,
        roots: ["garden"],
        hashes: ["b".repeat(64)],
        digest: "c".repeat(64),
    };
    const guard = (input: HistoricalInput) => guardInputs({ target, history: [input] });
    test("the entire prior input is committed, including changes to unrelated history", () => {
        expect(guard(prior)).toMatch(/^[a-f0-9]{64}$/);
        expect(guard({ ...prior, at: 41 })).not.toBe(guard(prior));
    });
    for (const [label, row] of Object.entries({
        duplicate: { ...prior, id: "copy", hashes: [target.sha256] },
        join: { ...prior, roots: ["garden", "orchard"] },
        alias: { ...prior, id: "alias", parents: ["shadow"] },
        dictionary: { ...prior, kind: "dictionary" as const, at: 101 },
        cache: { ...prior, kind: "prediction" as const },
        decision: { ...prior, kind: "answer" as const, at: 100 },
        incomplete: { ...prior, roots: [] },
        unknown: { ...prior, parents: ["missing"] },
    })) {
        test(`refuse ${label} before inference`, () => {
            expect(() =>
                guardInputs({
                    target,
                    history: [row, ...(label === "alias" ? [{ ...prior, id: "shadow", roots: ["orchard"] }] : [])],
                })
            ).toThrow();
        });
    }
    test("word extents survive an unambiguous split and merge, never an overlapping guess", () => {
        const range = (start: number, end: number) => ({ source: "one", revision: "r1", start, end });
        const all = range(0, 4),
            left = range(0, 2),
            right = range(2, 4);
        expect(alignTargets([all], [left, right])).toEqual([[0, 1]]);
        expect(alignTargets([left, right], [all])).toEqual([[0], [0]]);
        expect(alignTargets([all], [left])).toEqual([null]);
        expect(alignTargets([all], [{ ...all, revision: "r2" }])).toEqual([null]);
        expect(alignTargets([all], [all, right])).toEqual([null]);
        expect(() => alignTargets([left, left], [all])).toThrow("duplicate");
        expect(() => alignTargets([left], [all, all])).toThrow("duplicate");
    });
    test("a tied first place gives no extra credit and a withheld answer remains in the denominator", () => {
        const answer = "A";
        const options = [
            { person: answer, score: 1 },
            { person: "B", score: 1 },
        ];
        const rows = [
            { named: "A" },
            { named: "B" },
            { choices: options.slice(0, 1) },
            { choices: options },
            { choices: options.slice(1) },
            {},
        ].map((row, i) => ({ id: String(i), answer, named: null, choices: [], ...row }));
        expect(Object.values(classifyTargets(rows).counts)).toEqual([1, 1, 1, 1, 1, 1]);
        expect(() => classifyTargets([...rows, rows[0]!])).toThrow("duplicate");
        expect(() => classifyTargets([{ ...rows[0]!, choices: options }])).toThrow("ambiguous");
    });
    test("seven bad outputs fail their own checks and a scoped change cannot excuse its neighbor", async () => {
        expect(await mutationChecks()).toHaveLength(7);
    });
});

test("an inventory keeps dotted names, refuses the configured tool store, and a failed freeze stays retryable", async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "archive-guard-")));
    const home = env.tools.getHome();
    try {
        const input = join(folder, "inventory.json");
        const destination = join(folder, "seal");
        const bytes = "[]";
        mkdirSync(join(folder, ".genesis-tools"));
        const row = {
            family: "orchard",
            file: "..notes.json",
            sha256: Bun.SHA256.hash(bytes, "hex"),
            bytes: bytes.length,
            type: "archived-reference-transcript",
            role: "reference-only",
        };
        writeFileSync(join(folder, row.file), bytes);
        writeFileSync(input, SafeJSON.stringify({ artifacts: [row], checkout: "a".repeat(40) }));
        expect((await inspectInventory(input)).files[0]?.status).toBe("ok");

        const stored = { ...row, file: ".genesis-tools/live.json" };
        writeFileSync(join(folder, stored.file), bytes);
        writeFileSync(input, SafeJSON.stringify({ artifacts: [stored], checkout: "a".repeat(40) }));
        env.testing.set("GENESIS_TOOLS_HOME", folder);
        await expect(inspectInventory(input)).rejects.toThrow("unsafe");
        env.testing.set("GENESIS_TOOLS_HOME", home);
        writeFileSync(input, SafeJSON.stringify({ artifacts: [row], checkout: "a".repeat(40) }));

        const freeze = () => freezeInventory({ input, destination, family: row.family });
        const copy = spyOn(fs, "copyFileSync").mockImplementationOnce(() => {
            throw new Error("disk full");
        });
        await expect(freeze()).rejects.toThrow("disk full");
        copy.mockRestore();
        expect(existsSync(destination)).toBe(false);
        expect(await freeze()).toMatchObject({ files: 1 });

        const archive = await readArchive(join(destination, "manifest.json"));
        expect(archive.referenceFor("archived-reference-transcript")).toBe(row.sha256);
        expect(archive.read("archived-reference-transcript")).toEqual([]);
        // The bytes that are parsed are checked again, not only the ones seen when the archive opened.
        chmodSync(join(destination, row.sha256), 0o600);
        writeFileSync(join(destination, row.sha256), "{}");
        expect(() => archive.read("archived-reference-transcript")).toThrow("drift");
    } finally {
        env.testing.set("GENESIS_TOOLS_HOME", home);
        removeRecursive(folder);
    }
});

test("a freeze never replaces a destination another process took, and an unused tools root stays protected", async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "archive-race-")));
    const home = env.tools.getHome();
    try {
        const input = join(folder, "inventory.json");
        const bytes = "[]";
        const row = {
            family: "orchard",
            file: "reference.json",
            sha256: Bun.SHA256.hash(bytes, "hex"),
            bytes: bytes.length,
            type: "archived-reference-transcript",
            role: "reference-only",
        };
        writeFileSync(join(folder, row.file), bytes);
        writeFileSync(input, SafeJSON.stringify({ artifacts: [row], checkout: "a".repeat(40) }));

        const taken = join(folder, "taken");
        mkdirSync(taken);
        const real = fs.existsSync;
        const seen = spyOn(fs, "existsSync").mockImplementation((path) => path !== taken && real(path));
        try {
            await expect(freezeInventory({ input, destination: taken, family: row.family })).rejects.toThrow();
        } finally {
            seen.mockRestore();
        }
        expect(fs.readdirSync(taken)).toEqual([]);
        expect(fs.readdirSync(folder).some((name) => name.startsWith("taken.partial-"))).toBe(false);

        // The configured tools home is a link and holds no store yet; the store itself is still refused.
        symlinkSync(folder, join(folder, "linked-home"));
        env.testing.set("GENESIS_TOOLS_HOME", join(folder, "linked-home"));
        await expect(
            freezeInventory({ input, destination: join(folder, ".genesis-tools"), family: row.family })
        ).rejects.toThrow("unsafe");
    } finally {
        env.testing.set("GENESIS_TOOLS_HOME", home);
        removeRecursive(folder);
    }
});

test("receipts publish together or not at all, and a baseline accepts the runs of two to four arms", async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "receipts-")));
    try {
        const audit = join(folder, "audit.json");
        const out = join(folder, "summary.json");
        expect(() => assertFreshReceipts([audit, audit])).toThrow("one file");
        writeFileSync(out, "kept");
        expect(() =>
            writeReceipts([
                { file: audit, report: 1 },
                { file: out, report: 2 },
            ])
        ).toThrow("exists");
        expect(existsSync(audit)).toBe(false);
        // The second write fails after the first published: the first one goes away again.
        const missing = join(folder, "absent", "summary.json");
        expect(() =>
            writeReceipts([
                { file: audit, report: 1 },
                { file: missing, report: 2 },
            ])
        ).toThrow();
        expect(existsSync(audit)).toBe(false);
        expect(fs.readFileSync(out, "utf8")).toBe("kept");

        const receipt = (runs: number) => ({
            pin: { input: "a", history: "b", dependencies: "c", executable: "d" },
            control: {},
            runs: Array.from({ length: runs }, () => ({ semanticHash: "e", differences: [] })),
        });
        for (const runs of [4, 6, 8]) {
            expect(priorControl.safeParse(receipt(runs)).success).toBe(true);
        }
        expect(priorControl.safeParse(receipt(5)).success).toBe(false);
        const { comparePlacement } = await import("../../../scripts/benchmarks/meetings/placement");
        await expect(
            comparePlacement({ fixture: "placement-v1", first: "local" }, { platform: "linux" })
        ).rejects.toThrow("macOS");
    } finally {
        removeRecursive(folder);
    }
});

test("seal a private source once, detect tampering, refuse shared inputs and ambiguous families", async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "archive-test-")));
    try {
        const input = join(folder, "inventory.json");
        const destination = join(folder, "seal");
        const audio = join(folder, "copy");
        const bytes = "invented";
        writeFileSync(audio, bytes);
        const row = {
            family: "orchard",
            file: "copy",
            sha256: Bun.SHA256.hash(bytes, "hex"),
            bytes: bytes.length,
            type: "source-audio",
            role: "source-candidate",
        };
        const write = (artifacts: unknown[], checkout = "a".repeat(40)) =>
            writeFileSync(input, SafeJSON.stringify({ artifacts, checkout }));
        const freeze = () => freezeInventory({ input, destination, family: row.family });
        const { env } = await import("@genesiscz/utils/env");
        const { genesisToolsDirIn } = await import("@genesiscz/utils/storage/root");
        const previous = env.tools.getHome();
        try {
            env.testing.set("GENESIS_TOOLS_HOME", folder);
            mkdirSync(genesisToolsDirIn(folder));
            write([{ ...row, file: ".genesis-tools/store" }]);
            await expect(inspectInventory(input)).rejects.toThrow("unsafe");
            write([row]);
            await expect(
                freezeInventory({ input, destination: genesisToolsDirIn(folder, "archive"), family: row.family })
            ).rejects.toThrow("unsafe");
        } finally {
            env.testing.set("GENESIS_TOOLS_HOME", previous);
        }
        const reference = "transcript-three-pass.json";
        const refBytes = '{"entries":[]}';
        const refDigest = Bun.SHA256.hash(refBytes, "hex");
        writeFileSync(join(folder, reference), refBytes);
        write([
            {
                ...row,
                file: reference,
                type: "archived-output",
                role: "reference-only",
                sha256: refDigest,
                bytes: refBytes.length,
            },
        ]);
        const archive = join(folder, "reference");
        await freezeInventory({ input, destination: archive, family: row.family });
        const verified = await readArchive(join(archive, "manifest.json"));
        expect(verified.referenceFor(reference)).toBe(refDigest);
        chmodSync(join(archive, refDigest), 0o600);
        writeFileSync(join(archive, refDigest), '{"entries":{}}');
        expect(() => verified.read(reference)).toThrow("drift");
        write([row], "");
        await expect(freeze()).rejects.toThrow();
        write([{ ...row, type: "unknown" }]);
        await expect(freeze()).rejects.toThrow();
        write([{ ...row, file: "../unlisted" }]);
        await expect(freeze()).rejects.toThrow("unsafe");
        writeFileSync(join(folder, "other"), bytes);
        write([row, { ...row, file: "other", family: "renamed" }]);
        expect((await inspectInventory(input)).families[0]?.connected).toEqual(["orchard", "renamed"]);
        await expect(freeze()).rejects.toThrow("ambiguous");
        write([row]);
        expect(await freeze()).toMatchObject({ files: 1, unique: 1 });
        await expect(freeze()).rejects.toThrow();
        writeFileSync(audio, "modified");
        expect((await inspectInventory(input)).files[0]?.status).toBe("drift");
        const copy = await readArchive(join(destination, "manifest.json"));
        expect(() => copy.read("source-audio")).toThrow("missing");
        symlinkSync(audio, join(folder, "alias"));
        write([{ ...row, file: "alias" }]);
        await expect(inspectInventory(input)).rejects.toThrow("linked");
        linkSync(audio, join(folder, "shared"));
        write([row]);
        await expect(inspectInventory(input)).rejects.toThrow("shared");
    } finally {
        removeRecursive(folder);
    }
});

describe("private same-input operation comparison", () => {
    test("isolates mutable inputs, reports absent capabilities and caches only completed independent work", async () => {
        const { ProbeSession } = await import("./engine/comparison/ProbeSession");
        const { probe } = await import("./engine/comparison/compare");
        const input = { bytes: new Uint8Array([5, 8]) };
        const session = new ProbeSession();
        let runs = 0;
        const run = async (data: typeof input) => {
            const value = data.bytes[0];
            data.bytes[0] = 42;
            runs++;
            return { kind: "ok" as const, value };
        };
        const options = {
            operation: "sample" as const,
            input,
            adapters: [
                { id: "whole-line", version: 1, run },
                { id: "clean-interior", version: 1, run },
                {
                    id: "bounded-window",
                    version: 1,
                    run: async () => ({ kind: "unavailable" as const, reason: "missing mask" }),
                },
            ],
            session,
            upstream: ["source-a"],
        };
        const first = await probe({ ...options, jobs: 2 });
        expect(first.map((r) => r.kind)).toEqual(["ok", "ok", "unavailable"]);
        expect(first[0]?.outputDigest).toEqual(first[1]?.outputDigest);
        expect(new Set(first.map((r) => r.inputDigest)).size).toBe(1);
        expect(input.bytes[0]).toBe(5);
        expect((await probe({ ...options, adapters: options.adapters.toReversed() })).map((r) => r.hit)).toEqual([
            false,
            true,
            true,
        ]);
        expect(runs).toBe(2);
        expect((await probe({ ...options, upstream: ["source-b"] })).some((r) => r.hit)).toBe(false);
        expect(runs).toBe(4);
        const plain = await probe({
            ...options,
            input: { bytes: { 0: 5, 1: 8 } },
            adapters: [
                {
                    id: "whole-line",
                    version: 1,
                    run: async () => ({ kind: "ok" as const, value: 91 }),
                },
            ],
        });
        expect(plain[0]?.inputDigest).not.toBe(first[0]?.inputDigest);
        expect(plain[0]?.hit).toBe(false);
        const interrupted = await probe({
            ...options,
            adapters: options.adapters.slice(0, 1),
            observe: () => session.invalidate(),
        });
        expect(interrupted[0]?.kind).toBe("stale");
        expect((await probe(options)).some((row) => row.hit)).toBe(false);
        // A cold key: a result the observer made stale must not be cached and then served as a hit.
        const cold = { ...options, upstream: ["source-cold"] };
        const invalidated = await probe({ ...cold, observe: () => session.invalidate() });
        expect(invalidated[0]?.kind).toBe("stale");
        expect((await probe(cold)).some((row) => row.hit)).toBe(false);
        // With one job the second arm is still queued here, so renaming it must not change what runs.
        const [running, queued] = [{ ...options.adapters[0]! }, { ...options.adapters[1]! }];
        const held = probe({ ...options, upstream: ["source-renamed"], adapters: [running, queued] });
        queued.id = running.id;
        expect((await held).map((row) => [row.id, row.hit])).toEqual([
            ["whole-line", false],
            ["clean-interior", false],
        ]);
        await expect(probe({ ...options, adapters: [options.adapters[0]!, options.adapters[0]!] })).rejects.toThrow(
            "duplicate"
        );
        await expect(probe({ ...options, expectedDigest: "changed" })).rejects.toThrow("digest");
    });
    test("a deadline, stale generation and a failing profiler leave no usable result behind", async () => {
        const { ProbeSession } = await import("./engine/comparison/ProbeSession");
        const { probe } = await import("./engine/comparison/compare");
        const session = new ProbeSession();
        const controller = new AbortController();
        let released = 0;
        const good = { id: "whole-line", version: 1, run: async () => ({ kind: "ok" as const, value: 1 }) };
        const options = { operation: "sample" as const, session, input: [1], upstream: ["a"], adapters: [good] };
        // The deadline fires only after the adapter registered its cleanup, so a slow start cannot skip it.
        const deadline = new AbortController();
        const blocked = await new ProbeSession().execute({
            key: "cleanup",
            id: "whole-line",
            operation: "sample",
            submitted: performance.now(),
            generation: 0,
            deadline: deadline.signal,
            timeoutMs: 60_000,
            run: async (scope) => {
                scope.dispose(() => {
                    released++;
                });
                queueMicrotask(() => deadline.abort());
                await new Promise<void>((resolve) =>
                    scope.signal.addEventListener("abort", () => resolve(), { once: true })
                );
                return { kind: "ok", value: 0 };
            },
        });
        expect(blocked.kind).toBe("timeout");
        expect(released).toBe(1);
        const stale = await probe({
            ...options,
            adapters: [
                {
                    ...good,
                    run: async () => {
                        session.invalidate();
                        return { kind: "ok", value: 0 };
                    },
                },
            ],
        });
        expect(stale[0]?.kind).toBe("stale");
        controller.abort();
        expect((await probe({ ...options, signal: controller.signal }))[0]?.kind).toBe("cancelled");
        const result = await probe({
            ...options,
            observe: () => {
                throw new Error("broken sink");
            },
        });
        expect(result[0]).toMatchObject({ kind: "ok", value: 1, hit: false });
        expect(
            (
                await probe({
                    ...options,
                    adapters: [
                        {
                            ...good,
                            version: 2,
                            run: async () => {
                                throw new Error("missing inputs");
                            },
                        },
                    ],
                })
            )[0]?.kind
        ).toBe("failed");
    });
});

test("comparison queue keeps its deadline when an in-process arm ignores cancellation", async () => {
    const { probe } = await import("./engine/comparison/compare");
    let otherStarted = false;
    const rows = await probe({
        operation: "sample",
        input: { line: 1 },
        upstream: ["abc"],
        timeoutMs: 20,
        jobs: 1,
        adapters: [
            { id: "whole-line", version: 1, run: () => new Promise<never>(() => {}) },
            {
                id: "clean-interior",
                version: 1,
                run: async () => {
                    otherStarted = true;
                    return { kind: "empty", reason: "none" };
                },
            },
        ],
    });
    expect(rows.map((r) => r.kind)).toEqual(["timeout", "timeout"]);
    expect(otherStarted).toBe(false);
    expect(rows[1]!.queueMs).toBeGreaterThan(rows[0]!.queueMs);
});

test("fragmentation and wrongful joins are scored separately within a single physical route", async () => {
    const { scoreExcerpts } = await import("../../../scripts/benchmarks/meetings/turn-reference");
    const references = ["a", "b", "a", null].map((speaker, i) => ({
        speaker,
        fromSample: i * 1000,
        toSample: (i + 1) * 1000,
    }));
    const predictions = ["1", "2", "3", "4"].map((group, i) => ({
        group,
        fromSample: i * 1000,
        toSample: (i + 1) * 1000,
    }));
    const rate = 1000;
    const score = (turns: typeof predictions) => scoreExcerpts({ references, turns, rate });
    expect(score(predictions)).toMatchObject({
        splits: 1,
        joins: 0,
        same: 1,
        different: 2,
        unresolved: 0,
        mixedLost: 1,
    });
    expect(score(predictions.map((t) => ({ ...t, group: "1" })))).toMatchObject({ splits: 0, joins: 2 });
    const overlap = { group: "9", fromSample: 100, toSample: 400 };
    const partial = score([...predictions, overlap, overlap, { group: "7", fromSample: 3000, toSample: 3400 }]);
    expect(partial.rows[0]).toMatchObject({ groups: 2, exclusiveGroups: 1, overlapSamples: 300, dominant: "1" });
    expect(partial.mixedLost).toBe(0);
    expect(score([])).toMatchObject({ unresolved: 3, joins: 0, splits: 0, same: 0, different: 0, mixedLost: 1 });
    expect(score([{ group: "1", fromSample: 0, toSample: 399 }]).rows[0]!.dominant).toBeNull();
    expect(
        score([
            { group: "1", fromSample: 0, toSample: 500 },
            { group: "2", fromSample: 500, toSample: 1000 },
        ]).rows[0]!.dominant
    ).toBeNull();
    expect(() => scoreExcerpts({ references: [...references, references[0]!], turns: [], rate })).toThrow();
});

test("a verified handoff needs two sequential groups and an interruption needs actual concurrency", async () => {
    const { scoreExcerpts } = await import("../../../scripts/benchmarks/meetings/turn-reference");
    const span = { fromSample: 100, toSample: 1100 };
    const sequential = [
        { fromSample: 100, toSample: 600, group: "a" },
        { fromSample: 600, toSample: 1100, group: "b" },
    ];
    const concurrent = [{ ...sequential[0]!, toSample: 800 }, sequential[1]!];
    const score = (turns: typeof sequential, interaction: "handoff" | "overlap") =>
        scoreExcerpts({
            references: [{ ...span, speaker: null, interaction }],
            turns,
            rate: 1000,
        });
    expect(score(sequential, "handoff")).toMatchObject({ handoffs: 1, missedHandoffs: 0, overlaps: 0 });
    expect(score(concurrent, "handoff").missedHandoffs).toBe(1);
    expect(
        score(
            sequential.map((t) => ({ ...t, group: "a" })),
            "handoff"
        ).missedHandoffs
    ).toBe(1);
    expect(score(sequential, "overlap")).toMatchObject({ overlaps: 1, missedOverlaps: 1, handoffs: 0 });
    expect(score(concurrent, "overlap").missedOverlaps).toBe(0);
    expect(score([], "overlap").missedOverlaps).toBe(1);
});

test("changing context preserves comparisons only on identical physical samples", async () => {
    const { comparePlacements } = await import("../../../scripts/benchmarks/meetings/turn-reference");
    const { VerifiedPcm } = await import("./engine/signal/VerifiedPcm");
    const origin = {
        sourceRevision: "a".repeat(64),
        pieceId: "fixture",
        channel: 0,
        track: "source-mic",
        decodeOrigin: "0",
        clockMapId: "clock",
        sampleRate: 1000,
        fromSample: 100,
    } as const;
    const pcm = VerifiedPcm.create(new Float32Array(2200), origin);
    const span = { fromSample: 200, toSample: 2200 };
    const shorter = VerifiedPcm.create(pcm.copySamples(span), { ...origin, fromSample: 200 });
    const probes = [
        { fromSample: 200, toSample: 1200 },
        { fromSample: 1200, toSample: 2200 },
    ];
    const arm = (signal: typeof pcm, groups: string[]) => ({
        pcm: signal,
        result: {
            kind: "ok" as const,
            overlap: "unknown" as const,
            pcmDigest: signal.address.pcmDigest,
            turns: groups.map((group, i) => ({ ...probes[i]!, group })),
        },
    });
    const left = arm(pcm, ["one", "one"]);
    const right = arm(shorter, ["4", "4"]);
    const run = (b: typeof right) => comparePlacements({ left, right: b, span, probes });
    expect(run(right)).toMatchObject({ changedPairs: 0, comparablePairs: 1, lost: 0, gained: 0, confusionSamples: 0 });
    expect(run(arm(shorter, ["4", "2"]))).toMatchObject({ changedPairs: 1, confusionSamples: 1000 });
    expect(run(arm(shorter, ["4"]))).toMatchObject({ lost: 1, comparablePairs: 0, missedSamples: 1000 });
    const changed = shorter.copySamples();
    changed[0] = 0.1;
    expect(() => run(arm(VerifiedPcm.create(changed, shorter.address), ["4", "4"]))).toThrow();
    expect(() =>
        run(arm(VerifiedPcm.create(shorter.copySamples(), { ...shorter.address, channel: 1 }), ["4", "4"]))
    ).toThrow();
    expect(() =>
        run(arm(VerifiedPcm.create(shorter.copySamples(), { ...shorter.address, clockMapId: "stale" }), ["4", "4"]))
    ).toThrow();
    expect(() => run({ ...right, result: { ...right.result, pcmDigest: "wrong" } })).toThrow();
    expect(() => comparePlacements({ left, right, span, probes: [span, span] })).toThrow();
    expect(() => comparePlacements({ left, right, span, probes: [] })).toThrow();
});

test("the sealed acoustic comparison varies one implementation at a time", async () => {
    const { compareAcoustics } = await import("../../../scripts/benchmarks/meetings/regression-probe");
    const { diarizers } = await import("./engine/diarization/registry");
    const result = await compareAcoustics();
    // Every detector a mode can bind is one arm; the replay of the provider's own turns is not a detector.
    const detectors = diarizers.ids.filter((id) => id !== "captured");
    expect(detectors).toContain("global");
    expect(result.arms.map((a) => a.name)).toEqual([
        "D0+S0",
        "D0+S1",
        "D0+S2",
        "D0+S3",
        "D0+S4",
        ...detectors.map((_, i) => `D${i + 1}+S0`),
    ]);
    expect(new Set(result.arms.map((a) => a.pcmDigest)).size).toBe(1);
    expect(result.arms.slice(5).map((a) => a.kind)).toEqual(detectors.map(() => "unavailable"));
    expect(result.arms.slice(5).map((a) => a.parts.diarize)).toEqual(detectors);
    // dominant-stretch (S4) cuts the windows of exclusive-turn (S3); only the window a line offers differs.
    expect(result.arms.slice(0, 5).map((a) => a.contaminatedSamples)).toEqual([8000, 0, 0, 0, 0]);
    expect(result.arms.slice(0, 5).map((a) => a.keptSamples)).toEqual([96000, 85440, 88000, 85440, 85440]);
    expect(result.repeatable).toBe(false);
    expect(result.samplingRepeatable).toBe(true);
    expect(result.detectionChecks.map((r) => r.status)).toEqual(detectors.map(() => "unavailable"));
});

test("detection repeats compare the input, result and models without treating a repeated failure as speech", async () => {
    const { compareDetections } = await import("../../../scripts/benchmarks/meetings/turn-reference");
    const result = {
        kind: "ok" as const,
        overlap: "unknown" as const,
        pcmDigest: "a".repeat(64),
        turns: [{ fromSample: 0, toSample: 4, group: "1" }],
    };
    expect(compareDetections(result, { ...result, child: { pid: 2, exit: 0 } })).toBe("stable");
    expect(compareDetections(result, { ...result, overlapWarnings: [{ fromSample: 1, toSample: 3 }] })).toBe("changed");
    expect(compareDetections(result, { ...result, pcmDigest: "b".repeat(64) })).toBe("changed");
    expect(compareDetections(result, { ...result, turns: [{ fromSample: 0, toSample: 3, group: "1" }] })).toBe(
        "changed"
    );
    expect(compareDetections(result, { kind: "unavailable", reason: "missing" })).toBe("changed");
    expect(
        compareDetections({ kind: "cancelled", reason: "deadline" }, { kind: "cancelled", reason: "deadline" })
    ).toBe("unavailable");
});

describe("frozen listening pages", () => {
    const pcmDigest = "d".repeat(64);
    const address = { sampleRate: 1000, fromSample: 1001, toSample: 4001, pcmDigest };
    const key = "window";
    const references = [1001, 2001, 3001].map((fromSample) => ({
        fromSample,
        toSample: fromSample + 1000,
        speaker: null,
    }));
    const ranges = references.map((r) => [r.fromSample / 1000, r.toSample / 1000] as const);

    async function fixture() {
        const { scoreListening } = await import("../../../scripts/benchmarks/meetings/listening-score");
        const { scoreExcerpts } = await import("../../../scripts/benchmarks/meetings/turn-reference");
        const runs = ["merged", "split"].map((adapter) => {
            const turns = references.map(({ fromSample, toSample }, i) => ({
                fromSample,
                toSample,
                group: adapter === "merged" ? "x" : String(i),
            }));
            return {
                key,
                adapter,
                address: { ...address },
                result: { kind: "ok" as const, turns, pcmDigest },
                repeat: { kind: "stable" as const },
            };
        });
        const observations = runs.map(({ adapter, result }) => ({
            adapter,
            rows: scoreExcerpts({ references, turns: result.turns, rate: address.sampleRate }).rows,
        }));
        const page = { key, code: "A", ranges, observations };
        return { scoreListening, runs, page };
    }

    test("counts splits and joins within pages, keeping skips and missing answers out of pairs", async () => {
        const { scoreListening, runs, page } = await fixture();
        const listening = [page, { ...page, code: "B" }, { ...page, code: "C" }];
        const answers = { A: ["1", "2", "1"], B: ["1", "1", null] };
        const [merged, split] = scoreListening({ listening, runs: [...runs, { ...runs[0]!, key: "other" }], answers });
        expect(merged!.totals).toMatchObject({ same: 2, different: 2, joins: 2, splits: 0, unresolved: 0 });
        expect(split!.totals).toMatchObject({ same: 2, different: 2, joins: 0, splits: 2, unresolved: 0 });
        expect(split!.records.map((r) => r.code)).toEqual(["A", "B"]);
        expect(split!.records[1]).toMatchObject({ answer: answers.B, splits: 1, rows: page.observations[1]!.rows });
    });

    test("distinguishes a handoff from simultaneous speech on a single range", async () => {
        const { scoreListening, runs, page } = await fixture();
        const { scoreExcerpts } = await import("../../../scripts/benchmarks/meetings/turn-reference");
        runs[0]!.result.turns[1]!.group = "y";
        runs[0]!.result.turns[0]!.toSample += 200;
        const observations = runs.map(({ adapter, result }) => ({
            adapter,
            rows: scoreExcerpts({ references: [{ ...address, speaker: null }], turns: result.turns, rate: 1000 }).rows,
        }));
        const mixed = { ...page, ranges: [[1.001, 4.001]] as const, overlap: true, observations };
        const [concurrent, sequential] = scoreListening({
            listening: [mixed, { ...mixed, code: "B" }],
            runs,
            answers: { A: "handoff", B: "overlap" },
        });
        expect(concurrent!.totals).toMatchObject({ handoffs: 1, missedHandoffs: 1, overlaps: 1, missedOverlaps: 0 });
        expect(sequential!.totals).toMatchObject({ handoffs: 1, missedHandoffs: 0, overlaps: 1, missedOverlaps: 1 });
    });

    test("refuses changed predictions even on unanswered pages and incomplete or mismatched routes", async () => {
        const { scoreListening, runs, page } = await fixture();
        const score = () => scoreListening({ listening: [page], runs, answers: {} });
        const other = runs.pop()!;
        expect(score).toThrow("adapter set");
        runs.push(other);
        other.address.fromSample--;
        expect(score).toThrow("Unpaired");
        other.address.fromSample++;
        other.result.pcmDigest = "e".repeat(64);
        expect(score).toThrow("Unpaired");
        other.result.pcmDigest = pcmDigest;
        other.result.turns[0]!.group = "changed";
        expect(score).toThrow("Frozen predictions");
    });

    test("rejects unknown pages, mismatched answers, duplicate codes and out-of-bounds intervals", async () => {
        const { scoreListening, runs, page } = await fixture();
        const input = { listening: [page], runs, answers: {} };
        expect(() => scoreListening({ ...input, answers: { B: ["1"] } })).toThrow("Unknown");
        expect(() => scoreListening({ ...input, answers: { A: ["1"] } })).toThrow("label");
        expect(() => scoreListening({ ...input, answers: { A: "overlap" } })).toThrow("label");
        expect(() => scoreListening({ ...input, listening: [page, page] })).toThrow("duplicate");
        expect(() => scoreListening({ ...input, listening: [{ ...page, ranges: [[1, 2]] }] })).toThrow("interval");
    });
});

test("the placement comparison refuses a silent failure, wrong owner, missing row, duplicate receipt or cross-owner result", async () => {
    const { checkPlacement } = await import("../../../scripts/benchmarks/meetings/placement");
    const expected = {
        outcome: "unavailable",
        owners: ["a", "b"],
        rows: ["a", "b"],
        writes: 1,
        foreign: false,
        document: "abc",
        protectedState: "def",
    };
    expect(checkPlacement(expected, { ...expected })).toEqual([]);
    for (const mutation of [
        { outcome: "silence" },
        { owners: ["a", "a"] },
        { rows: ["a"] },
        { writes: 2 },
        { foreign: true },
        { document: "changed" },
        { protectedState: "dropped" },
    ]) {
        expect(checkPlacement(expected, { ...expected, ...mutation })).toHaveLength(1);
    }
});

test("a blind recording audit compares the same intervals and separates mixed, missing and unasked rows", async () => {
    const { scoreAudit } = await import("../../../scripts/benchmarks/meetings/whole-score");
    const input = "a".repeat(64);
    const observations = Array.from({ length: 6 }, (_, index) => ({
        index,
        from: index,
        to: index + 1,
        band: "supported",
        requested: false,
        assigned: 0,
    }));
    const audit = ["legacy", "guarded", "automatic", "three-pass"].map((mode) => ({
        mode,
        input,
        rosterSize: 2,
        observations:
            mode === "three-pass"
                ? []
                : mode === "legacy"
                  ? observations
                  : observations.map((row) => ({ ...row, band: "guess", assigned: null })),
    }));
    const answers = [0, 1, "multiple", "unclear", "wrong-clip"].map((answer, index) => ({
        index,
        from: index,
        to: index + 1,
        answer,
    }));
    const scored = scoreAudit(audit, { input, answers });
    expect(scored.results[0]).toMatchObject({ correct: 1, wrong: 2, unscored: 2, unreviewed: 1 });
    expect(scored.results[2]).toMatchObject({ correct: 0, wrong: 0, withheld: 2, protectedMixed: 1, unreviewed: 1 });
    expect(scored.results[3]).toMatchObject({ pending: true });
    expect(() => scoreAudit(audit, { input, answers: [...answers, answers[0]] })).toThrow("duplicate");
    expect(() => scoreAudit(audit, { input: "b".repeat(64), answers })).toThrow("recording");
    expect(() => scoreAudit(audit, { input, answers: [{ ...answers[0], to: 0.9 }] })).toThrow("interval");
    expect(() => scoreAudit(audit, { input, answers: [{ ...answers[0], answer: 2 }] })).toThrow("interval");
    // Historical audits only knew that there was a guess. An absent key says nothing about who was shown.
    expect(scored.results[2]).toMatchObject({ guesses: { correct: 0, wrong: 0, unavailable: 3 } });
    const visible = audit.map((arm) => ({
        ...arm,
        observations: arm.observations.map((row) => (row.band === "guess" ? { ...row, guessed: 0 } : row)),
    }));
    expect(scoreAudit(visible, { input, answers }).results[2]).toMatchObject({
        correct: 0,
        wrong: 0,
        withheld: 2,
        protectedMixed: 1,
        guesses: { correct: 1, wrong: 2, unavailable: 0, onMixed: 1 },
    });
    for (const [mode, guessed] of [
        ["legacy", 1],
        ["automatic", 2],
    ] as const) {
        const corrupt = audit.map((arm) =>
            arm.mode === mode
                ? {
                      ...arm,
                      observations: arm.observations.map((row) => ({ ...row, guessed })),
                  }
                : arm
        );
        expect(() => scoreAudit(corrupt, { input, answers })).toThrow("assignments");
    }
});

test("the audit reads only a visible, unambiguous guess from the transcript", async () => {
    const { visibleGuess } = await import("../../../scripts/benchmarks/meetings/whole-score");
    expect(visibleGuess("[Alice Example: 61 %]")).toEqual({ name: "Alice Example", percent: 61 });
    expect(visibleGuess("[Alice Example]")).toEqual({ name: "Alice Example" });
    expect(visibleGuess("[A: B: 0 %]")).toEqual({ name: "A: B", percent: 0 });
    expect(visibleGuess("Alice Example")).toBeUndefined();
    expect(visibleGuess("[Alice Example: 200 %]")).toBeUndefined();
    expect(visibleGuess(null)).toBeUndefined();
});

test("historical replay admits source roster and declared seats only, never post-call answers or corrections", async () => {
    const { meetingRecordSchema } = await import("@genesiscz/utils/meetings/record");
    const { blindSourceRecord } = await import("../../../scripts/benchmarks/meetings/replay-source");
    const at = "2026-02-02T10:00:00Z";
    const source = {
        sourceMeetingId: "public",
        title: "Planning",
        start: at,
        participants: [
            { name: owner, self: true, from: ["platform-roster"] },
            { name: "Visitor Example", self: false, from: ["platform-roster"] },
        ],
        folders: [],
        speakers: [],
        transcript: [],
    };
    const original = meetingRecordSchema.parse({
        id: "historical",
        title: "Changed title",
        start: at,
        createdAt: at,
        createdBy: "new",
        project: "test",
        sources: { wisprflow: { meetingId: "public", privateNote: "answer" } },
        audio: {
            sources: {
                wisprflow: { sourceMeetingId: "public", path: "ignore", sha256: "a".repeat(64), bytes: 3, savedAt: at },
            },
        },
        speakers: { labels: { "Speaker 1": "Hidden answer" } },
        participants: [{ name: "Hidden answer", from: ["user"], self: true, stays: [{ fromSec: 55, source: "hand" }] }],
        seats: { room: [owner], remote: [{ name: "Visitor Example", label: "Hidden answer" }] },
        items: [
            {
                id: "i1",
                kind: "speaker-range",
                label: "Speaker 1",
                speaker: "Hidden answer",
                status: "confirmed",
                fromSec: 1,
                toSec: 3,
                suggestedAt: at,
                rules: [],
            },
        ],
        history: [{ command: "assign", change: "Hidden answer", at }],
    });
    const isolated = blindSourceRecord({ original, source, withSeats: false });
    expect(isolated.participants.map((p) => p.name)).toEqual([owner, "Visitor Example"]);
    expect(isolated.seats).toBeUndefined();
    expect(isolated.project).toBeUndefined();
    expect(isolated.title).toBe(source.title);
    expect(isolated.items).toEqual([]);
    expect(isolated.history).toEqual([]);
    expect(isolated.speakers.labels).toEqual({});
    const declared = blindSourceRecord({ original, source, withSeats: true });
    expect(declared.seats?.room).toEqual([owner]);
    expect(SafeJSON.stringify(declared)).not.toContain("Hidden answer");
    expect(SafeJSON.stringify(declared)).not.toContain("privateNote");
    expect(original.items[0]?.status).toBe("confirmed");
    expect(() =>
        blindSourceRecord({ original, source: { ...source, sourceMeetingId: "foreign" }, withSeats: true })
    ).toThrow("same source");
});

test("historical replay can resolve an unknown layout but cannot replace a known side or use another echo cache", async () => {
    const { replayLayout } = await import("../../../scripts/benchmarks/meetings/replay-source");
    expect(replayLayout(2, "unknown", "left-mic", false)).toBe("left-mic");
    expect(replayLayout(2, "unknown", "unknown", false)).toBe("unknown");
    expect(replayLayout(2, "right-mic", "right-mic", true)).toBe("right-mic");
    expect(() => replayLayout(2, "left-mic", "right-mic", false)).toThrow();
    expect(() => replayLayout(1, "unknown", "left-mic", false)).toThrow();
    expect(() => replayLayout(2, "unknown", "left-mic", true)).toThrow();
    expect(() => replayLayout(2, "unknown", undefined, false)).toThrow();
});
test("a listening question only covers the same label and source index at a time tie", async () => {
    const { rangeCovers } = await import("../../../scripts/benchmarks/meetings/whole-observations");
    const range = { label: "speaker", fromSec: 2, toSec: 2, evidence: { transcriptLine: 2 } };
    expect(rangeCovers(range, 2, "speaker", 2)).toBe(true);
    expect(rangeCovers(range, 1, "speaker", 2)).toBe(false);
    expect(rangeCovers(range, 2, "other", 2)).toBe(false);
    expect(rangeCovers({ ...range, toSec: 4 }, 3, "speaker", 4)).toBe(true);
    expect(rangeCovers({ ...range, toSec: 4 }, 3, "speaker", 5)).toBe(false);
});

test("a point request has a playable span, and a short representative changes the measured work", async () => {
    const { makeCall, ordinary } = await import("./testing/scenarios");
    const { localCompletionSource } = await import("./sources");
    const { OpenedMeeting } = await import("./opened-meeting");
    const { observeCall } = await import("./testing/behavior-driver");
    const { observeSpeakers } = await import("../../../scripts/benchmarks/meetings/whole-observations");
    const { store, record } = await makeCall({ scenario: ordinary, project: false });
    const base = {
        status: "suggested" as const,
        label: "Speaker 1",
        fromSec: 0,
        toSec: 0,
        suggestedAt: record.start,
        rules: [],
    };
    const measure = async (excerpt: boolean) => {
        await store.update(record.id, { command: "test", change: "request" }, (draft) => {
            draft.items = [
                {
                    ...base,
                    id: "i1",
                    kind: "speaker-range",
                    speaker: owner,
                    evidence: { transcriptLine: 0, reviewOnly: true },
                },
                {
                    ...base,
                    id: "i2",
                    kind: "question",
                    about: "speaker",
                    question: "Who speaks?",
                    choices: [owner, guest],
                    decides: ["i1"],
                    ...(excerpt && {
                        clip: { fromSec: 0, toSec: 10 },
                        evidence: {
                            review: { rank: 1, consequential: true, representative: { fromSec: 0, toSec: 2 } },
                        },
                    }),
                },
            ];
        });
        const saved = store.read(record.id)!;
        const linked = await localCompletionSource(saved, store);
        const opened = OpenedMeeting.of(store, saved, linked);
        const observed = await observeCall({ store, record: saved, linked });
        return (await observeSpeakers({ opened, record, saved, observed })).summary;
    };
    expect(await measure(false)).toMatchObject({
        questionSpanSeconds: 10,
        requestedLines: 1,
        directClipOverlaps: 1,
        unaskedWithoutSupport: 1,
        unaskedWithoutName: 1,
    });
    expect(await measure(true)).toMatchObject({ questionSpanSeconds: 2, requestedLines: 1, directClipOverlaps: 1 });
});

test("a listening reference is local to one addressed line and a grouped answer has a different grade", async () => {
    const { referenceRows } = await import("../../../scripts/benchmarks/meetings/whole-references");
    const { meetingItemSchema } = await import("@genesiscz/utils/meetings/record");
    const at = "2026-02-02T10:00:00Z";
    const transcript = [0, 1, 2].map((startSec) => ({
        startSec,
        endSec: startSec + 1,
        speaker: "Speaker",
        text: "OK",
    }));
    const base = { label: "Speaker", status: "confirmed", suggestedAt: at, fromSec: 0, toSec: 0 };
    const range = meetingItemSchema.parse({ ...base, id: "i1", kind: "speaker-range", speaker: owner });
    const question = meetingItemSchema.parse({
        ...base,
        id: "i3",
        kind: "question",
        question: "Who?",
        about: "speaker",
        answer: owner,
        choices: [owner, guest],
        decides: ["i1"],
    });
    const claim = {
        at,
        meeting: "garden",
        token: "x",
        actor: { kind: "listen" as const },
        origin: "direct" as const,
        disposition: "confirmed" as const,
    };
    const answered = { ...claim, item: question.id, target: question };
    const target = { ...claim, item: range.id, target: range, origin: "derived" as const };
    const read = (claims: Parameters<typeof referenceRows>[0]["claims"], roster = [owner, guest]) =>
        referenceRows({ claims, roster, transcript });
    expect(read([answered, target]).listen).toEqual([{ index: 0, from: 0, to: 1, answer: 0 }]);
    expect(read([answered, target], [guest, owner]).listen[0]?.answer).toBe(1);
    expect(read([answered, target], [guest]).listen).toEqual([]);
    expect(read([answered, target], [owner, owner]).listen).toEqual([]);
    expect(read([answered, { ...target, token: "older" }]).listen).toEqual([]);
    expect(read([{ ...answered, origin: "unverified" }, target]).listen).toEqual([]);
    expect(read([{ ...answered, actor: { kind: "window" } }, target]).listen).toEqual([]);
    const excerpt = (toSec: number) => ({
        ...answered,
        target: meetingItemSchema.parse({
            ...question,
            clip: { fromSec: 0, toSec: 1 },
            evidence: { review: { rank: 1, consequential: true, representative: { fromSec: 0, toSec } } },
        }),
    });
    expect(read([excerpt(1), target]).listen).toHaveLength(1);
    expect(read([excerpt(0.25), target])).toMatchObject({ listen: [], grouped: [{ index: 0, answer: 0 }] });

    // A played clip that also holds another line cannot show which voice the listener named.
    const heard = (toSec: number) =>
        read([{ ...answered, target: meetingItemSchema.parse({ ...question, clip: { fromSec: 0, toSec } }) }, target]);
    expect(heard(1).listen).toHaveLength(1);
    expect(heard(3).listen).toEqual([]);
    const several = meetingItemSchema.parse({ ...range, toSec: 2 });
    const grouped = read([answered, { ...target, target: several }]);
    expect(grouped.listen).toEqual([]);
    expect(grouped.grouped).toHaveLength(3);
    const contrary = {
        ...claim,
        item: "i2",
        target: meetingItemSchema.parse({ ...range, id: "i2", speaker: guest }),
        actor: { kind: "window" as const },
    };
    expect(read([answered, target, contrary]).listen).toEqual([]);
    expect(read([contrary]).window).toHaveLength(1);
    expect(read([{ ...contrary, origin: "agent" }]).window).toEqual([]);
});

test("the historical comparison can explain a unique account alias without merging two distinct roster positions", async () => {
    const { rosterLinks } = await import("../../../scripts/benchmarks/meetings/whole-references");
    const account = "iris.pike@example.com";
    expect(rosterLinks([owner, guest, account])).toEqual([{ account: 2, display: 1 }]);
    expect(rosterLinks([account, remote, guest])).toEqual([{ account: 0, display: 2 }]);
    expect(rosterLinks([guest, "Pike Iris"])).toEqual([]);
    expect(rosterLinks([guest, "Pike Iris", account])).toEqual([]);
    expect(rosterLinks([guest, account, "iris.pike@example.org"])).toEqual([]);
    expect(rosterLinks([guest, guest, account])).toEqual([]);
    expect(rosterLinks([owner, account])).toEqual([]);
});

test("a private history arm cannot borrow a later sample, target family or scorer payload", async () => {
    const { priorHistory } = await import("../../../scripts/benchmarks/meetings/replay-source");
    const { sourceForVoicePrint } = await import("@genesiscz/utils/meetings/voice-library");
    const target = { id: "target", start: "2026-03-05T00:00:00Z", project: "alpha" };
    const sample = {
        meeting: "earlier",
        sourceSha: "2".repeat(64),
        seat: "call" as const,
        track: "source-call" as const,
        fromSec: 3,
        toSec: 5,
        embedding: [1, 0],
        confirmedAt: "2026-03-04T00:00:00Z",
        question: "i2",
        project: "alpha",
        id: "vs_a",
        origin: "answer",
        acquiredBy: "live",
        owner: { name: "Willow Example" },
    };
    const source = sourceForVoicePrint(sample);
    const receipt = {
        kind: "learn",
        token: "t1",
        item: "i2",
        project: "alpha",
        owner: sample.owner,
        source,
        id: sample.id,
        revision: 1,
        requestDigest: "signed",
    };
    const bank = {
        version: 2,
        model: "fixture",
        revision: 1,
        receipts: [receipt],
        samples: [{ ...sample, source }],
        imports: [],
        rejected: [],
    };
    const stage = (raw: unknown) => priorHistory(raw, target, "3".repeat(64));
    expect(stage(bank).samples).toHaveLength(1);
    expect(stage(bank).receipts).toHaveLength(0);
    expect(() => stage({ ...bank, answers: ["do not copy"] })).toThrow();
    expect(() => stage({ ...bank, receipts: [] })).toThrow();
    for (const patch of [
        { confirmedAt: target.start },
        { sourceSha: "3".repeat(64) },
        { meeting: "target" },
        { source: { ...source, rootMeeting: "target" } },
        { project: "other" },
        { transferred: true },
        { acquiredBy: "migration" },
    ]) {
        expect(() => stage({ ...bank, samples: [{ ...sample, source, ...patch }] })).toThrow();
    }
    expect(() =>
        stage({ ...bank, rejected: [{ at: target.start, source, token: "t2", reason: "bad-audio" }] })
    ).toThrow();
});

test("whole-recording comparisons change one binding only and refuse ordinary homes and non-automatic calls", async () => {
    const { trialMode } = await import("../../../scripts/benchmarks/meetings/whole-variants");
    const { modes } = await import("./engine/modes");
    const { finishParamsSchema } = await import("./finish");
    const choose = (variant: string, root = "/private/tmp/meeting-replay-abcde") =>
        trialMode({ variant, scratch: root, mode: "automatic", captured: true });
    const trial = choose("clean-interior");
    expect(trial?.parts).toEqual({ ...modes.automatic.parts, sample: "clean-interior" });
    expect(Object.isFrozen(trial?.parts)).toBe(true);
    expect(modes.automatic.parts.sample).toBe("dominant-stretch");
    expect(choose("no-screen")?.parts).toEqual({ ...modes.automatic.parts, observe: "metadata-only" });
    expect(() => choose("toString")).toThrow();
    expect(() => choose("clean-interior", "/ordinary-home")).toThrow();
    for (const mode of ["three-pass", "legacy", "guarded"] as const) {
        expect(() =>
            trialMode({ variant: "clean-interior", scratch: "/private/tmp/meeting-replay-abcde", mode, captured: true })
        ).toThrow();
    }
    expect(() =>
        trialMode({
            variant: "bounded-window",
            scratch: "/private/tmp/meeting-replay-abcde",
            mode: "automatic",
            captured: false,
        })
    ).toThrow();
    expect(finishParamsSchema.safeParse({ ref: "fixture", intent: "repeat", variant: "clean-interior" }).success).toBe(
        false
    );
});
