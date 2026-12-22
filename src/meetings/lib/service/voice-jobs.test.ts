import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { waitForPath } from "@genesiscz/utils/fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { MeetingsConfigStore, meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { type MeetingRecord, MeetingStore, meetingItemSchema } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { readVoiceLibrary } from "@genesiscz/utils/meetings/voice-library";
import { addVoicePrint } from "@genesiscz/utils/meetings/voice-store";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { setConfigValue } from "../config-edit";
import { DecisionJournal } from "../decision-journal";
import { OpenedMeeting } from "../opened-meeting";
import * as voice from "../speaker-labels/voice";
import type { VoicePrintChange } from "../voice-samples";
import type { VoiceJob } from "./api";

const directActor = { kind: "cli" } as const;
/** A child that loads the meetings tool can need more than 4 s on a loaded Mac. The limit only ends one that hangs. */
const CHILD_LIMIT_MS = 30_000;
setDefaultTimeout(CHILD_LIMIT_MS + 10_000);

let previousHome: string;
beforeEach(() => {
    previousHome = env.tools.getHome();
    env.testing.set("GENESIS_TOOLS_HOME", mkdtempSync(join(tmpdir(), "receipt-rehearsal-")));
});
afterEach(() => env.testing.set("GENESIS_TOOLS_HOME", previousHome));

// A test that fails before its own `try` must not leave spies for the next test.
const openRestores: Array<() => void> = [];
afterEach(() => {
    for (const restore of openRestores.splice(0)) {
        restore();
    }
});

test("P6 naming delay reads the persisted Meetings setting and defaults old configs to one second", async () => {
    expect(meetingsConfigSchema.parse({}).meetings.voices.reproposeDelaySec).toBe(1);
    expect(
        meetingsConfigSchema.parse({ meetings: { voices: { reproposeDelaySec: 2 } } }).meetings.voices.reproposeDelaySec
    ).toBe(2);
    const store = new MeetingsConfigStore();
    await setConfigValue(store, "meetings.voices.reproposeDelaySec", 2);
    expect((await new MeetingsConfigStore().read()).meetings.voices.reproposeDelaySec).toBe(2);
    expect(meetingsConfigSchema.safeParse({ meetings: { voices: { reproposeDelaySec: -1 } } }).success).toBe(false);
});

async function rehearsalDecision() {
    const store = new MeetingStore();
    const project = "rehearsal";
    const person = "Iris Example";
    const at = "2026-01-10T09:00:00Z";
    const record = await store.create(
        {
            title: "Rehearsal",
            start: at,
            createdBy: "new",
            project,
            items: [
                meetingItemSchema.parse({
                    id: "i1",
                    kind: "speaker-range",
                    status: "suggested",
                    suggestedAt: at,
                    rules: [MeetingRule.VoiceEmbedding],
                    fromSec: 0,
                    toSec: 4,
                    label: "Speaker",
                    speaker: person,
                }),
            ],
        },
        { command: "fixture", change: "one speaker" }
    );
    const journal = new DecisionJournal({ store });
    const { entry } = await journal.apply({
        meeting: record.id,
        actor: { kind: "cli" },
        action: { kind: "confirm", items: ["i1"] },
    });
    const change: VoicePrintChange = {
        project,
        person,
        token: entry!.token,
        item: "i1",
        origin: "confirm",
        acquiredBy: "live",
        model: "test-model",
        after: {
            meeting: record.id,
            sourceSha: "fixture",
            fromSec: 0,
            toSec: 4,
            seat: "mic",
            track: "source-mic",
            embedding: [1, 0],
            confirmedAt: entry!.at,
            question: "i1",
        },
    };
    return { store, record, change };
}

