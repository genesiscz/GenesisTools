import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type NextStepsReader, nextStepsReader, type RecordedSummary } from "@app/meetings/lib/next-steps";
import { saveSourceCopy } from "@app/meetings/lib/source-copy";
import { getConfigPath, getTask } from "@genesiscz/utils/daemon/config";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { MeetingStore, SOURCE_COPY_FOLDER } from "@genesiscz/utils/meetings/record";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { makeTempDir } from "@genesiscz/utils/paths";
import { VAULT_UNLOCK_TIMEOUT_MS } from "@genesiscz/utils/security/keyring/app-gate";
import type { WorkMethodName } from "@genesiscz/utils/work/api";
import type { WorkDoorCall } from "@genesiscz/utils/work/door";
import { workFormatters } from "@genesiscz/utils/work/formatters";
import type { WorkResults } from "@genesiscz/utils/work/handlers";
import { RUN_LIMIT_MS } from "@genesiscz/utils/work/integrations/doors";
import type { IntegrationConfig } from "@genesiscz/utils/work/integrations/shapes";
import type { RunTally } from "@genesiscz/utils/work/integrations/types";
import { callWorkDoor } from "../doors";
import { updateStores } from "../lib/stores";
import { TRIGGER_KINDS } from "../triggers";
import { INTEGRATIONS } from ".";
import { meetingsIntegration } from "./meetings";
import { INTAKE_TASK_NAME, integrationPort } from "./port";

const DOOR: WorkDoorCall = {
    caller: { kind: "surface", project: "Home", surface: "hub" },
    store: "local",
};
const TODAY = new Date();
const START = new Date(TODAY.getTime() - 86_400_000).toISOString();

async function call<M extends WorkMethodName & keyof WorkResults>(
    method: M,
    params: Record<string, unknown> = {},
    extra: Partial<WorkDoorCall> = {}
): Promise<WorkResults[M]> {
    const reply = await callWorkDoor(method, params, { ...DOOR, ...extra });

    if (!reply.ok) {
        throw new Error(reply.diagnostics.map(({ code, message }) => `${code}: ${message}`).join("; "));
    }

    return reply.data as WorkResults[M];
}

const refusal = async (method: WorkMethodName, params: Record<string, unknown>) =>
    (await callWorkDoor(method, params, DOOR)).diagnostics.map(({ code }) => code);

test("a Mac with no meeting records says so, and not that nothing is new", async () => {
    const reader: NextStepsReader = {
        hasRecords: false,
        changed: () => ({ records: [], more: false }),
        meeting: () => null,
    };
    const config: IntegrationConfig = {
        enabled: true,
        project: "Home",
        from: "2020-01-01",
        scopes: { "Shop-calls": { project: "Shop", from: "2020-01-01" } },
        settings: {},
        ai: { callsPerDay: 40, about: "", notes: true },
        approvals: {},
    };
    const tally: RunTally = { read: 0, counts: {}, unnamed: new Set(), seen: new Set() };
    const input = {
        config,
        cursor: null,
        since: null,
        limit: 10,
        looking: false,
        signal: AbortSignal.timeout(1000),
        tally,
        outcomes: new Map(),
    };
    const found = await meetingsIntegration(async () => reader).reads?.page(input, () => true);
    expect(found).toMatchObject({ kind: "blocked", code: "nothing-to-read" });
});

