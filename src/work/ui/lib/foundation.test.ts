import { afterEach, describe, expect, test } from "bun:test";
import { callWorkLoose } from "@app/work/ui/lib/api";
import { currentCommands, registerCommands, runCommand } from "@app/work/ui/lib/commands";
import { onCreateRequest, openCreate } from "@app/work/ui/lib/create";
import { formatDate, parseDateInput, parseDateRange } from "@app/work/ui/lib/dates";
import { Term } from "@app/work/ui/lib/glossary";
import { editInverse } from "@app/work/ui/lib/hooks";
import { matchKeys } from "@app/work/ui/lib/keys";
import { createEscapeStack, escapeRoute } from "@app/work/ui/lib/layers";
import { decodedSegment, patchWorkSearch } from "@app/work/ui/lib/search";
import {
    createWorkSettingsStore,
    LEGACY_LOCAL_KEY,
    LOCAL_DOC_KEY,
    type SettingsStorage,
    settingsFor,
    workSettingsStore,
} from "@app/work/ui/lib/settings";
import { createUndoStack, type UndoEntry, type UndoNotifier } from "@app/work/ui/lib/undo";
import { SafeJSON } from "@genesiscz/utils/json";
import type { WorkResults } from "@genesiscz/utils/work/handlers";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

describe("escape layers", () => {
    test("the top layer takes Escape, then the one under it, then the page", () => {
        const stack = createEscapeStack();
        const closed: string[] = [];
        const drawer = stack.push(() => closed.push("drawer"));
        stack.push(() => closed.push("popover"));
        const press = { defaultPrevented: false, target: null };

        expect(escapeRoute(press, stack)).toBe("layer");
        stack.escape();
        expect(closed).toEqual(["popover"]);
        stack.escape();
        expect(closed).toEqual(["popover", "drawer"]);
        expect(escapeRoute(press, stack)).toBe("page");
        stack.remove(drawer);
        expect(stack.escape()).toBeUndefined();
    });

    test("a press that a Radix layer took reaches nothing else", () => {
        const stack = createEscapeStack();
        stack.push(() => undefined);
        expect(escapeRoute({ defaultPrevented: true, target: null }, stack)).toBe("taken");
    });
});

function recorder(): UndoNotifier & { seen: string[] } {
    const seen: string[] = [];
    return {
        seen,
        pushed: (entry) => seen.push(`pushed ${entry.label}`),
        undone: (entry) => seen.push(`undone ${entry.label}`),
        redone: (entry) => seen.push(`redone ${entry.label}`),
        failed: (entry, what) => seen.push(`failed ${what} ${entry.label}`),
    };
}

describe("undo stack", () => {
    test("an undo and a redo run the inverse and the write again", async () => {
        const notes = recorder();
        const stack = createUndoStack(notes);
        let severity = "high";
        const entry: UndoEntry = {
            label: "Severity set to high",
            undo: async () => {
                severity = "low";
            },
            redo: async () => {
                severity = "high";
            },
        };

        stack.push(entry);
        expect(await stack.undo()).toBe(entry);
        expect(severity).toBe("low");
        expect(stack.peekRedo()).toBe(entry);
        expect(await stack.redo()).toBe(entry);
        expect(severity).toBe("high");
        expect(stack.peekUndo()).toBe(entry);
        expect(notes.seen).toEqual([
            "pushed Severity set to high",
            "undone Severity set to high",
            "redone Severity set to high",
        ]);
    });

    test("a new write clears the redo, and a refused undo stays on the stack", async () => {
        const notes = recorder();
        const stack = createUndoStack(notes);
        stack.push({ label: "a", undo: async () => undefined, redo: async () => undefined });
        await stack.undo();
        stack.push({
            label: "b",
            undo: async () => {
                throw new Error("refused");
            },
        });
        expect(stack.peekRedo()).toBeUndefined();
        expect(await stack.undo()).toBeUndefined();
        expect(stack.peekUndo()?.label).toBe("b");
        expect(notes.seen.at(-1)).toBe("failed undo b");
    });
});