function rehearsalAudio(store: MeetingStore, record: MeetingRecord, canEmbed: boolean) {
    const audio = join(store.folder(record.id), "rehearsal.wav");
    writeFileSync(audio, "one voice");
    const opened = OpenedMeeting.of(store, record);
    const spies = [
        spyOn(OpenedMeeting, "of").mockReturnValue(opened),
        spyOn(opened, "meeting").mockResolvedValue({
            sourceMeetingId: "rehearsal",
            title: "Rehearsal",
            start: record.start,
            participants: [],
            speakers: [],
            folders: [],
            transcript: [
                { speaker: "Speaker", text: "One line", startSec: 0 },
                { speaker: "Speaker", text: "Next line", startSec: 4 },
            ],
        }),
        spyOn(opened, "evidence").mockResolvedValue({
            segments: [{ startSec: 0, endSec: 10, channel: "mic" }],
            speaking: [],
            files: [],
        }),
        spyOn(opened, "energy").mockResolvedValue({}),
        spyOn(opened, "sound").mockResolvedValue({ tracks: [], slice: () => undefined }),
    ];
    const embed = spyOn(voice, "embedSeatLines").mockImplementation(async ({ lines }) => {
        if (!canEmbed) {
            throw new Error("Recovery must use its committed receipt");
        }
        return lines.map((line) => ({
            ...line,
            track: "source-mic",
            channels: [
                {
                    model: "test-model",
                    track: "raw-mic",
                    channel: 0,
                    fromSec: line.fromSec,
                    toSec: line.toSec,
                    quality: "ready",
                    embedding: [1, 0],
                    source: { audioPath: audio, size: statSync(audio).size, mtimeMs: statSync(audio).mtimeMs },
                },
            ],
        }));
    });
    const restore = () => {
        embed.mockRestore();
        for (const spy of spies.reverse()) {
            spy.mockRestore();
        }
    };
    openRestores.push(restore);
    return { embed, restore };
}

