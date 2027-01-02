import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { LabelIcon } from "@app/work/ui/components/LabelChip";
import { numberPickIndex } from "@app/work/ui/components/pickers/number-pick";
import { SeverityDot } from "@app/work/ui/components/SeverityDot";
import { listTabPatch } from "@app/work/ui/features/filters/filters";
import { ListTabs } from "@app/work/ui/features/filters/ListTabs";
import { createViewsStore } from "@app/work/ui/features/filters/views-store";
import { gateView, mineQuery, personChanged, personJoined } from "@app/work/ui/features/people/AccountSettings";
import {
    buildSettingsFile,
    importNote,
    joinWords,
    readSettingsFile,
} from "@app/work/ui/features/settings/settings-file";
import { createUiDocStore } from "@app/work/ui/features/views/ui-doc";
import { buildTables, TABLE_FILES, tablePath } from "@app/work/ui/lib/__fixtures__/make";
import { callWork, callWorkLoose, onWorkCall, WORK_READ_METHODS, type WorkCallRecord } from "@app/work/ui/lib/api";
import { backendTarget, type PathChoices, pathLinkView } from "@app/work/ui/lib/backend-links";
import { currentCommands, registerCommands, runCommand } from "@app/work/ui/lib/commands";
import { onCreateRequest, openCreate } from "@app/work/ui/lib/create";
import {
    activityDay,
    activityTime,
    cellAge,
    cellDay,
    formatDate,
    parseDateInput,
    parseDateRange,
    shortDay,
} from "@app/work/ui/lib/dates";
import {
    type DraftStorage,
    draftScope,
    formField,
    keepDraft,
    keepForm,
    readDraft,
    readKeptForm,
    verbField,
} from "@app/work/ui/lib/drafts";
import { Term } from "@app/work/ui/lib/glossary";
import {
    CONNECTION_KEY,
    editInverse,
    MINE_KEY,
    signedOut,
    workKeys,
    workQuery,
    workQueryClient,
} from "@app/work/ui/lib/hooks";
import { itemLinkOpensPage } from "@app/work/ui/lib/item-link";
import { keyHint, matchKeys, WORK_KEYS } from "@app/work/ui/lib/keys";
import {
    colorsOfKinds,
    emptyLabelsDoc,
    generatedLabelStyle,
    LABEL_COLORS,
    LABEL_FILLS,
    labelAnchor,
    labelChipStyle,
    labelLetters,
    labelMarkPaint,
    labelPaint,
    nameHash,
    parseLabelsDoc,
    pickedColor,
    projectColors,
    putLabelOverride,
    resolveLabelStyle,
    savedLabel,
    setKnownProjects,
    setLabelOverride,
    severityColorCss,
} from "@app/work/ui/lib/labels";
import { createEscapeStack, escapeRoute } from "@app/work/ui/lib/layers";
import {
    dropWantedRow,
    forgetListOrder,
    listOrderRefs,
    publishListOrder,
    wantedRow,
    wantRow,
} from "@app/work/ui/lib/list-order";
import { accessFollower } from "@app/work/ui/lib/live";
import { createOtherTabs, type StoredText } from "@app/work/ui/lib/other-tabs";
import { outlineParams } from "@app/work/ui/lib/outline";
import { decodedSegment, patchWorkSearch } from "@app/work/ui/lib/search";
import {
    adoptStoredChange,
    createWorkSettingsStore,
    LEGACY_LOCAL_KEY,
    LOCAL_DOC_KEY,
    parseSettings,
    parseSettingsDoc,
    patchDoc,
    resetWorkSettings,
    type SettingsStorage,
    settingsFor,
    type WebSettings,
    WORK_SETTINGS_DEFAULTS,
    WorkSettingsProvider,
    workSettingsStore,
} from "@app/work/ui/lib/settings";
import { TIME_DEFAULTS, type TimeKind, timeMark, timeText, timeTip, timeVerdict } from "@app/work/ui/lib/time-tone";
import { createUndoStack, type UndoEntry, type UndoNotifier, workUndo } from "@app/work/ui/lib/undo";
import type { PathLinkFacts } from "@genesiscz/utils/app-links/path-links";
import { SafeJSON } from "@genesiscz/utils/json";
import { workMethods } from "@genesiscz/utils/work/api";
import type { WorkResults } from "@genesiscz/utils/work/handlers";
import { ITEM_TYPES, SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import { NOT_SIGNED_IN, WorkCallError } from "@genesiscz/utils/work/remote/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { createElement, type ReactElement } from "react";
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
            return Response.json({ v: 1, verb: method, ok: true, data: { values }, diagnostics: [], next: [] });
        }

        server.value = body.params.value;
        server.rev += 1;
        return Response.json({ v: 1, verb: method, ok: true, data: { rev: server.rev }, diagnostics: [], next: [] });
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
        await store.update({ showClosed: true }, { scope: "global" });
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
        await store.update({ density: "compact" }, { scope: "project", project: "atlas-web" });
        expect(server.calls).toEqual(["uiGet", "uiSet"]);
        const saved = server.value as { global: { density: string }; projects: Record<string, { density: string }> };
        expect(saved.global.density).toBe("comfortable");
        expect(saved.projects["atlas-web"]?.density).toBe("compact");
        expect(settingsFor(store.get().doc, "atlas-web").density).toBe("compact");
        expect(settingsFor(store.get().doc, "infra").density).toBe("comfortable");
    });

    test("a change made while the server's settings are read goes on top of them, and its write sends it", async () => {
        const server: FakeServer = {
            hasMethods: true,
            rev: 4,
            calls: [],
            value: { v: 1, global: { detailChildren: { levels: 2, closed: true } }, projects: {} },
        };
        globalThis.fetch = fakeFetch(server);
        const store = createWorkSettingsStore({ call: (m, p) => callWorkLoose(m, p), storage: memoryStorage() });
        const started = store.start();
        const wrote = store.update({ detailChildren: { levels: 3, closed: true } }, { scope: "global" });
        await started;
        expect(store.get().doc.global.detailChildren.levels).toBe(3);
        await wrote;
        expect(server.calls).toEqual(["uiGet", "uiSet"]);
        const saved = server.value as { global: { detailChildren: { levels: number } } };
        expect(saved.global.detailChildren.levels).toBe(3);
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

describe("a change of one field of a nested setting", () => {
    test("the function form lands on the document it meets, so another tab's sibling field stays", () => {
        const doc = parseSettingsDoc({ v: 1, global: { detailChildren: { levels: 2, closed: true } }, projects: {} });
        // Another tab hid the closed items; this one picks three levels from the settings it read before that.
        const newer = patchDoc(doc, { detailChildren: { levels: 2, closed: false } }, "global");
        const mine = patchDoc(newer, (now) => ({ detailChildren: { ...now.detailChildren, levels: 3 } }), "global");
        expect(mine.global.detailChildren).toEqual({ levels: 3, closed: false });
        const project = patchDoc(
            doc,
            (now) => ({ detailChildren: { ...now.detailChildren, levels: 1 } }),
            "project",
            "atlas"
        );
        expect(settingsFor(project, "atlas").detailChildren).toEqual({ levels: 1, closed: true });
    });
});

describe("settings from another tab", () => {
    test("the same document again tells no subscriber, and another key, a removed key and broken text change nothing", () => {
        const store = createWorkSettingsStore({ call: (m, p) => callWorkLoose(m, p), storage: memoryStorage() });
        const before = store.get().doc;
        const density = before.global.density === "comfortable" ? "compact" : "comfortable";
        const text = SafeJSON.stringify({ ...before, global: { ...before.global, density } });
        let told = 0;
        store.subscribe(() => {
            told += 1;
        });

        adoptStoredChange(store, { key: LOCAL_DOC_KEY, newValue: text });
        adoptStoredChange(store, { key: LOCAL_DOC_KEY, newValue: text });
        adoptStoredChange(store, { key: "another-key", newValue: SafeJSON.stringify(before) });
        adoptStoredChange(store, { key: LOCAL_DOC_KEY, newValue: null });
        adoptStoredChange(store, { key: LOCAL_DOC_KEY, newValue: "{not json" });

        expect(told).toBe(1);
        expect(store.get().doc.global.density).toBe(density);
    });

    test("the tab's store adds its storage listener once, however often a render asks for the store", () => {
        const added: string[] = [];
        const realWindow: unknown = Reflect.get(globalThis, "window");
        Reflect.set(globalThis, "window", { addEventListener: (type: string) => added.push(type) });

        try {
            workSettingsStore();
            workSettingsStore();
            workSettingsStore();
        } finally {
            if (realWindow === undefined) {
                Reflect.deleteProperty(globalThis, "window");
            } else {
                Reflect.set(globalThis, "window", realWindow);
            }
        }

        expect(added.filter((type) => type === "storage").length).toBeLessThanOrEqual(1);
    });

    test("a UI document from another tab (label looks, pins) shows at once, tells nobody when equal, writes nothing back", () => {
        const storage = memoryStorage();
        const store = createUiDocStore<{ v: 1; items: string[] }>({
            key: "web.test-doc",
            localKey: "gt-work-test-doc",
            parse: (raw) =>
                typeof raw === "object" && raw !== null && "items" in raw && Array.isArray(raw.items)
                    ? { v: 1, items: raw.items.filter((item): item is string => typeof item === "string") }
                    : { v: 1, items: [] },
            call: (m, p) => callWorkLoose(m, p),
            storage,
        });
        let told = 0;
        store.subscribe(() => {
            told += 1;
        });
        const text = SafeJSON.stringify({ v: 1, items: ["w_atlas01"] });

        store.adopt(text);
        store.adopt(text);
        store.adopt("{not json");

        expect(told).toBe(1);
        expect(store.get().value.items).toEqual(["w_atlas01"]);
        expect(storage.data["gt-work-test-doc"]).toBeUndefined();
    });

    test("saved views from another tab show at once, and the same views again tell nobody", () => {
        const storage = memoryStorage();
        const store = createViewsStore({ call: (m, p) => callWorkLoose(m, p), storage, legacy: () => [] });
        let told = 0;
        store.subscribe(() => {
            told += 1;
        });
        const text = SafeJSON.stringify({
            v: 1,
            views: [{ id: "v1", name: "Late bugs", scope: "atlas-web", search: "severity=high" }],
        });

        store.adopt(text);
        store.adopt(text);

        expect(told).toBe(1);
        expect(store.get().views.map((view) => view.name)).toEqual(["Late bugs"]);
        expect(storage.data["gt-work-web-views"]).toBeUndefined();
    });

    test("ten stores and ten asks add one storage listener, and a hidden tab takes only the newest text when it shows", () => {
        const added: string[] = [];
        let hidden = false;
        let shown: (() => void) | undefined;
        let heard: ((event: StoredText) => void) | undefined;
        const tabs = createOtherTabs(() => ({
            addEventListener: (type, listener) => {
                added.push(type);
                heard = listener;
            },
            hidden: () => hidden,
            onShown: (listener) => {
                shown = listener;
            },
        }));
        const taken: string[] = [];

        for (let i = 0; i < 10; i++) {
            tabs.take("gt-work-web-labels", (text) => taken.push(text));
        }

        heard?.({ key: "gt-work-web-labels", newValue: "a" });
        heard?.({ key: "another-key", newValue: "x" });
        heard?.({ key: "gt-work-web-labels", newValue: null });
        hidden = true;
        heard?.({ key: "gt-work-web-labels", newValue: "b" });
        heard?.({ key: "gt-work-web-labels", newValue: "c" });
        expect(taken).toEqual(["a"]);

        hidden = false;
        shown?.();
        shown?.();

        expect(added).toEqual(["storage"]);
        expect(taken).toEqual(["a", "c"]);
    });

    test("each setting of the round 4 rows reaches another tab at once and reads the same after a reload", () => {
        const store = createWorkSettingsStore({ call: (m, p) => callWorkLoose(m, p), storage: memoryStorage() });
        const before = store.get().doc;
        const global: WebSettings = {
            ...before.global,
            activityTime: "time",
            detailWidth: { drawer: 520, page: 1180, modal: 900 },
            detailAside: { page: 320, modal: 280 },
            people: { sessionHours: 72, workersShow: "live" },
            calendar: { showBy: "created", listSort: "created" },
            blocks: { ...before.global.blocks, search: [], rows: 8 },
            workload: { view: "unplanned" },
            labels: { fill: "solid", severityColors: "calm" },
            time: { text: "relative", tones: false, soonDays: 5, staleDays: 21 },
            texts: { linkRefs: false, closeNotesInComments: false },
        };
        const text = SafeJSON.stringify({ ...before, global });

        adoptStoredChange(store, { key: LOCAL_DOC_KEY, newValue: text });
        const shown = store.get().doc.global;
        const reloaded = parseSettingsDoc(SafeJSON.parse(text)).global;
        const keys = [
            "activityTime",
            "detailWidth",
            "detailAside",
            "people",
            "calendar",
            "blocks",
            "workload",
            "labels",
            "time",
            "texts",
        ] as const;

        for (const key of keys) {
            expect(shown[key]).toEqual(global[key]);
            expect(reloaded[key]).toEqual(global[key]);
        }
    });
});

describe("the settings file", () => {
    const known = ["web.settings", "web.labels", "web.views", "work.templates", "work.notify"];

    test("a version 2 file carries each document under its key, and a key this dashboard does not know is named", () => {
        const doc = { v: 1, global: { density: "comfortable" }, projects: {} };
        const file = buildSettingsFile(
            { "web.settings": doc, "web.labels": { v: 1, kinds: {} }, "web.future": { a: 1 } },
            "2026-12-15T10:00:00.000Z"
        );
        const read = readSettingsFile(SafeJSON.parse(SafeJSON.stringify(file)), known);

        expect(read.version).toBe(2);
        expect(Object.keys(read.documents)).toEqual(["web.settings", "web.labels"]);
        expect(read.documents["web.settings"]).toEqual(doc);
        expect(read.unknown).toEqual(["web.future"]);
    });

    test("an export of version 1 still reads, as the settings alone", () => {
        const doc = { v: 1, global: { density: "comfortable" }, projects: {} };

        expect(readSettingsFile({ key: "web.settings", value: doc }, known)).toEqual({
            version: 1,
            documents: { "web.settings": doc },
            unknown: [],
        });
        expect(readSettingsFile(doc, known).documents["web.settings"]).toEqual(doc);
    });

    test("a file that holds no settings is refused", () => {
        for (const raw of [null, [], "text", { name: "atlas-web" }]) {
            expect(() => readSettingsFile(raw, known)).toThrow();
        }
    });

    test("the note of an import says what came in, what stayed and why", () => {
        const lines = importNote({
            file: "old.json",
            version: 1,
            brought: ["the settings"],
            missing: ["the label looks", "the saved views"],
            unknown: [],
            failed: [],
        });

        expect(lines[0]).toBe("Read from old.json: the settings.");
        expect(lines[1]).toBe(
            "An older export. Not in the file, so yours stay as they are: the label looks and the saved views."
        );
        expect(lines.at(-1)).toContain("Triggers and reminders");
        expect(joinWords(["a", "b", "c"])).toBe("a, b and c");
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

        const first = store.update({ density: "comfortable" }, { scope: "global" });
        const second = store.update({ showClosed: true }, { scope: "global" });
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

        expect(await store.update({ showClosed: true }, { scope: "global" })).toBe(false);
        refuse = false;
        expect(await store.update({ density: "comfortable" }, { scope: "global" })).toBe(true);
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

        expect(await store.update({ showClosed: true }, { scope: "global" })).toBe(false);
        down = false;
        expect(await store.update({ density: "comfortable" }, { scope: "global" })).toBe(true);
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

        await store.update({ showClosed: true }, { scope: "global" });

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
        const saving = store.update({ showClosed: true }, { scope: "global" });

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

describe("the counts of the list tabs", () => {
    afterAll(() => resetWorkSettings());

    test("a tab counts with the show closed setting the list reads, not with a project's own", async () => {
        resetWorkSettings();
        const global = { ...WORK_SETTINGS_DEFAULTS, showClosed: false };
        workSettingsStore().adopt({ v: 2, global, projects: { demo: { showClosed: true } } });

        const client = new QueryClient();
        const active = listTabPatch({}, "active");
        const node = { ref: "w_a", state: "active", type: "task", title: "Demo", depth: 0, match: true, tags: [] };

        // The read without closed items holds one row, the read with them holds two.
        for (const [search, rows] of [
            [active, 1],
            [{ ...active, closed: true }, 2],
        ] as const) {
            const { queryKey } = workQuery("outline", outlineParams("demo", search), { project: "demo" });
            const nodes = Array.from({ length: rows }, (_, at) => ({ ...node, ref: `w_${at}`, key: `w_${at}` }));
            client.setQueryData(queryKey, { nodes, truncated: false } as unknown as WorkResults["outline"]);
        }

        const root = createRootRoute({
            component: () => createElement(ListTabs, { project: "demo", search: {}, onApply: () => undefined }),
        });
        const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ["/"] }) });
        await router.load();
        const html = renderToStaticMarkup(
            createElement(QueryClientProvider, { client }, createElement(RouterProvider, { router }))
        );

        expect(html).toMatch(/Active<span class="work-count">1<\/span>/);
    });
});

describe("the colours of a severity on a project's page", () => {
    afterAll(() => resetWorkSettings());

    test("the dot and the icon follow the settings of the project that the page shows", () => {
        resetWorkSettings();
        const calm = { ...WORK_SETTINGS_DEFAULTS.labels, severityColors: "calm" as const };
        workSettingsStore().adopt({ v: 2, global: WORK_SETTINGS_DEFAULTS, projects: { demo: { labels: calm } } });
        const page = (project: string | undefined, part: ReactElement) =>
            renderToStaticMarkup(createElement(() => WorkSettingsProvider({ project, children: part })));
        const dot = createElement(SeverityDot, { severity: "high" });
        const icon = createElement(LabelIcon, { kind: "severity", value: "high" });

        expect(page("demo", dot)).toBe("");
        expect(page("other", dot)).toContain("background-color");
        expect(page(undefined, dot)).toBe(page("other", dot));
        expect(page("demo", icon)).not.toBe(page("other", icon));
        expect(page(undefined, icon)).toBe(page("other", icon));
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

    test("a cell reads the short forms, never longer than a cell of 4 rem holds (X-08)", () => {
        expect(cellAge(new Date(2026, 11, 8, 20, 53).toISOString(), now)).toBe("7 m");
        expect(cellAge(new Date(2026, 11, 8, 21, 40).toISOString(), now)).toBe("in 40 m");
        expect(cellAge(new Date(2026, 11, 8, 9, 0).toISOString(), now)).toBe("12 h");
        expect(cellAge(new Date(2026, 11, 8, 20, 59, 50).toISOString(), now)).toBe("now");
        expect(cellAge("2026-12-08", now)).toBe("today");
        expect(cellAge("2026-12-07", now)).toBe("1 d");
        expect(cellAge("2026-12-09", now)).toBe("in 1 d");
        expect(cellAge("2026-12-22", now)).toBe("in 14 d");
        expect(cellAge("2026-11-20", now)).toBe("Nov 20");
        // A day near enough reads without its year, also across New Year; a far one reads its month and year.
        expect(cellDay("2027-01-15", now)).toBe("Jan 15");
        expect(cellDay("2028-03-01", now)).toBe("Mar 2028");
        expect(cellDay("2025-01-15", now)).toBe("Jan 2025");
        for (const at of ["2026-12-22", "2026-12-01", "2027-03-01", "2029-12-01"]) {
            expect(cellAge(at, now).length).toBeLessThanOrEqual(8);
            expect(cellDay(at, now).length).toBeLessThanOrEqual(8);
        }
    });

    test("the activity names a row's day with its time, and a heading's short day", () => {
        const evening = new Date(2026, 11, 9, 17, 48).getTime();
        const lastYear = new Date(2025, 9, 23, 8, 5).getTime();
        expect(shortDay(new Date(evening), now)).toBe("9. 12.");
        expect(shortDay(new Date(lastYear), now)).toBe("23. 10. 2025");
        expect(activityTime(evening, "dayTime", now)).toBe("9. 12. 17:48");
        expect(activityTime(evening, "time", now)).toBe("17:48");
        expect(activityTime(lastYear, "dayTime", now)).toBe("23. 10. 2025 08:05");
        expect(activityDay("Wednesday 9 December", evening, now)).toBe("Wednesday 9 December (9. 12.)");
        expect(activityDay("Today", now.getTime(), now)).toBe("Today (8. 12.)");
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

describe("time tones", () => {
    // Tuesday 2026-12-08, 21:00 local; due soon is 3 days, stale is 14 days.
    const now = new Date(2026, 11, 8, 21, 0);
    const judge = (kind: TimeKind, at: string, state: "open" | "active" | "done" | "dropped" = "open", tones = true) =>
        timeVerdict({ kind, at, state, options: { ...TIME_DEFAULTS, tones }, now });
    const daysAgo = (days: number): string => new Date(2026, 11, 8 - days, 21, 0).toISOString();

    test("a due day: the day before is overdue, the day is today, the day after and N days are soon, N + 1 is later", () => {
        expect(judge("due", "2026-12-07")).toEqual({ status: "overdue", tone: "danger", words: "1 day overdue" });
        expect(judge("due", "2026-11-28")).toEqual({ status: "overdue", tone: "danger", words: "10 days overdue" });
        expect(judge("due", "2026-12-08")).toEqual({ status: "today", tone: "warn", words: "due today" });
        expect(judge("due", "2026-12-09")).toEqual({ status: "soon", tone: "info", words: "due tomorrow" });
        expect(judge("due", "2026-12-11")).toEqual({ status: "soon", tone: "info", words: "due in 3 days" });
        expect(judge("due", "2026-12-12")).toEqual({ status: "later" });
    });

    test("a closed item's plan reads quiet, and with the tones off the words stay and the tone goes", () => {
        expect(judge("due", "2026-12-07", "done")).toEqual({ status: "done", tone: "muted" });
        expect(judge("start", "2026-12-01", "dropped")).toEqual({ status: "done", tone: "muted" });
        expect(judge("due", "2026-12-07", "open", false)).toEqual({ status: "overdue", words: "1 day overdue" });
        expect(judge("due", "2026-12-07", "done", false)).toEqual({ status: "done" });
    });

    test("a start day is late only before the work started, and today says so", () => {
        expect(judge("start", "2026-12-07")).toEqual({
            status: "overdue",
            tone: "warn",
            words: "not started, 1 day late",
        });
        expect(judge("start", "2026-12-08")).toEqual({ status: "today", tone: "info", words: "starts today" });
        expect(judge("start", "2026-12-09")).toEqual({ status: "later" });
        expect(judge("start", "2026-12-07", "active")).toEqual({ status: "plain" });
    });

    test("a change or a wait is stale only after N days, and only on an open item", () => {
        expect(judge("updated", daysAgo(13))).toEqual({ status: "plain" });
        expect(judge("updated", daysAgo(14))).toEqual({ status: "plain" });
        expect(judge("updated", daysAgo(15))).toEqual({ status: "stale", tone: "warn", words: "no change in 15 days" });
        expect(judge("updated", daysAgo(30), "done")).toEqual({ status: "plain" });
        expect(judge("waitingSince", daysAgo(15))).toEqual({ status: "stale", tone: "warn", words: "waiting 15 days" });
        expect(judge("created", daysAgo(300))).toEqual({ status: "plain" });
        expect(judge("closed", daysAgo(1), "done")).toEqual({ status: "plain" });
    });

    test("an item in its state past that state's days is stale, from the settings' days, and only while open", () => {
        expect(judge("stateSince", daysAgo(3), "active")).toEqual({ status: "plain" });
        expect(judge("stateSince", daysAgo(4), "active")).toEqual({
            status: "stale",
            tone: "warn",
            words: "active for 4 days, longer than the 3 days it may",
        });
        expect(judge("stateSince", daysAgo(40), "open")).toEqual({ status: "plain" });
        const limits = { kind: "stateSince" as const, at: daysAgo(2), state: "active" as const, now };
        expect(timeVerdict({ ...limits, options: TIME_DEFAULTS, stateDays: { active: 1 } }).status).toBe("stale");
        expect(timeVerdict({ ...limits, options: TIME_DEFAULTS, stateDays: { active: 5 } }).status).toBe("plain");
    });

    test("a toned time has short words on screen beside it, so the colour is not the only cue", () => {
        const mark = (kind: TimeKind, at: string, state: "open" | "active" = "open", tones = true) =>
            timeMark({ at, verdict: judge(kind, at, state, tones), now });
        expect(mark("due", "2026-12-05")).toBe("3 d late");
        expect(mark("due", "2026-12-08")).toBe("today");
        expect(mark("due", "2026-12-09")).toBe("tomorrow");
        expect(mark("due", "2026-12-11")).toBe("in 3 d");
        expect(mark("stateSince", daysAgo(9), "active")).toBe("stale");
        expect(mark("due", "2026-12-20")).toBeUndefined();
        expect(mark("due", "2026-12-05", "open", false)).toBeUndefined();
    });

    test("a snooze that ends today says so, by its day or its minute", () => {
        expect(judge("snoozedUntil", "2026-12-08")).toEqual({
            status: "today",
            tone: "info",
            words: "comes back today",
        });
        expect(judge("snoozedUntil", "2026-12-08T09:00")).toEqual({
            status: "today",
            tone: "info",
            words: "comes back today",
        });
        expect(judge("snoozedUntil", "2026-12-09")).toEqual({ status: "later" });
        expect(judge("due", "not a date")).toEqual({ status: "plain" });
    });

    test("the text: as fits reads a day as a date and a moment in a cell as relative; the tooltip is exact", () => {
        const fiveMinutes = new Date(2026, 11, 8, 20, 55).toISOString();
        expect(timeText({ kind: "due", at: "2026-12-11", text: "auto", now })).toBe("Dec 11");
        expect(timeText({ kind: "due", at: "2026-12-11", text: "relative", now })).toBe("in 3 d");
        expect(timeText({ kind: "updated", at: fiveMinutes, text: "auto", now })).toBe("5 m");
        expect(timeText({ kind: "updated", at: fiveMinutes, text: "relative", room: "row", now })).toBe("5 min ago");
        expect(timeText({ kind: "due", at: "2027-01-15", text: "auto", now })).toBe("Jan 15");
        expect(timeText({ kind: "due", at: "2027-01-15", text: "auto", room: "row", now })).toBe("Jan 15, 2027");
        expect(timeText({ kind: "updated", at: fiveMinutes, text: "absolute", now })).toBe("20:55");
        expect(timeText({ kind: "updated", at: daysAgo(2), text: "absolute", now })).toBe("Dec 6");
        expect(timeText({ kind: "updated", at: fiveMinutes, text: "auto", room: "row", now })).toBe("Dec 8, 20:55");
        const verdict = judge("due", "2026-12-07");
        expect(timeTip({ kind: "due", at: "2026-12-07", verdict, now })).toBe("Due Dec 7 (1 day overdue)");
    });

    test("the time settings fall back field by field", () => {
        expect(parseSettings({}).time).toEqual(TIME_DEFAULTS);
        expect(parseSettings({ time: { text: "sideways", tones: false, soonDays: 0 } }).time).toEqual({
            ...TIME_DEFAULTS,
            tones: false,
        });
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

describe("labels", () => {
    const empty = emptyLabelsDoc();
    const PROJECT_LOOK_COLORS = new Set(["chart-3", "mix-1", "mix-2"]);
    const key = (style: { color: string; icon: string }): string => `${style.color}/${style.icon}`;

    test("a type and a severity look as today's faces, every glyph is in the label set, and no two look alike", () => {
        const types = ITEM_TYPES.map((type) => generatedLabelStyle("type", type, "soft"));
        const severities = SEVERITIES.map((severity) => generatedLabelStyle("severity", severity, "soft"));

        expect(generatedLabelStyle("type", "bug", "soft")).toEqual({ color: "chart-4", icon: "bug", fill: "soft" });
        expect(generatedLabelStyle("severity", "critical", "plain")).toEqual({
            color: "chart-4",
            icon: "chevrons-up",
            fill: "plain",
        });
        // A generated look never takes the hue of late or failed (principle 25); a saved one may.
        const alarms = new Set(["danger", "warn", "chart-1", "chart-5"]);
        expect([...types, ...severities].filter((style) => alarms.has(style.color))).toEqual([]);
        expect([...types, ...severities].filter((style) => style.icon === "dot")).toEqual([]);
        expect(new Set(types.map(key)).size).toBe(types.length);
        expect(new Set(severities.map(key)).size).toBe(severities.length);
    });

    test("a project's generated look is stable, the same without case or outer spaces, and spread over the palette", () => {
        const names = ["atlas-web", "beacon-api", "comet", "delta-ops", "ember", "fjord-app", "GenesisTools", "harbor"];
        const looks = names.map((name) => generatedLabelStyle("project", name, "soft"));

        expect(generatedLabelStyle("project", "atlas-web", "soft")).toEqual(looks[0]);
        expect(generatedLabelStyle("project", " Atlas-Web ", "soft").color).toBe(looks[0].color);
        expect(looks.every((look) => look.icon === "letters" && PROJECT_LOOK_COLORS.has(look.color))).toBe(true);
        expect(new Set(looks.map((look) => look.color)).size).toBe(3);
        expect(looks.filter((look) => look.color === "chart-1" || look.color === "chart-5")).toEqual([]);
        expect(names.map(labelLetters)).toEqual(["AW", "BA", "C", "DO", "E", "FA", "GT", "H"]);
        expect(nameHash("comet")).toBe(nameHash("comet"));
    });

    test("projects take the free colours of their set before one repeats, and never a type's or a severity's (Y-13)", () => {
        const table = projectColors(["infra", "atlas-web", "atlas-api"]);
        expect(new Set(table.values()).size).toBe(3);
        expect(projectColors(["atlas-api", " Infra ", "atlas-web"])).toEqual(table);
        expect(new Set(projectColors(["infra", "atlas-web", "atlas-api", "beacon"]).values()).size).toBe(3);

        // The work styles paint the info tone with the second chart slot and success with the third (native look).
        const same: Record<string, string> = { info: "chart-2", success: "chart-3" };
        const paint = (color: string): string => same[color] ?? color;
        const kinds = new Set(
            [
                ...ITEM_TYPES.map((type) => generatedLabelStyle("type", type, "soft")),
                ...SEVERITIES.map((severity) => generatedLabelStyle("severity", severity, "soft")),
            ].map((style) => paint(style.color))
        );
        const names = ["atlas-web", "atlas-api", "infra", "beacon", "comet", "delta-ops", "ember", "fjord-app"];
        expect(names.filter((name) => kinds.has(paint(generatedLabelStyle("project", name, "soft").color)))).toEqual(
            []
        );

        // A colour a person gave a type or a severity is no project's, and a tone that paints like one counts (Z-03).
        const bugGreen = setLabelOverride(empty, "type", "bug", { color: "chart-3" });
        const free = projectColors(["infra", "atlas-web", "atlas-api"], colorsOfKinds(bugGreen));
        expect([...free.values()]).not.toContain("chart-3");
        expect(new Set(free.values()).size).toBe(2);
        expect(colorsOfKinds(setLabelOverride(empty, "severity", "high", { color: "success" })).has("chart-3")).toBe(
            true
        );
        setKnownProjects(["infra", "atlas-web", "atlas-api"], bugGreen);
        expect(generatedLabelStyle("project", "atlas-web", "soft").color).not.toBe("chart-3");
        expect(generatedLabelStyle("project", "a project nobody listed", "soft").color).not.toBe("chart-3");

        setKnownProjects(["infra", "atlas-web", "atlas-api"]);
        expect(table.get("atlas-web")).toBe(generatedLabelStyle("project", "atlas-web", "soft").color);
        expect(table.get("infra")).toBe(generatedLabelStyle("project", "infra", "soft").color);
        // A look a person saved stays.
        const saved = setLabelOverride(empty, "project", "atlas-web", { color: "chart-4" });
        expect(resolveLabelStyle(saved, "project", "atlas-web", "soft").color).toBe("chart-4");
        setKnownProjects([]);
    });

    test("a saved look wins field by field, and going back to the generated one drops it", () => {
        const saved = setLabelOverride(empty, "type", "bug", { color: "chart-4" });
        const both = setLabelOverride(saved, "type", "bug", { fill: "solid" });

        expect(resolveLabelStyle(saved, "type", "bug", "soft")).toEqual({
            color: "chart-4",
            icon: "bug",
            fill: "soft",
        });
        expect(resolveLabelStyle(both, "type", "bug", "outline")).toEqual({
            color: "chart-4",
            icon: "bug",
            fill: "solid",
        });
        expect(resolveLabelStyle(both, "type", "task", "soft")).toEqual(generatedLabelStyle("type", "task", "soft"));
        expect(savedLabel(empty, "type", "bug")).toBeUndefined();

        // A severity's dot, edge and column take the colour you saved for its label, else the theme's own.
        const [first] = LABEL_COLORS;
        const recoloured = putLabelOverride(empty, "severity", "high", { color: first.id });
        expect(severityColorCss(empty, "high")).toBe("var(--work-severity-high)");
        expect(severityColorCss(recoloured, "high")).toBe(first.css);
        expect(severityColorCss(recoloured, "low")).toBe("var(--work-severity-low)");

        // A chip wears the colour of the list: the token of each severity until you save one.
        const generated = generatedLabelStyle("severity", "high", "soft").color;
        for (const severity of SEVERITIES) {
            expect(labelPaint(empty, "severity", severity, generated, "shared")).toBe(
                `var(--work-severity-${severity})`
            );
        }

        expect(labelPaint(recoloured, "severity", "high", first.id, "shared")).toBe(first.css);
        expect(labelPaint(empty, "severity", "low", first.id, "calm")).toBe(first.css);
        expect(labelPaint(empty, "type", "high", first.id, "shared")).toBe(first.css);

        // The picker shows as picked what is drawn: the theme's own severity colour is none of the label colours.
        expect(pickedColor(empty, "severity", "low", "shared")).toBe("theme");
        expect(pickedColor(empty, "severity", "low", "calm")).toBe("muted");
        expect(pickedColor(recoloured, "severity", "high", "shared")).toBe(first.id);
        expect(pickedColor(empty, "type", "bug", "shared")).toBe("chart-4");

        // A quiet colour keeps its words and its lone glyph readable.
        const quiet = labelChipStyle({ color: "muted", icon: "dot", fill: "solid" }, "var(--work-severity-low)");
        expect(quiet.box.color).toBeUndefined();
        expect(quiet.box.borderColor).toBe("var(--work-severity-low)");
        expect(labelMarkPaint("var(--work-severity-low)", "muted")).toBe("var(--muted-foreground)");
        expect(labelMarkPaint("var(--work-severity-high)", "progress")).toBe("var(--work-severity-high)");

        const back = putLabelOverride(both, "type", "bug", undefined);
        expect(back.kinds.type).toEqual({});
        expect(resolveLabelStyle(back, "type", "bug", "soft")).toEqual(generatedLabelStyle("type", "bug", "soft"));
        expect(putLabelOverride(back, "type", "bug", { color: "chart-4", fill: "solid" })).toEqual(both);
    });

    test("a stored document is read field by field: an unknown colour, icon, fill or kind falls back to the generated look", () => {
        const doc = parseLabelsDoc({
            v: 1,
            kinds: {
                type: { bug: { color: "#ff0000", icon: "bug", fill: "glow" }, idea: { color: "chart-2" }, task: "x" },
                project: { "atlas-web": { icon: "letters", fill: "outline" } },
                state: { done: { color: "success" } },
            },
        });

        expect(doc).toEqual({
            v: 1,
            kinds: {
                type: { bug: { icon: "bug" }, idea: { color: "chart-2" } },
                severity: {},
                project: { "atlas-web": { icon: "letters", fill: "outline" } },
            },
        });
        expect(parseLabelsDoc({ severity: { low: { icon: "zap" } } }).kinds.severity).toEqual({ low: { icon: "zap" } });
        expect(parseLabelsDoc(undefined)).toEqual(empty);
        expect(parseLabelsDoc("broken")).toEqual(empty);
    });

    test("a chip's colours are theme tokens, a new label is tinted by default, and its anchor names the kind and value", () => {
        for (const fill of LABEL_FILLS) {
            const { box, mark } = labelChipStyle({ color: "chart-2", icon: "bug", fill });
            const text = [mark, ...Object.values(box)].join(" ");
            expect(text).not.toMatch(/#[0-9a-f]{3}|rgb\(/i);
        }

        expect(labelChipStyle({ color: "danger", icon: "bug", fill: "solid" }).box.background).toBe(
            "var(--work-tone-danger)"
        );
        expect(WORK_SETTINGS_DEFAULTS.labels).toEqual({ fill: "soft", severityColors: "shared" });
        // A document saved before the severity colouring had a name reads with the shared one.
        expect(parseSettings({ labels: { fill: "solid" } }).labels).toEqual({
            fill: "solid",
            severityColors: "shared",
        });
        expect(labelAnchor("project", "Atlas Web")).toBe("label-project-atlas-web");
    });
});

describe("the tables the native screen is checked against", () => {
    test("each table under __fixtures__ is what the web's code answers now (after a change, run make.ts)", async () => {
        const tables = buildTables();

        for (const name of Object.keys(TABLE_FILES) as (keyof typeof TABLE_FILES)[]) {
            const saved = SafeJSON.parse(await Bun.file(tablePath(name)).text(), { strict: true });
            expect({ name, table: saved }).toEqual({ name, table: tables[name] });
        }
    });
});

describe("drafts", () => {
    function memoryDrafts(): DraftStorage & { data: Map<string, string> } {
        const data = new Map<string, string>();
        return {
            data,
            getItem: (key) => data.get(key) ?? null,
            setItem: (key, value) => {
                data.set(key, value);
            },
            removeItem: (key) => {
                data.delete(key);
            },
        };
    }

    test("a draft exists only while the words differ from where the field started (V-13)", () => {
        const store = memoryDrafts();
        const field = verbField("finish");

        keepDraft("w_atlas01", field, "bun run test on the Mac", "", 0, store);
        expect(readDraft("w_atlas01", field, store)?.text).toBe("bun run test on the Mac");

        keepDraft("w_atlas01", field, "   ", "", 0, store);
        expect(readDraft("w_atlas01", field, store)).toBeUndefined();

        keepDraft("w_atlas01", "body", "The saved text\n", "The saved text", 3, store);
        expect(readDraft("w_atlas01", "body", store)).toBeUndefined();

        keepDraft("w_atlas01", "body", "The saved text, changed", "The saved text", 3, store);
        expect(readDraft("w_atlas01", "body", store)?.rev).toBe(3);
    });

    test("words about one item are that item's draft, about several the page's", () => {
        expect(draftScope(["w_atlas01"], "bulk:atlas-web")).toBe("w_atlas01");
        expect(draftScope(["w_atlas01", "w_atlas02"], "bulk:atlas-web")).toBe("bulk:atlas-web");
        expect(draftScope([], "triage:atlas-web")).toBe("triage:atlas-web");
    });

    test("a power dialog keeps each field in the one store, and an old record of the second store comes back once", () => {
        const store = memoryDrafts();
        const starts = { title: "", body: "" };
        store.setItem(
            "gt-work-power-draft:v1:handoff:w_atlas01",
            SafeJSON.stringify({ title: "Ship the export", body: "" })
        );

        const first = readKeptForm("handoff:w_atlas01", starts, false, store);
        expect(first.values).toEqual({ title: "Ship the export", body: "" });
        expect(first.kept?.text).toBe("Ship the export");
        expect(store.data.has("gt-work-power-draft:v1:handoff:w_atlas01")).toBe(false);
        expect(readDraft("handoff:w_atlas01", formField("title"), store)?.text).toBe("Ship the export");

        keepForm("handoff:w_atlas01", { title: "Ship the export", body: "Notes for alice@example.com" }, starts, store);
        expect(readKeptForm("handoff:w_atlas01", starts, false, store).values.body).toBe("Notes for alice@example.com");

        // A dialog opened with words of its own shows none of the waiting drafts.
        expect(readKeptForm("handoff:w_atlas01", starts, true, store).kept).toBeUndefined();

        keepForm("handoff:w_atlas01", starts, starts, store);
        expect(readKeptForm("handoff:w_atlas01", starts, false, store).kept).toBeUndefined();
        expect(store.data.size).toBe(0);
    });
});

describe("links from stored data (BackendLink)", () => {
    const facts: PathLinkFacts = {
        home: "/Users/alice",
        openers: [
            {
                id: "genesis-md",
                label: "Genesis Markdown",
                opens: ["note", "code"],
                open: "genesis-md://open?path={path}",
                openAtLine: "genesis-md://open?path={path}&range={line}",
            },
            {
                id: "cursor",
                label: "Cursor",
                opens: ["note", "code", "folder"],
                open: "cursor://file{path}",
                openAtLine: "cursor://file{path}:{line}",
            },
            {
                id: "vscode",
                label: "VS Code",
                opens: ["note", "code", "folder"],
                open: "vscode://file{path}",
                openAtLine: "vscode://file{path}:{line}",
            },
            {
                id: "finder",
                label: "Finder",
                opens: ["note", "code", "folder", "file"],
                open: "https://links.example.test/finder/reveal?target={path}",
            },
            { id: "none", label: "No link", opens: ["note", "code", "folder", "file"] },
        ],
        defaults: { note: "genesis-md", code: "cursor", folder: "finder", file: "finder" },
    };
    const own = parseSettings({}).links.paths;

    test("a stored target is a web address, a route of the dashboard, a path, or nothing to link", () => {
        expect(backendTarget("https://example.com/a.md#L3")).toEqual({
            kind: "web",
            href: "https://example.com/a.md#L3",
        });
        expect(backendTarget("/item/w_ab12cd34")).toEqual({ kind: "app", href: "/item/w_ab12cd34" });
        expect(backendTarget("/all?about=dana").kind).toBe("app");
        // The link of the owner's report: the dashboard opened it as a page of its own.
        expect(backendTarget("/Users/alice/Notes/TestFirst.md#L70")).toEqual({
            kind: "path",
            path: "/Users/alice/Notes/TestFirst.md",
            line: 70,
        });
        expect(backendTarget("~/Notes/a.md")).toEqual({ kind: "path", path: "~/Notes/a.md" });
        expect(backendTarget("src/a.ts:3").kind).toBe("none");
        expect(backendTarget("src/a.ts:3", { relative: true })).toEqual({ kind: "path", path: "src/a.ts", line: 3 });
        // A bare word (a commit, a name) is no path, wherever it stands.
        expect(backendTarget("0123abcd", { relative: true }).kind).toBe("none");
        expect(backendTarget("  ").kind).toBe("none");
    });

    test("a path opens in the person's own choice, else in the server's; a choice that cannot open the kind gives way", () => {
        expect(pathLinkView({ path: "/Users/alice/Notes/Plan.md", line: 70 }, { facts, own })).toEqual({
            path: "/Users/alice/Notes/Plan.md",
            line: 70,
            kind: "note",
            href: "genesis-md://open?path=/Users/alice/Notes/Plan.md&range=70",
            note: "Opens in Genesis Markdown",
        });
        expect(pathLinkView({ path: "src/a.ts", line: 3 }, { facts, own, root: "/repo" }).href).toBe(
            "cursor://file/repo/src/a.ts:3"
        );
        expect(pathLinkView({ path: "~/Notes/a.md" }, { facts, own }).path).toBe("/Users/alice/Notes/a.md");
        const mine: PathChoices = { ...own, code: "vscode", folder: "genesis-md" };
        expect(pathLinkView({ path: "/repo/src/a.ts" }, { facts, own: mine }).href).toBe("vscode://file/repo/src/a.ts");
        // Genesis Markdown shows no folder, so the folder keeps the server's Finder.
        expect(pathLinkView({ path: "/repo/src" }, { facts, own: mine })).toMatchObject({
            kind: "folder",
            href: "https://links.example.test/finder/reveal?target=/repo/src",
        });
        expect(parseSettings({ links: { paths: { code: "vscode", note: "emacs" } } }).links.paths).toEqual({
            note: "default",
            code: "vscode",
            folder: "default",
            file: "default",
        });
    });

    test("a path that nothing opens takes no link and says why", () => {
        const off = pathLinkView({ path: "/repo/a.md" }, { facts, own: { ...own, note: "none" } });
        expect(off.href).toBeUndefined();
        expect(off.note).toBe("No link: links to notes are off in the settings.");
        const noFinder: PathLinkFacts = {
            ...facts,
            openers: facts.openers.map((opener) =>
                opener.id === "finder" ? { ...opener, open: undefined, off: "needs the browser extension" } : opener
            ),
        };
        expect(pathLinkView({ path: "/repo/shots/a.png" }, { facts: noFinder, own })).toMatchObject({
            kind: "file",
            note: "No link: Finder opens nothing here: needs the browser extension.",
        });
        expect(pathLinkView({ path: "src/a.ts" }, { facts, own }).note).toBe(
            "No link: the path starts at a checkout that this item does not name."
        );
        expect(pathLinkView({ path: "/repo/a.md" }, { own }).href).toBeUndefined();
        expect(pathLinkView({ path: "/repo/a.md" }, { own, failed: "the service is down" }).note).toBe(
            "No link: the apps that open a path on this Mac could not be read (the service is down)."
        );
    });

    test("a chosen opener that is off on this Mac gives way to the server's, so the link still opens", () => {
        const noVscode: PathLinkFacts = {
            ...facts,
            openers: facts.openers.map((opener) =>
                opener.id === "vscode" ? { ...opener, off: "VS Code is not installed" } : opener
            ),
        };
        expect(
            pathLinkView({ path: "/repo/src/a.ts" }, { facts: noVscode, own: { ...own, code: "vscode" } })
        ).toMatchObject({
            href: "cursor://file/repo/src/a.ts",
            note: "Opens in Cursor",
        });
    });
});

describe("the sign-in gate and what a person may do", () => {
    const people = { data: { entry: "people" as const }, errorUpdateCount: 0 };
    const failed = { data: undefined, errorUpdateCount: 1 };

    test("a failed read keeps the shell while it is read again, and a fresh join never falls back to the code form", () => {
        expect(gateView({ connection: failed, mine: failed, joined: false })).toBe("shell");
        expect(gateView({ connection: people, mine: failed, joined: false })).toBe("shell");
        expect(gateView({ connection: people, mine: failed, joined: true })).toBe("unread");
        expect(gateView({ connection: people, mine: { data: null, errorUpdateCount: 0 }, joined: true })).toBe("join");
    });

    test("a join drops the cached 'not signed in' before the person is read", async () => {
        const client = workQueryClient({ hosted: true });
        client.setQueryData(mineQuery().queryKey, null);
        await personJoined(client);

        expect(client.getQueryData(MINE_KEY)).toBeUndefined();
    });

    test("a changed access reads about and the person again", () => {
        const client = workQueryClient({ hosted: true });
        client.setQueryData(MINE_KEY, null);
        client.setQueryData(workKeys.of("about"), {});
        const follow = accessFollower(client);
        const stale = () => client.getQueryState(workKeys.of("about"))?.isInvalidated;

        follow("member", false);
        follow("member", false);
        expect(stale()).toBe(false);
        follow("admin", false);
        expect(stale()).toBe(true);
        expect(client.getQueryState(MINE_KEY)?.isInvalidated).toBe(true);
    });

    test("another person starts with no undo of the one who left, also of an undo still running", async () => {
        const client = workQueryClient({ hosted: true });
        let fail = (): void => {};
        workUndo.clear();
        workUndo.push({
            label: "running",
            undo: () =>
                new Promise<void>((_, reject) => {
                    fail = () => reject(new Error("fixture refused"));
                }),
        });
        const running = workUndo.undo();
        workUndo.push({ label: "kept by the one who left", undo: async () => {} });
        signedOut(client);
        fail();
        await running;

        expect(workUndo.peekUndo()).toBeUndefined();
    });
});

describe("a session that ends while the shell is open", () => {
    const signedIn = { person: { id: "p_dana0001", handle: "dana", name: "Dana" } };
    const refused = () =>
        new WorkCallError(
            "list",
            [{ code: NOT_SIGNED_IN, severity: "error", message: "Not signed in to this work server." }],
            401
        );

    test("a read refused NOT_SIGNED_IN in the client build signs the tab out and drops the store's answers", async () => {
        const client = workQueryClient({ hosted: true });
        client.setQueryData(MINE_KEY, signedIn);
        client.setQueryData(workKeys.of("show"), { title: "kept" });

        await client
            .fetchQuery({ queryKey: workKeys.of("list"), queryFn: () => Promise.reject(refused()), retry: false })
            .catch(() => undefined);

        expect(client.getQueryData(MINE_KEY)).toBeNull();
        expect(client.getQueryData(workKeys.of("show"))).toBeUndefined();
    });

    test("a write refused NOT_SIGNED_IN signs it out too; another refusal does not", async () => {
        const client = workQueryClient({ hosted: true });
        client.setQueryData(MINE_KEY, signedIn);
        const other = new WorkCallError("add", [{ code: "NO_ACCESS", severity: "error", message: "No." }], 403);

        await client
            .getMutationCache()
            .build(client, { mutationFn: () => Promise.reject(other) })
            .execute(undefined)
            .catch(() => undefined);
        expect(client.getQueryData<unknown>(MINE_KEY)).toEqual(signedIn);

        await client
            .getMutationCache()
            .build(client, { mutationFn: () => Promise.reject(refused()) })
            .execute(undefined)
            .catch(() => undefined);
        expect(client.getQueryData(MINE_KEY)).toBeNull();
    });

    test("a sign-out or another person drops every answer of the one who left, whatever its key", async () => {
        for (const leave of [
            (client: ReturnType<typeof workQueryClient>) => signedOut(client),
            (client: ReturnType<typeof workQueryClient>) => void personChanged(client),
        ]) {
            const client = workQueryClient({ hosted: true });
            client.setQueryData(MINE_KEY, signedIn);
            client.setQueryData(CONNECTION_KEY, { entry: "people" });
            client.setQueryData(["work-outside", "w_atlas01"], { title: "the tracker copy of alice" });
            client.setQueryData(["work-sessions", { hours: 24 }], []);
            client.setQueryData(workKeys.of("show"), { title: "kept" });

            leave(client);

            expect(client.getQueryData(["work-outside", "w_atlas01"])).toBeUndefined();
            expect(client.getQueryData(["work-sessions", { hours: 24 }])).toBeUndefined();
            expect(client.getQueryData(workKeys.of("show"))).toBeUndefined();
            expect(client.getQueryData<unknown>(CONNECTION_KEY)).toEqual({ entry: "people" });
        }
    });

    test("a sign-out reads a connection that failed at page load again, so the join screen can show", async () => {
        const client = workQueryClient({ hosted: true });
        let answer: "down" | "up" = "down";
        const queryFn = async () => {
            if (answer === "down") {
                throw new Error("fixture server down");
            }

            return { entry: "people" };
        };
        await client.fetchQuery({ queryKey: CONNECTION_KEY, queryFn, retry: false }).catch(() => undefined);
        expect(client.getQueryState(CONNECTION_KEY)?.status).toBe("error");

        answer = "up";
        signedOut(client);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await client.getQueryCache().find({ queryKey: CONNECTION_KEY })?.promise;

        expect(client.getQueryData<unknown>(CONNECTION_KEY)).toEqual({ entry: "people" });
        expect(client.getQueryData(MINE_KEY)).toBeNull();
    });

    test("the loopback dashboard keeps its shell: no sign-out", async () => {
        const client = workQueryClient({ hosted: false });
        client.setQueryData(MINE_KEY, signedIn);

        await client
            .fetchQuery({ queryKey: workKeys.of("list"), queryFn: () => Promise.reject(refused()), retry: false })
            .catch(() => undefined);

        expect(client.getQueryData<unknown>(MINE_KEY)).toEqual(signedIn);
    });
});

describe("the key table", () => {
    test("keyHint draws one face for every action that has a key", () => {
        const real = Object.getOwnPropertyDescriptor(globalThis, "navigator");
        Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform: "MacIntel" } });

        try {
            expect(Object.fromEntries(WORK_KEYS.map((spec) => [spec.id, keyHint(spec.id)]))).toEqual({
                next: "J",
                previous: "K",
                open: "↵",
                "focus-detail": "I",
                close: "Esc",
                select: "X",
                create: "C",
                "create-child": "⇧C",
                edit: "E",
                move: "M",
                "set-state": "S",
                "set-severity": "P",
                "set-type": "⇧T",
                "set-tags": "T",
                assign: "A",
                claim: undefined,
                "set-due": "⇧D",
                "copy-ref": "⌘.",
                "order-up": "⌥↑",
                "order-down": "⌥↓",
                "view-tree": "G then T",
                "view-list": "G then L",
                "view-board": "G then B",
                "view-timeline": "G then D",
                "toggle-board": "⌘B",
                "toggle-sidebar": "[",
                "go-overview": "G then O",
                "go-my-work": "G then I",
                "go-recent": "G then R",
                "go-project": "G then P",
                filter: "/",
                "add-filter": "F",
                palette: ".",
                "palette-mod": "⌘K",
                help: "?",
            });
        } finally {
            if (real !== undefined) {
                Object.defineProperty(globalThis, "navigator", real);
            }
        }
    });

    test("a second key runs the same action, and no press runs an action without a key", () => {
        expect(matchKeys(undefined, "l").spec?.id).toBe("set-tags");
        expect(matchKeys("g", "l").spec?.id).toBe("view-list");
        expect(matchKeys(undefined, "a").spec?.id).toBe("assign");
        expect(matchKeys(undefined, "").spec?.keys).toBe("");
    });
});

describe("the call record", () => {
    const answers = (reply: object): typeof fetch =>
        Object.assign(async () => Response.json(reply), { preconnect: () => undefined });
    const envelope = { v: 1, diagnostics: [], next: [] };

    test("a read and a refused write each tell the listeners once", async () => {
        const heard: WorkCallRecord[] = [];
        const stop = onWorkCall((call) => heard.push(call));

        try {
            globalThis.fetch = answers({ ...envelope, verb: "show", ok: true, data: {} });
            await callWork("show", { ref: "w_a" });
            globalThis.fetch = answers({
                ...envelope,
                verb: "claim",
                ok: false,
                diagnostics: [{ code: "BLOCKED", severity: "error", message: "w_b blocks it" }],
            });
            await callWork("claim", { ref: "w_a" }, { request: "web_1" });
        } finally {
            stop();
        }

        expect(heard).toEqual([
            { method: "show", refs: ["w_a"], ms: expect.any(Number), ok: true, write: false, request: "" },
            {
                method: "claim",
                refs: ["w_a"],
                ms: expect.any(Number),
                ok: false,
                write: true,
                request: "web_1",
                reason: "w_b blocks it",
            },
        ]);
    });

    test("an add is heard with the ref of the item it made", async () => {
        const heard: WorkCallRecord[] = [];
        const stop = onWorkCall((call) => heard.push(call));

        try {
            globalThis.fetch = answers({ ...envelope, verb: "add", ok: true, data: { items: [{ id: "w_new" }] } });
            await callWork("add", { title: "New", type: "task" });
        } finally {
            stop();
        }

        expect(heard.map((call) => call.refs)).toEqual([["w_new"]]);
    });

    test("the read methods are those of the method table", () => {
        const reads = Object.values(workMethods).flatMap((method) => (method.effect === "read" ? [method.name] : []));
        expect([...WORK_READ_METHODS].sort()).toEqual(reads.sort());
    });
});

describe("new settings of the Linear-style screens", () => {
    test("a document saved before them reads with their defaults and keeps what it holds", () => {
        const doc = parseSettingsDoc({ v: 1, global: { density: "comfortable", detailPlacement: "modal" } });

        expect(doc.global).toMatchObject({
            density: "comfortable",
            detailPlacement: "modal",
            assignKey: "menu",
            stateFollowUp: "menu",
            rowFacts: "agents",
            createWith: "panel",
            boardFolded: ["dropped"],
            statusBar: "on",
            filterLine: "line",
        });
        expect(WORK_SETTINGS_DEFAULTS.detailPlacement).toBe("page");
    });

    test("a stored drawer of a v1 document moves to the page once; one picked afterwards stays", () => {
        const old = parseSettingsDoc({
            v: 1,
            global: { detailPlacement: "drawer" },
            projects: { atlas: { detailPlacement: "drawer" } },
        });

        expect(old.v).toBe(2);
        expect(old.global.detailPlacement).toBe("page");
        // An override holds only what a person chose, so it stays.
        expect(old.projects.atlas.detailPlacement).toBe("drawer");
        expect(parseSettingsDoc({ detailPlacement: "drawer" }).global.detailPlacement).toBe("page");

        const picked = patchDoc(old, { detailPlacement: "drawer" }, "global");
        const readAgain = parseSettingsDoc(SafeJSON.parse(SafeJSON.stringify(picked), { strict: true }));

        expect(readAgain.global.detailPlacement).toBe("drawer");
    });
});

describe("list order and number pick", () => {
    test("the last view that published wins, and a view that goes away cannot wipe it", () => {
        publishListOrder("grid", ["w_a", "w_b"]);
        publishListOrder("board", []);
        expect(listOrderRefs()).toEqual(["w_a", "w_b"]);
        publishListOrder("board", ["w_c"]);
        expect(listOrderRefs()).toEqual(["w_c"]);
        publishListOrder("board", []);
        expect(listOrderRefs()).toEqual([]);
    });

    test("a forgotten order is empty, and a late drop of a wanted row leaves a newer one", () => {
        publishListOrder("grid", ["w_a"]);
        forgetListOrder();
        expect(listOrderRefs()).toEqual([]);

        wantRow("w_b");
        dropWantedRow("w_a");
        expect(wantedRow()).toBe("w_b");
        dropWantedRow("w_b");
        expect(wantedRow()).toBeUndefined();
    });

    test("an ?item= link leaves the list only for the page setting, once the settings read ended", () => {
        const opens = (placement: "page" | "drawer" | "modal", settled: boolean) =>
            itemLinkOpensPage({ item: "w_a", placement, settled });

        expect(opens("page", true)).toBe(true);
        expect(opens("page", false)).toBe(false);
        expect(opens("drawer", true)).toBe(false);
        expect(opens("modal", true)).toBe(false);
        expect(itemLinkOpensPage({ item: undefined, placement: "page", settled: true })).toBe(false);
    });

    test("a digit picks a row of the menu, never past its rows or with a modifier", () => {
        const press = (key: string, more: object = {}) => ({ key, target: null, ...more });

        expect(numberPickIndex(press("1"), 3)).toBe(0);
        expect(numberPickIndex(press("9"), 12)).toBe(8);
        expect(numberPickIndex(press("4"), 3)).toBeUndefined();
        expect(numberPickIndex(press("0"), 3)).toBeUndefined();
        expect(numberPickIndex(press("1", { metaKey: true }), 3)).toBeUndefined();
    });
});