function memoryStorage(seed: Record<string, string> = {}): SettingsStorage & { data: Record<string, string> } {
    const data = { ...seed };
    return {
        data,
        read: (key) => data[key] ?? null,
        write: (key, value) => {
            data[key] = value;
        },
    };
}

interface FakeServer {
    hasMethods: boolean;
    value?: unknown;
    rev: number;
    calls: string[];
}

/** A fetch that answers the door's /api/work/call/<method> like the dashboard's server does. */
function fakeFetch(server: FakeServer): typeof fetch {
    const answer = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const method = String(input).split("/").at(-1) ?? "";
        server.calls.push(method);
        const body = SafeJSON.parse(String(init?.body ?? "{}")) as { params: Record<string, unknown> };

        if (!server.hasMethods) {
            return new Response(SafeJSON.stringify({ error: "unknown-method", message: `No method ${method}.` }), {
                status: 400,
            });
        }

        if (method === "uiGet") {
            const values = {
                "web.settings": server.value === undefined ? null : { value: server.value, rev: server.rev },
            };
            return Response.json({ ok: true, data: { values }, diagnostics: [] });
        }

        server.value = body.params.value;
        server.rev += 1;
        return Response.json({ ok: true, data: { rev: server.rev }, diagnostics: [] });
    };

    return Object.assign(answer, { preconnect: () => undefined });
}

const realFetch = globalThis.fetch;

afterEach(() => {
    globalThis.fetch = realFetch;
});

describe("settings on the server", () => {
    test("a door without uiGet keeps the settings in localStorage", async () => {
        const server: FakeServer = { hasMethods: false, rev: 0, calls: [] };
        globalThis.fetch = fakeFetch(server);
        const storage = memoryStorage({ [LEGACY_LOCAL_KEY]: SafeJSON.stringify({ density: "comfortable" }) });
        const store = createWorkSettingsStore({ call: (m, p) => callWorkLoose(m, p), storage });

        expect(store.get().doc.global.density).toBe("comfortable");
        await store.update({ showClosed: true }, "global");
        expect(store.get().source).toBe("local");
        expect(server.calls).toEqual(["uiGet"]);
        const kept = SafeJSON.parse(storage.data[LOCAL_DOC_KEY] ?? "{}") as { global: { showClosed: boolean } };
        expect(kept.global.showClosed).toBe(true);
    });

    test("the first server write copies this browser's settings, and a project override reads on top", async () => {
        const server: FakeServer = { hasMethods: true, rev: 0, calls: [] };
        globalThis.fetch = fakeFetch(server);
        const storage = memoryStorage({ [LEGACY_LOCAL_KEY]: SafeJSON.stringify({ density: "comfortable" }) });
        const store = createWorkSettingsStore({ call: (m, p) => callWorkLoose(m, p), storage });

        await store.start();
        expect(store.get().source).toBe("server");
        await store.update({ density: "compact" }, "project", "atlas-web");
        expect(server.calls).toEqual(["uiGet", "uiSet"]);
        const saved = server.value as { global: { density: string }; projects: Record<string, { density: string }> };
        expect(saved.global.density).toBe("comfortable");
        expect(saved.projects["atlas-web"]?.density).toBe("compact");
        expect(settingsFor(store.get().doc, "atlas-web").density).toBe("compact");
        expect(settingsFor(store.get().doc, "infra").density).toBe("comfortable");
    });

    test("a server value wins over the browser's at start", async () => {
        const server: FakeServer = {
            hasMethods: true,
            rev: 4,
            calls: [],
            value: { v: 1, global: { detailPlacement: "page" }, projects: {} },
        };
        globalThis.fetch = fakeFetch(server);
        const store = createWorkSettingsStore({ call: (m, p) => callWorkLoose(m, p), storage: memoryStorage() });
        await store.start();
        expect(store.get().doc.global.detailPlacement).toBe("page");
    });
});