test.each(["Undo", "reject"])(
    "X6 learning and later %s refresh dependent drafts without changing unrelated projects",
    async (withdrawal) => {
        const { readLearningSnapshot } = await import("../engine/learning/profile-view");
        const { compareCorrections } = await import("../engine/learning/correction-draft");
        const { InProcessMeetingsClient } = await import("./client");
        const { MeetingVoiceJobs } = await import("./voice-jobs");
        const { store, record, change } = await rehearsalDecision();
        const rival = "Wren Example";
        const project = change.project;
        const model = "test-model";
        const config = new MeetingsConfigStore();
        const setting = "global.speakerLabels.voice.prepareCorrectionDrafts";
        const jobs = new MeetingVoiceJobs({ store, notify: () => {} });
        const client = new InProcessMeetingsClient({
            hello: { role: "window", protocol: 1 },
            deps: { store: () => store, voiceJobs: jobs },
        });
        const candidate = async (targetProject: string, scope: "all" | "project") => {
            const { id: meeting } = await store.create(
                { title: "Later rehearsal", project: targetProject, start: record.start, createdBy: "new" },
                { command: "fixture", change: "meeting" }
            );
            const { support } = readLearningSnapshot({
                store,
                meeting,
                project: targetProject,
                model,
                scope,
                policy: "current",
                owners: [{ name: rival }, { name: change.person }],
                proofs: [],
            });
            await store.update(meeting, { command: "fixture", change: "earlier prediction" }, (current) => {
                current.items = [
                    meetingItemSchema.parse({ ...record.items[0], speaker: rival, evidence: { learning: support } }),
                ];
            });
            const file = join(store.folder(meeting), "voice-correction-draft.json");
            const original = readFileSync(store.path(meeting));
            return {
                file,
                compare: () => compareCorrections({ store, meeting }),
                unchanged: () => expect(readFileSync(store.path(meeting))).toEqual(original),
            };
        };
        const audio = rehearsalAudio(store, record, true);
        try {
            for (const target of [project, "other"]) {
                addVoicePrint(
                    target,
                    rival,
                    { ...change.after, meeting: target, sourceSha: target, embedding: [0, 1] },
                    model
                );
            }
            const earlier = await candidate(project, "project");
            const other = await candidate("other", "project");
            await setConfigValue(config, setting, true);
            await jobs.discover(store.read(record.id)!);
            expect(earlier.compare()).toMatchObject({ prepared: true, changes: [{ item: "i1" }] });
            expect(existsSync(other.file)).toBe(false);
            const dependent = await candidate("other", "all");
            expect(dependent.compare().changes).toEqual([]);
            if (withdrawal === "Undo") {
                await client.call("decision.revert", { meeting: record.id, token: change.token! });
            } else {
                await client.call("decision.apply", { meeting: record.id, action: { kind: "reject", items: ["i1"] } });
            }
            expect(await waitForPath(dependent.file, { timeoutMs: 1500 })).toBe(true);
            expect(dependent.compare()).toMatchObject({ prepared: true, changes: [{ item: "i1" }] });
            expect(earlier.compare()).toMatchObject({ prepared: false, changes: [] });
            expect(existsSync(other.file)).toBe(false);
            expect(readVoiceLibrary().library.samples.map((row) => row.owner.name)).toEqual([rival, rival]);
            addVoicePrint(project, change.person, { ...change.after, meeting: "manual", sourceSha: "manual" }, model);
            const print = readVoiceLibrary().library.samples.find((row) => row.meeting === "manual")!;
            const withRival = await candidate(project, "project");
            const reject = { id: print.id, reason: "bad-audio" as const };
            await client.call("voices.reject", { ...reject, preview: true });
            expect(existsSync(withRival.file)).toBe(false);
            const rejected = await client.call("voices.reject", reject);
            if (rejected.status !== "applied") {
                throw new Error("Missing voice correction receipt");
            }
            expect(withRival.compare()).toMatchObject({ prepared: true, changes: [{ item: "i1" }] });
            await setConfigValue(config, setting, false);
            const listing = spyOn(store, "listBounded");
            try {
                await jobs.refreshDrafts(new Set([rejected.token]));
                expect(listing).not.toHaveBeenCalled();
            } finally {
                listing.mockRestore();
            }
            await client.call("voices.undo", { token: rejected.token });
            expect(withRival.compare()).toMatchObject({ prepared: false, changes: [] });
            for (const target of [earlier, dependent, other, withRival]) {
                target.unchanged();
            }
        } finally {
            jobs.stop();
            client.close();
            audio.restore();
        }
    }
);

