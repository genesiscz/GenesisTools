import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetBuiltInPluginsForTest } from "@genesiscz/utils/ai/providers/plugins";
import { _resetPluginsForTest, registerPlugin } from "@genesiscz/utils/ai/providers/registry";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import {
    acknowledgeSessionMessage,
    cancelSessionMessage,
    enqueueSessionMessage,
    findKeyedSessionMessage,
    listSessionMessageOutcomes,
    listSessionMessages,
    offerSessionMessage,
    sessionMessageTextHash,
} from "./message-queue";
import { resolveHistoryProvider } from "./provider";
import { readSessionsContinuedIn } from "./session-backward";
import {
    classifiesNoPath,
    noAnalysis,
    noBackwardRead,
    noChangesWindow,
    noContinuedIn,
    noCurrentModel,
    noLastPrompt,
    noMetadata,
    noMidWork,
    noRecordRead,
    noRecordScan,
    noRowAnchors,
    noSessionChanges,
    noSpawnLink,
    noStatistics,
    noToolCalls,
    noWorkflows,
} from "./testing/no-backward-read";

afterEach(() => {
    _resetPluginsForTest();
    _resetBuiltInPluginsForTest();
});

test("a registered fourth history provider can be resolved without an account alias", async () => {
    let discoveryFails = false;
    registerPlugin({
        id: "fixture-sub",
        kind: "subscription",
        capabilities: new Set(),
        credential: { fields: [], envKeys: [] },
        async bind() {
            throw new Error("History discovery must not bind credentials");
        },
        codingAgent: {
            kind: "fixture",
            parserVersion: "1",
            dialog: {
                eventLogPath: () => null,
                openPermission: () => null,
                sessionAlive: () => null,
                registryDirectory: () => null,
                pendingCall: () => null,
            },
            windowTurns: () => [],
            windowRow: () => null,
            readBackward: noBackwardRead,
            continuedIn: noContinuedIn,
            currentModel: noCurrentModel,
            lastPrompt: noLastPrompt,
            midWork: noMidWork,
            readSpawnLink: noSpawnLink,
            scanInsights: () => ({ native: null, defaultModel: null }),
            classifyPath: classifiesNoPath,
            readChangesWindow: noChangesWindow("test reader"),
            activeSince: () => ({ supported: false, reason: "test reader" }),
            readChanges: noSessionChanges,
            readToolCalls: noToolCalls,
            rowAnchors: noRowAnchors,
            analysis: noAnalysis,
            readMetadata: noMetadata,
            scan: noRecordScan,
            readRecords: noRecordRead,
            readStatistics: noStatistics,
            workflows: noWorkflows,
            readTurnBoundary: async () => null,
            readForward: async () => ({ rows: [], file: null, endOffset: 0, issues: [] }),
            roots: () => [],
            async discover() {
                return {
                    sources: [],
                    issues: discoveryFails ? [{ path: "/invented/history", message: "Source root read failed" }] : [],
                    completeRoots: [],
                };
            },
            async read(source) {
                return {
                    session: {
                        kind: "fixture",
                        sessionId: "native-one",
                        title: "Invented conversation",
                        cwd: "/invented/project",
                        mtime: new Date("2026-08-15T12:00:00.000Z"),
                        filePath: source.filePath,
                    },
                    entries: [],
                    issues: [],
                };
            },
        },
    });
    const provider = resolveHistoryProvider("fixture-sub");
    const transcript = await provider.reader.read({
        kind: "fixture",
        root: "/invented/history",
        sourceHome: "/invented",
        filePath: "/invented/history/native-one",
        dataPaths: [],
        metadataPaths: [],
    });

    expect(provider.id).toBe("fixture-sub");
    expect(transcript.session.sessionId).toBe("native-one");
    expect(transcript.session.kind).toBe("fixture");
    expect(() => resolveHistoryProvider("missing-provider")).toThrow("Unknown AI provider");
    const request = { kind: "fixture-sub", transcriptPaths: ["/invented/history/native-one"] };
    expect(await readSessionsContinuedIn(request)).toEqual(new Map());
    discoveryFails = true;
    await expect(readSessionsContinuedIn(request)).rejects.toThrow("Source root read failed");
    discoveryFails = false;
    expect(await readSessionsContinuedIn(request)).toEqual(new Map());
});