describe("settings writes that overlap", () => {
    interface Sent {
        ifRev?: number;
        value: { global: { density?: string; showClosed?: boolean; detailPlacement?: string } };
    }

    /** A door whose row another tab wrote at revision 7, after this tab read it as absent. */
    function contested(sent: Sent[]) {
        const theirs = { v: 1, global: { detailPlacement: "page" }, projects: {} };
        let reads = 0;

        return async (method: string, params: Record<string, unknown>) => {
            if (method === "uiGet") {
                reads += 1;
                const row = reads === 1 ? null : { value: theirs, rev: 7 };
                return { ok: true as const, data: { values: { "web.settings": row } }, diagnostics: [] };
            }

            const write = structuredClone(params) as unknown as Sent;
            sent.push(write);

            if (sent.length === 1) {
                const conflict = { code: "REV_CONFLICT", severity: "error", message: "newer" };
                return { ok: false as const, diagnostics: [conflict] };
            }

            return { ok: true as const, data: { rev: 7 + sent.length }, diagnostics: [] };
        };
    }

    test("the first write names revision 0, and both changes survive the conflict", async () => {
        const sent: Sent[] = [];
        const call = contested(sent) as unknown as Parameters<typeof createWorkSettingsStore>[0]["call"];
        const store = createWorkSettingsStore({ call, storage: memoryStorage() });
        await store.start();

        const first = store.update({ density: "comfortable" }, "global");
        const second = store.update({ showClosed: true }, "global");
        await Promise.all([first, second]);

        expect(sent[0]?.ifRev).toBe(0);
        expect(sent.at(-1)?.value.global).toMatchObject({
            density: "comfortable",
            showClosed: true,
            detailPlacement: "page",
        });
        expect(store.get().doc.global.showClosed).toBe(true);
    });

    test("a write the server refuses resolves to false, and one that succeeds to true", async () => {
        let refuse = true;
        const call = (async (method: string) => {
            if (method === "uiGet") {
                return { ok: true, data: { values: { "web.settings": null } }, diagnostics: [] };
            }

            if (refuse) {
                throw new Error("the server is gone");
            }

            return { ok: true, data: { rev: 1 }, diagnostics: [] };
        }) as unknown as Parameters<typeof createWorkSettingsStore>[0]["call"];
        const store = createWorkSettingsStore({ call, storage: memoryStorage() });

        expect(await store.update({ showClosed: true }, "global")).toBe(false);
        refuse = false;
        expect(await store.update({ density: "comfortable" }, "global")).toBe(true);
    });

    test("an unreadable server resolves to false, and the next write reads it again", async () => {
        let down = true;
        const call = (async (method: string) => {
            if (down) {
                throw new Error("the server is gone");
            }

            const data = method === "uiGet" ? { values: { "web.settings": null } } : { rev: 1 };
            return { ok: true, data, diagnostics: [] };
        }) as unknown as Parameters<typeof createWorkSettingsStore>[0]["call"];
        const store = createWorkSettingsStore({ call, storage: memoryStorage() });

        expect(await store.update({ showClosed: true }, "global")).toBe(false);
        down = false;
        expect(await store.update({ density: "comfortable" }, "global")).toBe(true);
        expect(store.get().source).toBe("server");
    });

    test("a change made while the server's settings are read goes on top of them", async () => {
        const server: FakeServer = {
            hasMethods: true,
            rev: 4,
            calls: [],
            value: { v: 1, global: { detailPlacement: "page" }, projects: {} },
        };
        globalThis.fetch = fakeFetch(server);
        const store = createWorkSettingsStore({ call: (m, p) => callWorkLoose(m, p), storage: memoryStorage() });

        await store.update({ showClosed: true }, "global");

        expect(store.get().doc.global).toMatchObject({ showClosed: true, detailPlacement: "page" });
        expect((server.value as { global: object }).global).toMatchObject({
            showClosed: true,
            detailPlacement: "page",
        });
    });

    test("another tab's document does not take away a change that is still being saved", async () => {
        const sent: Sent[] = [];
        const call = contested(sent) as unknown as Parameters<typeof createWorkSettingsStore>[0]["call"];
        const store = createWorkSettingsStore({ call, storage: memoryStorage() });
        const saving = store.update({ showClosed: true }, "global");

        store.adopt({ ...store.get().doc, global: { ...store.get().doc.global, showClosed: false } });
        expect(store.get().doc.global.showClosed).toBe(true);
        await saving;
    });

    test("the tab's store adds its storage listener once, however often it is asked for", () => {
        const had = Reflect.get(globalThis, "window");
        let added = 0;
        Reflect.set(globalThis, "window", {
            addEventListener: () => {
                added += 1;
            },
        });

        try {
            workSettingsStore();
            workSettingsStore();
            workSettingsStore();
            expect(added).toBeLessThanOrEqual(1);
        } finally {
            Reflect.set(globalThis, "window", had);
        }
    });
});