test.each(["before library", "after library", "after journal"] as const)(
    "P6 recovers after a publishing process stops %s",
    async (cut) => {
        const { store, record, change } = await rehearsalDecision();
        const child = Bun.spawn(
            [
                process.execPath,
                "-e",
                `
            import { existsSync } from "node:fs";
            import { join } from "node:path";
            import { atomicWriteIo } from "./src/utils/storage/atomic-file";
            import { DecisionJournal } from "./src/meetings/lib/decision-journal";
            import { MeetingStore } from "./src/utils/meetings/record";
            const { cut, change } = await Bun.stdin.json();
            class StoppingJournal extends DecisionJournal {
                appendVoiceReceipts(meeting, rows) {
                    if (cut === "after library") process.kill(process.pid, "SIGKILL");
                    super.appendVoiceReceipts(meeting, rows);
                    if (cut === "after journal") process.kill(process.pid, "SIGKILL");
                }
            }
            const store = new MeetingStore();
            await store.withRecords({ ids: [change.after.meeting], fn: async () => {
                if (cut === "before library") {
                    const write = atomicWriteIo.writeSync;
                    atomicWriteIo.writeSync = (...args) => {
                        if (existsSync(join(store.folder(change.after.meeting), "voice-learning-pending.json"))) {
                            process.kill(process.pid, "SIGKILL");
                        }
                        return write(...args);
                    };
                }
                new StoppingJournal({store}).publishBackfilledVoices(change.after.meeting, [change], false);
                throw new Error("Publication returned without reaching the requested crash point");
            } });
        `,
            ],
            {
                stdin: new Blob([SafeJSON.stringify({ cut, change })]),
                stdout: "ignore",
                stderr: "pipe",
                // The child's store must be this test's home; without it the child opened the real meetings store.
                env: { ...process.env, GENESIS_TOOLS_HOME: env.tools.getHome() },
            }
        );
        // A regression that stalls publication before the crash point must not leave the child holding the fixture's
        // locks: the child is killed and reaped when the limit passes.
        const deadlineMs = CHILD_LIMIT_MS;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const reached = await Promise.race([
            child.exited.then(() => true),
            new Promise<boolean>((resolve) => {
                timer = setTimeout(() => resolve(false), deadlineMs);
            }),
        ]);
        clearTimeout(timer);

        if (!reached) {
            child.kill("SIGKILL");
            await child.exited;
            throw new Error(`the publishing process did not reach the crash point "${cut}" within ${deadlineMs} ms`);
        }

        expect(child.signalCode).toBe("SIGKILL");
        expect(existsSync(join(store.folder(record.id), "voice-learning-pending.json"))).toBe(true);
        expect(existsSync(join(store.folder(record.id), "voice-backfill.ndjson"))).toBe(cut === "after journal");
        const reopened = new DecisionJournal({ store: new MeetingStore() });
        if (cut === "before library") {
            expect(reopened.read(record.id)[0]?.voices).toBeUndefined();
            expect(readVoiceLibrary().library.samples).toEqual([]);
        } else {
            expect(reopened.read(record.id)[0]?.voices?.[0]?.id).toBe(readVoiceLibrary().library.samples[0]?.id);
        }
        const { embed, restore } = rehearsalAudio(store, record, cut === "before library");
        const { MeetingVoiceJobs } = await import("./voice-jobs");
        const jobs = new MeetingVoiceJobs({ store: new MeetingStore(), notify: () => {} });
        try {
            await jobs.discover(new MeetingStore().read(record.id)!);
            expect(embed).toHaveBeenCalledTimes(cut === "before library" ? 1 : 0);
            const receipts = readVoiceLibrary().library.receipts.filter((r) => r.kind === "learn");
            expect(receipts).toHaveLength(1);
            expect(readFileSync(join(store.folder(record.id), "voice-backfill.ndjson"), "utf8")).toContain(
                receipts[0]!.id
            );
            await reopened.revert({ meeting: record.id, token: change.token!, actor: { kind: "cli" } });
            expect(readVoiceLibrary().library.samples).toEqual([]);
        } finally {
            jobs.stop();
            restore();
        }
    }
);