test("native insight scans come from each provider reader", () => {
    const claude = resolveHistoryProvider("claude").reader;
    const codex = resolveHistoryProvider("codex").reader;
    const grok = resolveHistoryProvider("grok").reader;
    const claudeRow = SafeJSON.stringify(
        {
            type: "assistant",
            uuid: "row-1",
            cwd: "/fixture",
            message: { id: "msg-1", model: "test-model", usage: { input_tokens: 7 }, content: [] },
        },
        { strict: true }
    );
    const codexRows = [
        SafeJSON.stringify({ type: "turn_context", payload: { model: "first" } }, { strict: true }),
        SafeJSON.stringify({ type: "turn_context", payload: { model: "second" } }, { strict: true }),
    ].join("\n");
    expect(claude.scanInsights?.(claudeRow).native?.calls[0]?.input).toBe(7);
    expect(claude.scanInsights?.(claudeRow).native?.cwd).toBe("/fixture");
    expect(codex.scanInsights?.(codexRows).defaultModel).toBe("second");
    expect(grok.scanInsights).toBeNull();
});

test("session queue inspections are read-only and exact provider/session/home scope survives restart", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "session-queue-"));
    const root = join(scratch, "queue");
    const target = { provider: "codex" as const, sessionId: "fixture-thread", sourceHome: "/fixture/home" };
    expect(listSessionMessages({ target, root })).toEqual([]);
    expect(existsSync(root)).toBe(false);
    const queued = await enqueueSessionMessage({
        target,
        root,
        text: "Synthetic answer with durable media paths",
        idempotencyKey: "outgoing-one",
    });
    expect(queued.state).toBe("queued");
    expect(await enqueueSessionMessage({ target, root, text: queued.text, idempotencyKey: "outgoing-one" })).toEqual(
        queued
    );
    await expect(
        enqueueSessionMessage({ target, root, text: "different revision", idempotencyKey: "outgoing-one" })
    ).rejects.toThrow("different text");
    expect(listSessionMessages({ target, root })).toEqual([queued]);
    for (const other of [
        { ...target, provider: "claude" as const },
        { ...target, sessionId: "other-thread" },
        { ...target, sourceHome: "/other/home" },
    ]) {
        expect(listSessionMessages({ target: other, root })).toEqual([]);
        await expect(
            acknowledgeSessionMessage({ target: other, root, id: queued.id, consumer: "fixture-reader" })
        ).rejects.toThrow("not found");
    }
    expect(listSessionMessages({ target, root })[0].state).toBe("queued");
});