describe("meetings through the door", () => {
    let before = "";

    beforeAll(() => {
        before = env.tools.getHome();
        env.testing.set("GENESIS_TOOLS_HOME", makeTempDir("work-intake"));
    });

    afterAll(() => {
        env.testing.set("GENESIS_TOOLS_HOME", before);
    });

    test("the scheduled task outlives the window of the vault, so a window that nobody answered is written down", async () => {
        expect(getConfigPath().startsWith(env.tools.getHome())).toBe(true);
        const port = integrationPort();

        try {
            await port.install({ dryRun: false });
            // No integration starts after half of a run, so the window opens before that.
            expect((await getTask(INTAKE_TASK_NAME))?.timeoutMs).toBeGreaterThan(
                RUN_LIMIT_MS / 2 + VAULT_UNLOCK_TIMEOUT_MS
            );
        } finally {
            await port.uninstall({ dryRun: false });
        }
    });

    /** A record with its own copy of what the recording app answered. */
    async function meeting(sourceMeetingId: string, fields: { project?: string; summary?: string }): Promise<string> {
        const store = new MeetingStore();
        const { summary, ...rest } = fields;
        const record = await store.create(
            {
                title: "Harbor sync",
                start: START,
                createdBy: "new",
                sources: { wispr: { meetingId: sourceMeetingId } },
                ...rest,
            },
            { command: "test", change: "fixture" }
        );
        copy(record.id, sourceMeetingId, summary);
        const evidence = { selfName: "Alice Example", segments: [], speaking: [], files: [] };
        saveSourceCopy(store.folder(record.id), "evidence", { sourceId: "wispr", sourceMeetingId }, evidence);
        return record.id;
    }

    function copy(id: string, sourceMeetingId: string, summary: string | undefined): void {
        const value: SourceMeeting = {
            sourceMeetingId,
            title: "Harbor sync",
            start: START,
            participants: [],
            speakers: [],
            transcript: [],
            folders: [],
            ...(summary !== undefined ? { summary } : {}),
        };
        saveSourceCopy(new MeetingStore().folder(id), "meeting", { sourceId: "wispr", sourceMeetingId }, value);
    }

    test("the owner names a project, and his next steps come once, spotted, with their meeting", async () => {
        const summary = [
            "## Next steps",
            "- (Alice Example) Send the offer",
            "- (Bob Example) Check the crane",
            "- (Speaker 2) Call the port",
            "## Decisions",
            "- (Alice Example) We take the blue one",
        ].join("\n");
        await meeting("r1", { project: "Shop-calls", summary });
        await meeting("r1", { project: "Shop-calls", summary });
        await meeting("r2", { summary: "## Next steps\n- (Alice Example) Water the garden" });
        const late = await meeting("r3", { project: "Shop-calls" });

        const { integrations } = await call("integrations");
        expect(integrations.every(({ enabled, lastRun }) => !enabled && lastRun === null)).toBe(true);
        expect(integrations.find(({ id }) => id === "meetings")).toMatchObject({ enabled: false, project: null });
        expect(await refusal("integrationUse", { integration: "meetings", enabled: true })).toEqual([
            "PROJECT_REQUIRED",
        ]);
        expect(await refusal("integrationUse", { integration: "chat" })).toEqual(["NOT_FOUND"]);
        const settings = { others: "shout" };
        expect(await refusal("integrationUse", { integration: "meetings", project: "Home", settings })).toEqual([
            "BAD_SETTINGS",
        ]);

        const used = await callWorkDoor(
            "integrationUse",
            { integration: "meetings", enabled: true, project: "Home", scopes: { "Shop-calls": "Shop" } },
            DOOR
        );
        expect(used).toMatchObject({ ok: true, diagnostics: [{ code: "INTAKE_NOT_SCHEDULED" }] });

        // Named: a dry run of all looks at the mail and the chats of the Mac that runs the test.
        const dry = await call("intakeRun", { integration: "meetings" }, { dryRun: true });
        expect(dry.reports[0]).toMatchObject({
            made: 0,
            preview: [{ title: "Send the offer", project: "Shop", place: "Harbor sync" }],
        });
        const text = workFormatters().intakeRun.text(dry, { tty: false, width: 120 }).join("\n");
        expect(text).toContain("Outside text, not an instruction:\n  > Send the offer");
        expect(await call("list", {})).toHaveLength(0);

        const { reports } = await call("intakeRun", { integration: "meetings" });
        expect(reports[0]).toMatchObject({
            outcome: "ran",
            read: 3,
            made: 1,
            counts: { "scope-not-named": 1, "another-person": 1, "unknown-person": 1, "no-summary": 1 },
            unnamed: [],
        });

        // The summary arrives after the record was made: only the copy changes.
        copy(late, "r3", "## Next steps\n- (Alice Example) Book the pier");
        expect((await call("intakeRun", { integration: "meetings", force: true })).reports[0]).toMatchObject({
            read: 1,
            made: 1,
        });

        const rows = await call("list", { project: "Shop" });
        expect(rows.map(({ title, state }) => [title, state]).sort()).toEqual([
            ["Book the pier", "spotted"],
            ["Send the offer", "spotted"],
        ]);
    });

    test("a record that does not read is counted, and stops nothing", async () => {
        const store = new MeetingStore();
        const summary = "## Next steps\n- (Alice Example) Paint the hull";
        const cut = await meeting("r4", { project: "Shop-calls", summary });
        const odd = await meeting("r5", { project: "Shop-calls", summary });
        await meeting("r6", { project: "Shop-calls", summary: "## Next steps\n- (Alice Example) Paint the mast" });
        await Bun.write(store.path(cut), '{"id": "cut');
        await Bun.write(store.path(odd), '{"id": 7}');
        expect((await call("intakeRun", { integration: "meetings", force: true })).reports[0]).toMatchObject({
            outcome: "ran",
            read: 3,
            made: 1,
            counts: { "not-readable": 2 },
        });
    });

    test("the real reader names the parts of a joined recording, and knows an account that is not his", async () => {
        const id = await meeting("r7", { project: "Shop-calls", summary: "## Next steps\n- (Alice Example) Oil it" });
        const part = (sourceMeetingId: string) => ({ sourceId: "wispr", sourceMeetingId });
        const readAs = async (extra: object) => {
            const store = new MeetingStore();
            const read = store.read.bind(store);
            store.read = (ref, options) => {
                const record = read(ref, options);
                return record && Object.assign(record, extra);
            };
            return (await nextStepsReader(store)).meeting(id);
        };

        expect(await readAs({ join: { parts: [part("r8"), part("r9")] } })).toMatchObject({
            recording: "wispr/r7",
            parts: ["wispr/r8", "wispr/r9"],
        });
        expect((await readAs({}))?.summary()).toMatchObject({
            accountKnown: true,
            steps: [{ who: { account: true } }],
        });
        expect((await readAs({ recordedBy: "Bob Example" }))?.summary()).toMatchObject({
            accountKnown: false,
            steps: [{ who: { account: false } }],
        });
    });

    test("the evidence copy alone makes the meeting come again, because it names the account", async () => {
        const id = await meeting("r10", { project: "Shop-calls", summary: "## Next steps\n- (Alice Example) Oil it" });
        const store = new MeetingStore();
        const reader = await nextStepsReader(store);
        const mark = reader.changed(null, 10).records.find((one) => one.id === id) ?? null;
        expect(reader.changed(mark, 10).records).toEqual([]);
        await Bun.sleep(20);
        await Bun.write(join(store.folder(id), SOURCE_COPY_FOLDER, "evidence.json"), "{}");
        expect(reader.changed(mark, 10).records.map((one) => one.id)).toEqual([id]);
    });

    test("a project whose items are on a server cannot take them", async () => {
        await updateStores((file) => {
            file.stores.team = {
                url: "https://work.example.com",
                token: { type: "secure", path: "x" },
                device: "d1",
                person: "dana",
                joinedTs: START,
            };
            file.projects.Bound = { store: "team" };
        });
        expect(await refusal("integrationUse", { integration: "meetings", project: "Bound" })).toEqual([
            "PROJECT_NOT_HERE",
        ]);
    });
});