test.each(["releases", "times out"] as const)(
    "P6 publication waits for a live library writer that %s",
    async (outcome) => {
        const { store, record } = await rehearsalDecision();
        const { embed, restore } = rehearsalAudio(store, record, true);
        const waiting = Promise.withResolvers<void>();
        const events: VoiceJob[] = [];
        const { MeetingVoiceJobs } = await import("./voice-jobs");
        const jobs = new MeetingVoiceJobs({
            store: new MeetingStore(),
            notify: (job) => {
                events.push(job);
                if (job.progress.step === "Waiting for the voice library") {
                    waiting.resolve();
                }
            },
        });
        try {
            const lock = toolDataDir("meetings", "voice-library", "library.json.claim-arbitration.lock");
            const held = await withFileLock(lock, async () => {
                const publication = jobs.discover(store.read(record.id)!);
                if (!publication) {
                    throw new Error("Expected the confirmed decision to start a job");
                }
                if (outcome === "releases") {
                    await Promise.race([
                        waiting.promise,
                        publication.then(() => {
                            throw new Error("Publication finished while another writer held the library");
                        }),
                    ]);
                } else {
                    await expect(publication).rejects.toThrow("Learning remains pending for the next service start");
                    expect(events.at(-1)?.state).toBe("failed");
                }
                expect(events.some((event) => event.progress.step === "Waiting for the voice library")).toBe(true);
                expect(events.some((event) => event.state === "done")).toBe(false);
                expect(embed).toHaveBeenCalledTimes(1);
                expect(existsSync(join(store.folder(record.id), "voice-learning-pending.json"))).toBe(true);
                expect(readVoiceLibrary().library.samples).toHaveLength(0);
                return { publication };
            });
            if (outcome === "releases") {
                await held.publication;
                expect(events.at(-1)?.state).toBe("done");
                expect(embed).toHaveBeenCalledTimes(1);
            } else {
                jobs.stop();
                const next = new MeetingVoiceJobs({ store: new MeetingStore(), notify: () => {} });
                try {
                    await next.discover(new MeetingStore().read(record.id)!);
                    expect(next.list()[0]?.state).toBe("done");
                } finally {
                    next.stop();
                }
            }
            const { library } = readVoiceLibrary();
            expect(library.samples).toHaveLength(1);
            expect(library.receipts.filter((receipt) => receipt.kind === "learn")).toHaveLength(1);
            const reopen = new DecisionJournal({ store: new MeetingStore() });
            expect(reopen.read(record.id)[0]?.voices?.map((voice) => voice.id)).toEqual([library.samples[0]!.id]);
            expect(
                readFileSync(join(store.folder(record.id), "voice-backfill.ndjson"), "utf8")
                    .trim()
                    .split("\n")
            ).toHaveLength(1);
            expect(existsSync(join(store.folder(record.id), "voice-learning-pending.json"))).toBe(false);
        } finally {
            jobs.stop();
            restore();
        }
    },
    15_000
);