describe("small readers of typed and addressed text", () => {
    test("a date that does not exist stays as it was written", () => {
        expect(formatDate("2026-02-30", "day")).toBe("2026-02-30");
        expect(formatDate("2026-02-30T10:00:00Z", "day")).toBe("2026-02-30T10:00:00Z");
    });

    test("only a weekday or a month reads as one", () => {
        const now = new Date(2026, 11, 8);
        expect(parseDateInput("money", now)).toBeUndefined();
        expect(parseDateInput("decoy 20", now)).toBeUndefined();
        expect(parseDateInput("thursday", now)).toBe("2026-12-10");
        expect(parseDateInput("sept 2", now)).toBe("2027-09-02");
    });

    test("a key after an unfinished sequence still runs its own shortcut", () => {
        expect(matchKeys(undefined, "g").opens).toBe(true);
        expect(matchKeys("g", "mod+k").spec?.keys).toBe("mod+k");
        expect(matchKeys("g", "escape").spec?.keys).toBe("escape");
    });

    test("the unblocked filter stays in the address", () => {
        expect(patchWorkSearch({ blocked: false }, { q: "tree" }).blocked).toBe(false);
    });

    test("a malformed address segment is read as typed", () => {
        expect(decodedSegment("w_a%20b")).toBe("w_a b");
        expect(decodedSegment("w_%E0%A4%A")).toBe("w_%E0%A4%A");
    });

    test("a glossary term takes keyboard focus", () => {
        expect(renderToStaticMarkup(createElement(Term, { word: "rank" }))).toContain('tabindex="0"');
    });
});

describe("a command object registered twice", () => {
    test("one caller leaving keeps the other's registration", () => {
        const command = { id: "test-shared", title: "Shared", run: () => undefined };
        const first = registerCommands([command]);
        const second = registerCommands([command]);

        first();
        expect(currentCommands().some((entry) => entry.id === "test-shared")).toBe(true);
        second();
        expect(currentCommands().some((entry) => entry.id === "test-shared")).toBe(false);
    });
});

describe("a new write while an undo waits", () => {
    test("the older entry neither brings redo back nor moves above the newer write", async () => {
        const stack = createUndoStack(recorder());
        const slow = Promise.withResolvers<void>();
        const newer = { label: "newer", undo: async () => undefined };
        stack.push({ label: "older", undo: () => slow.promise, redo: async () => undefined });

        const undoing = stack.undo();
        stack.push(newer);
        slow.resolve();
        await undoing;
        expect(stack.peekRedo()).toBeUndefined();
        expect(stack.peekUndo()).toBe(newer);

        const failing = Promise.withResolvers<void>();
        const top = { label: "top", undo: async () => undefined };
        stack.push({ label: "refused", undo: () => failing.promise });
        const refused = stack.undo();
        stack.push(top);
        failing.reject(new Error("refused"));
        await refused;
        expect(stack.peekUndo()).toBe(top);
    });
});