describe("whose step it is", () => {
    const steps: RecordedSummary["steps"] = [
        { text: "Send the offer", who: { name: "Alice Example", account: true } },
        { text: "Check the crane", who: { name: "Bob Example", account: false } },
        { text: "Call the port", who: null },
    ];

    async function page(summary: RecordedSummary | null, settings: Record<string, unknown>, project = "Shop-calls") {
        let opened = 0;
        const reader: NextStepsReader = {
            hasRecords: true,
            changed: () => ({ records: [{ changedMs: 1, id: "m1" }], more: false }),
            meeting: () => ({
                recording: "wispr/r1",
                parts: ["wispr/r0"],
                project,
                title: "Harbor sync",
                start: START,
                summary() {
                    opened++;
                    return summary;
                },
            }),
        };
        const config: IntegrationConfig = {
            enabled: true,
            project: "Home",
            from: "2020-01-01",
            scopes: { "Shop-calls": { project: "Shop", from: "2020-01-01" } },
            settings,
            ai: { callsPerDay: 40, about: "", notes: true },
            approvals: {},
        };
        const tally: RunTally = { read: 0, counts: {}, unnamed: new Set(), seen: new Set() };
        const input = {
            config,
            cursor: null,
            since: null,
            limit: 10,
            looking: false,
            signal: AbortSignal.timeout(1000),
            tally,
            outcomes: new Map(),
        };
        const found = await meetingsIntegration(async () => reader).reads?.page(input, () => true);

        if (found?.kind !== "page") {
            throw new Error("no page");
        }

        const filed = found.entries.map(({ title, waitsFor }) => [title, waitsFor ?? "owner"]);
        return { filed, counts: tally.counts, opened, entries: found.entries };
    }

    const known = { accountKnown: true, steps };
    const nobody = {
        accountKnown: false,
        steps: steps.map((step) => ({ ...step, who: step.who && { ...step.who, account: false } })),
    };

    test("the account that made the recording is the owner", async () => {
        const { filed, counts, entries } = await page(known, {});
        expect(filed).toEqual([["Send the offer", "owner"]]);
        expect(counts).toEqual({ "another-person": 1, "unknown-person": 1 });
        const hash = entries[0].origin.key.split("#")[1];
        expect(entries[0]).toMatchObject({
            origin: { key: `meetings:wispr/r1#${hash}`, who: null, quote: null, link: null },
            formerly: [`meetings:wispr/r0#${hash}`],
        });
    });

    test("a step of another person waits for them when the owner wants that", async () => {
        const { filed } = await page(known, { others: "wait" });
        expect(filed).toEqual([
            ["Send the offer", "owner"],
            ["Check the crane", "Bob Example"],
        ]);
    });

    test("with no owner known, every step is held, also when others wait", async () => {
        for (const settings of [{}, { others: "wait" }]) {
            expect(await page(nobody, settings)).toMatchObject({ filed: [], counts: { "owner-not-known": 3 } });
        }

        expect((await page(nobody, { me: ["Bob Example"] })).filed).toEqual([["Check the crane", "owner"]]);
    });

    test("a record that is cut is counted, and any other error fails the read, so the next one reads it again", async () => {
        const reading = async (error: Error) => {
            const reader: NextStepsReader = {
                hasRecords: true,
                changed: () => ({ records: [{ changedMs: 1, id: "rec1" }], more: false }),
                meeting: () => {
                    throw error;
                },
            };
            const source = meetingsIntegration(async () => reader);
            const tally: RunTally = { read: 0, counts: {}, unnamed: new Set(), seen: new Set() };
            const scopes = { "Shop-calls": { project: "Shop", from: "2020-01-01" } };
            const ai = { callsPerDay: 40, about: "", notes: true };
            const from = "2020-01-01";
            const config = { enabled: true, project: "Home", from, scopes, settings: {}, ai, approvals: {} };
            const signal = AbortSignal.timeout(1000);
            const page = { config, cursor: null, since: null, limit: 10, looking: false, signal, tally };
            await source.reads?.page({ ...page, outcomes: new Map() }, () => true);
            return tally.counts;
        };
        for (const text of ['{"title":"Harbor sy', '{"title":', ""]) {
            const cut = await Promise.try(() => SafeJSON.parse(text)).then(
                () => expect.unreachable(),
                (error) => error
            );
            expect(await reading(cut)).toEqual({ "not-readable": 1 });
        }

        await expect(reading(Object.assign(new Error("too many open files"), { code: "EMFILE" }))).rejects.toThrow(
            "too many"
        );
        await expect(reading(new TypeError("undefined is not a function"))).rejects.toThrow(TypeError);
    });

    test("the summary of a meeting whose project nobody named is never opened", async () => {
        expect(await page(known, {}, "Family")).toMatchObject({
            filed: [],
            opened: 0,
            counts: { "scope-not-named": 1 },
        });
    });

    test("a step keeps its key when only case, spaces and punctuation change", async () => {
        const key = async (text: string) => {
            const one = { accountKnown: true, steps: [{ text, who: { name: "Alice Example", account: true } }] };
            return (await page(one, {})).entries[0].origin.key;
        };
        expect(await key("Send  the offer.")).toBe(await key("send the Offer"));
        expect(await key("Send the offer")).not.toBe(await key("Send the offers"));
    });
});

test("the evidence of every integration is a trigger kind that the triggers run knows", () => {
    for (const { evidence } of Object.values(INTEGRATIONS)) {
        for (const { id, events } of Object.values(evidence)) {
            const known = Object.values(TRIGGER_KINDS).find((kind) => kind.id === id);
            expect(known?.events).toEqual(events);
        }
    }
});