test("T6 restart reconciles two committed prints after only the first receipt was appended", async () => {
    const { store, record, change: first } = await rehearsalDecision();
    const meeting = record.id;
    const receiptPath = join(store.folder(meeting), "voice-backfill.ndjson");
    const intentPath = join(store.folder(meeting), "voice-learning-pending.json");
    await store.update(meeting, { command: "fixture", change: "a second clip" }, (next) => {
        next.items.push(
            meetingItemSchema.parse({
                id: "i2",
                kind: "speaker-range",
                status: "suggested",
                suggestedAt: record.start,
                rules: [MeetingRule.VoiceEmbedding],
                fromSec: 4,
                toSec: 9,
                label: "Speaker",
                speaker: "Vale Example",
            })
        );
    });
    const confirm = { kind: "confirm" as const, items: ["i2"] };
    const disconnected = new DecisionJournal({
        store,
        onApplied: () => {
            throw new Error("response lost after save");
        },
    });
    await expect(disconnected.apply({ meeting, actor: directActor, action: confirm })).rejects.toThrow(
        "response lost after save"
    );
    const journal = new DecisionJournal({ store: new MeetingStore() });
    const [persisted] = journal.read(meeting);
    expect(persisted).toMatchObject({ action: confirm, actor: directActor, decided: ["i2"] });
    expect(store.read(meeting)?.items[1]?.decision?.token).toBe(persisted!.token);
    expect((await journal.apply({ meeting, actor: directActor, action: confirm })).entry).toBeUndefined();
    // The same call with the lost response's token answers the saved entry and writes no second row.
    expect(
        (await journal.apply({ meeting, actor: directActor, action: confirm, retryToken: persisted!.token })).entry
    ).toEqual(persisted);
    expect(journal.read(meeting).map((entry) => entry.token)).toEqual([persisted!.token, first.token!]);

    const second: VoicePrintChange = {
        ...first,
        token: persisted!.token,
        item: "i2",
        person: "Vale Example",
        after: { ...first.after, fromSec: 4, toSec: 9, embedding: [0, 1], confirmedAt: persisted!.at, question: "i2" },
    };
    const child = Bun.spawn(
        [
            process.execPath,
            "-e",
            `
        import { DecisionJournal } from "./src/meetings/lib/decision-journal";
        import { MeetingStore } from "./src/utils/meetings/record";
        const { meeting, changes } = await Bun.stdin.json();
        class CutJournal extends DecisionJournal {
            appendVoiceReceipts(meeting, rows) {
                if (rows.length !== 2) throw new Error("Expected two committed prints at the crash point");
                super.appendVoiceReceipts(meeting, rows.slice(0, 1));
                process.kill(process.pid, "SIGKILL");
            }
        }
        const store = new MeetingStore();
        await store.withRecords({ ids: [meeting], fn: async () => {
            new CutJournal({ store }).publishBackfilledVoices(meeting, changes, false);
            throw new Error("The requested crash point was missed");
        } });
    `,
        ],
        {
            stdin: new Blob([SafeJSON.stringify({ meeting, changes: [first, second] })]),
            stdout: "ignore",
            stderr: "inherit",
            env: { ...process.env, GENESIS_TOOLS_HOME: env.tools.getHome() },
        }
    );
    const deadline = setTimeout(() => child.kill("SIGKILL"), CHILD_LIMIT_MS);
    try {
        await child.exited;
    } finally {
        clearTimeout(deadline);
    }
    expect(child.signalCode).toBe("SIGKILL");
    expect(existsSync(intentPath)).toBe(true);
    const receiptLines = () => readFileSync(receiptPath, "utf8").trim().split("\n");
    const before = readVoiceLibrary().library;
    const [iris, vale] = before.samples;
    expect(before.samples).toMatchObject([
        { owner: { name: first.person }, question: "i1", fromSec: 0, toSec: 4 },
        { owner: { name: second.person }, question: "i2", fromSec: 4, toSec: 9 },
    ]);
    expect(iris!.id).not.toEqual(vale!.id);
    expect(before.receipts).toMatchObject([
        { id: iris!.id, token: first.token!, item: "i1", source: iris!.source },
        { id: vale!.id, token: second.token!, item: "i2", source: vale!.source },
    ]);
    expect(receiptLines()).toHaveLength(1);
    expect(receiptLines()[0]).toContain(iris!.id);
    expect(receiptLines()[0]).not.toContain(vale!.id);
    const { embed, restore } = rehearsalAudio(store, store.read(meeting)!, false);
    const { MeetingVoiceJobs } = await import("./voice-jobs");
    const restarted = new MeetingVoiceJobs({ store: new MeetingStore(), notify: () => {} });
    try {
        await restarted.discover(store.read(meeting)!);
        expect(restarted.discover(store.read(meeting)!)).toBeUndefined();
        expect(embed).not.toHaveBeenCalled();
        expect(existsSync(intentPath)).toBe(false);
        expect(readVoiceLibrary().library).toEqual(before);
        expect(receiptLines()).toHaveLength(2);
        expect(
            journal.read(meeting).map(({ token, voices }) => ({ token, ids: voices?.map((row) => row.id) }))
        ).toEqual([
            { token: second.token!, ids: [vale!.id] },
            { token: first.token!, ids: [iris!.id] },
        ]);

        const undo = { meeting, token: first.token!, items: ["i1"], actor: directActor };
        const changed = await journal.revert(undo);
        expect(changed.entry?.changes.map((row) => row.id)).toEqual(["i1"]);
        const afterUndo = readVoiceLibrary().library;
        expect(afterUndo.samples).toEqual([vale!]);
        expect(afterUndo.receipts).toMatchObject([{ id: iris!.id, active: false }, { id: vale!.id }]);
        expect((await new DecisionJournal({ store: new MeetingStore() }).revert(undo)).entry).toBeUndefined();
        expect(readVoiceLibrary().library).toEqual(afterUndo);
        expect(journal.read(meeting).map((entry) => entry.token)).toEqual([
            changed.entry!.token,
            second.token!,
            first.token!,
        ]);
    } finally {
        restarted.stop();
        restore();
    }
});