describe("dates", () => {
    const now = new Date(2026, 11, 8, 21, 0);

    test("formatDate has one day format, a time, and a relative form", () => {
        expect(formatDate("2026-12-18", "day", now)).toBe("Dec 18");
        expect(formatDate("2025-12-18", "day", now)).toBe("Dec 18, 2025");
        expect(formatDate(new Date(2026, 11, 8, 20, 26).toISOString(), "dayTime", now)).toBe("Dec 8, 20:26");
        expect(formatDate(new Date(2026, 11, 8, 20, 55).toISOString(), "relative", now)).toBe("5 min ago");
        expect(formatDate("2026-12-07", "relative", now)).toBe("yesterday");
        expect(formatDate("2026-12-11", "relative", now)).toBe("in 3 d");
        expect(formatDate("not a date", "day", now)).toBe("not a date");
    });

    test("parseDateInput reads words, offsets and days", () => {
        // 2026-12-08 is a Tuesday.
        expect(parseDateInput("tomorrow", now)).toBe("2026-12-09");
        expect(parseDateInput("fri", now)).toBe("2026-12-11");
        expect(parseDateInput("tue", now)).toBe("2026-12-08");
        expect(parseDateInput("next tue", now)).toBe("2026-12-15");
        expect(parseDateInput("+3d", now)).toBe("2026-12-11");
        expect(parseDateInput("2w", now)).toBe("2026-12-22");
        expect(parseDateInput("dec 20", now)).toBe("2026-12-20");
        expect(parseDateInput("5 jan", now)).toBe("2027-01-05");
        expect(parseDateInput("20.12.2026", now)).toBe("2026-12-20");
        expect(parseDateInput("eom", now)).toBe("2026-12-31");
        expect(parseDateInput("", now)).toBeNull();
        expect(parseDateInput("soon", now)).toBeUndefined();
        expect(parseDateRange("dec 22 - dec 18", now)).toEqual({ start: "2026-12-18", due: "2026-12-22" });
    });
});

describe("commands and create", () => {
    test("the later registration of an id wins until it leaves", () => {
        const ran: string[] = [];
        const first = registerCommands([{ id: "test-x", title: "First", run: () => ran.push("first") }]);
        const second = registerCommands([{ id: "test-x", title: "Second", run: () => ran.push("second") }]);
        expect(currentCommands().filter((command) => command.id === "test-x")).toHaveLength(1);
        runCommand("test-x");
        second();
        runCommand("test-x");
        first();
        expect(runCommand("test-x")).toBe(false);
        expect(ran).toEqual(["second", "first"]);
    });

    test("a create request made before the dialog is on screen waits for it", () => {
        openCreate({ project: "demo", type: "bug" });
        const got: unknown[] = [];
        const stop = onCreateRequest((prefill) => got.push(prefill));
        expect(got).toEqual([{ project: "demo", type: "bug" }]);
        stop();
    });
});

describe("undo of an edit", () => {
    const shown = {
        item: {
            title: "Fix login",
            type: "task",
            tags: ["auth"],
            fields: { due: "2026-12-20" },
            severity: undefined,
        },
        ancestors: [{ ref: "w_parent" }],
    } as unknown as WorkResults["show"];

    test("the inverse puts back the old values and clears a date that was empty", () => {
        expect(editInverse(shown, { ref: "w_a", title: "New", tags: [], due: null, start: "2026-12-01" })).toEqual({
            title: "Fix login",
            tags: ["auth"],
            due: "2026-12-20",
            start: null,
        });
        expect(editInverse(shown, { ref: "w_a", parent: null })).toEqual({ parent: "w_parent" });
    });

    test("a severity that was never set cannot be put back", () => {
        expect(editInverse(shown, { ref: "w_a", severity: "high" })).toBeUndefined();
    });

    test("a wait and a close check come back whole, and a new one is cleared", () => {
        const waiting = {
            ...shown,
            item: {
                ...shown.item,
                fields: {
                    waitingFor: { who: "UX", what: "review", link: "https://example.com/pr/1", since: "2026-12-01" },
                    closeCheck: { text: "Loads fast", command: "bun run test" },
                },
            },
        } as unknown as WorkResults["show"];
        expect(editInverse(waiting, { ref: "w_a", waitingFor: null })).toEqual({
            waitingFor: "UX",
            waitingWhat: "review",
            waitingNote: null,
            waitingLink: "https://example.com/pr/1",
        });
        expect(editInverse(waiting, { ref: "w_a", closeCheckCommand: null })).toEqual({
            closeCheck: "Loads fast",
            closeCheckCommand: "bun run test",
        });
        expect(editInverse(shown, { ref: "w_a", waitingFor: "alice" })).toEqual({ waitingFor: null });
        expect(editInverse(shown, { ref: "w_a", closeCheck: "Check it" })).toEqual({ closeCheck: null });
    });
});