test("session queue offers are exclusive and only their consumer can acknowledge, never silently retry", async () => {
    const root = mkdtempSync(join(tmpdir(), "session-queue-owner-"));
    const target = { provider: "grok" as const, sessionId: "fixture-session", sourceHome: "/fixture/grok" };
    const message = await enqueueSessionMessage({ root, target, text: "Synthetic follow-up" });
    await expect(acknowledgeSessionMessage({ root, target, id: message.id, consumer: "first" })).rejects.toThrow(
        "holding"
    );
    const offers = await Promise.allSettled(
        ["first", "second"].map((consumer) => offerSessionMessage({ root, target, id: message.id, consumer }))
    );
    expect(offers.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const offered = listSessionMessages({ root, target })[0];
    expect(offered.state).toBe("offered");
    await expect(cancelSessionMessage({ root, target, id: message.id })).rejects.toThrow("may already have reached");
    await expect(acknowledgeSessionMessage({ root, target, id: message.id, consumer: "wrong" })).rejects.toThrow(
        "holding"
    );
    const received = await acknowledgeSessionMessage({ root, target, id: message.id, consumer: offered.consumer! });
    expect(received.state).toBe("received");
    expect(await acknowledgeSessionMessage({ root, target, id: message.id, consumer: offered.consumer! })).toEqual(
        received
    );
    await expect(offerSessionMessage({ root, target, id: message.id, consumer: offered.consumer! })).rejects.toThrow(
        "already"
    );
    const pending = await enqueueSessionMessage({ root, target, text: "Can cancel this unsent message" });
    expect((await cancelSessionMessage({ root, target, id: pending.id })).state).toBe("cancelled");
    await expect(offerSessionMessage({ root, target, id: pending.id, consumer: "first" })).rejects.toThrow("cancelled");
});

test("session queue text is size-capped and a write drops terminal entries older than a week", async () => {
    const root = mkdtempSync(join(tmpdir(), "session-queue-retention-"));
    const target = { provider: "codex" as const, sessionId: "fixture-retention", sourceHome: "/fixture/home" };
    await expect(enqueueSessionMessage({ root, target, text: "x".repeat(64 * 1024 + 1) })).rejects.toThrow("limited");
    const old = await enqueueSessionMessage({ root, target, text: "Old cancelled message" });
    await cancelSessionMessage({ root, target, id: old.id });
    const waiting = await enqueueSessionMessage({ root, target, text: "Old but still waiting" });
    const [name] = readdirSync(root).filter((entry) => entry.endsWith(".json"));
    const file = join(root, name);
    const longAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const aged = z
        .array(z.object({ updatedAt: z.string() }).passthrough())
        .parse(SafeJSON.parse(readFileSync(file, "utf8"), { strict: true }))
        .map((message) => ({ ...message, updatedAt: longAgo }));
    writeFileSync(file, SafeJSON.stringify(aged));
    const fresh = await enqueueSessionMessage({ root, target, text: "Fresh message" });
    expect(listSessionMessages({ root, target }).map((message) => message.id)).toEqual([waiting.id, fresh.id]);
    // The dropped message leaves a text-free receipt: its outcome stays readable, and its key is never queued again.
    expect(listSessionMessageOutcomes({ root, target }).find((message) => message.id === old.id)).toEqual({
        id: old.id,
        state: "cancelled",
        updatedAt: longAgo,
        textHash: sessionMessageTextHash("Old cancelled message"),
    });
    expect(readFileSync(join(root, name.replace(/\.json$/, ".receipts.jsonl")), "utf8")).not.toContain("Old cancelled");
});

test("a delivery key whose message the retention dropped is not queued a second time", async () => {
    const root = mkdtempSync(join(tmpdir(), "session-queue-receipt-"));
    const target = { provider: "codex" as const, sessionId: "fixture-receipt", sourceHome: "/fixture/home" };
    const keyed = await enqueueSessionMessage({ root, target, text: "Delivered once", idempotencyKey: "fixture-key" });
    await offerSessionMessage({ root, target, id: keyed.id, consumer: "fixture-agent" });
    await acknowledgeSessionMessage({ root, target, id: keyed.id, consumer: "fixture-agent" });
    const [name] = readdirSync(root).filter((entry) => entry.endsWith(".json"));
    const file = join(root, name);
    const longAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const aged = z
        .array(z.object({ updatedAt: z.string() }).passthrough())
        .parse(SafeJSON.parse(readFileSync(file, "utf8"), { strict: true }))
        .map((message) => ({ ...message, updatedAt: longAgo }));
    writeFileSync(file, SafeJSON.stringify(aged));
    await enqueueSessionMessage({ root, target, text: "Unrelated message" });
    expect(listSessionMessages({ root, target }).some((message) => message.id === keyed.id)).toBe(false);

    expect(findKeyedSessionMessage({ root, target, idempotencyKey: "fixture-key" })).toMatchObject({
        state: "received",
    });
    await expect(
        enqueueSessionMessage({ root, target, text: "Delivered once", idempotencyKey: "fixture-key" })
    ).rejects.toThrow("already received or cancelled");
    // Control: a key never used before still queues.
    expect(
        (await enqueueSessionMessage({ root, target, text: "New delivery", idempotencyKey: "fixture-other" })).state
    ).toBe("queued");
});
