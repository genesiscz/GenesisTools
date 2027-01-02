import { describe, expect, test } from "bun:test";
import { revertSettings, writeSettingsDoc } from "@app/work/ui/features/settings/settings-documents";
import {
    createWorkSettingsStore,
    followGlobalPatch,
    LOCAL_DOC_KEY,
    type MineSettingsDoc,
    parseMineDoc,
    parseSettings,
    parseSettingsDoc,
    patchDoc,
    patchMine,
    type SettingsStorage,
    settingsFor,
    WEB_SETTINGS_KEY,
    type WebSettings,
    type WebSettingsDoc,
    WORK_SETTINGS_DEFAULTS,
    writeLayerOf,
} from "@app/work/ui/lib/settings";
import { SafeJSON } from "@genesiscz/utils/json";
import { errorDiagnostic, failReply, okReply } from "@genesiscz/utils/output/reply";

/** What settingsFor computed before people: the store's global settings with the project's part on top. */
function settingsOfToday(doc: WebSettingsDoc, project?: string): WebSettings {
    const overrides = project === undefined ? undefined : doc.projects[project];
    return overrides === undefined ? doc.global : { ...doc.global, ...overrides };
}

function memoryStorage(): SettingsStorage {
    const data: Record<string, string> = {};
    return {
        read: (key) => data[key] ?? null,
        write: (key, value) => {
            data[key] = value;
        },
    };
}

const STORE_DOC: WebSettingsDoc = parseSettingsDoc({
    v: 1,
    global: { density: "comfortable", look: "vitrinka", showClosed: true },
    projects: { "atlas-web": { density: "compact", treeOpenLevels: 4 }, beacon: { showClosed: false } },
});

describe("settingsFor: four layers", () => {
    test("each later layer wins over the earlier ones, key by key", () => {
        const mine: MineSettingsDoc = parseMineDoc({
            global: { density: "comfortable", treeOpenLevels: 1 },
            projects: { "atlas-web": { treeOpenLevels: 6 } },
        });

        const atlas = settingsFor({ store: STORE_DOC, mine }, "atlas-web");
        // store global < store project < mine global < mine project
        expect(atlas.look).toBe("vitrinka");
        expect(atlas.showClosed).toBe(true);
        expect(atlas.density).toBe("comfortable");
        expect(atlas.treeOpenLevels).toBe(6);

        const beacon = settingsFor({ store: STORE_DOC, mine }, "beacon");
        expect(beacon.showClosed).toBe(false);
        expect(beacon.treeOpenLevels).toBe(1);

        const global = settingsFor({ store: STORE_DOC, mine });
        expect(global.density).toBe("comfortable");
        expect(global.treeOpenLevels).toBe(1);
    });

    test("a key the person never set falls through to the store", () => {
        const mine = parseMineDoc({ global: { look: "native" } });

        const atlas = settingsFor({ store: STORE_DOC, mine }, "atlas-web");
        expect(atlas.look).toBe("native");
        expect(atlas.density).toBe("compact");
        expect(atlas.treeOpenLevels).toBe(4);
        expect(Object.keys(mine.global)).toEqual(["look"]);
    });

    test("with mine null every key of the defaults equals today's value, in every project", () => {
        for (const doc of [parseSettingsDoc(undefined), STORE_DOC]) {
            for (const project of [undefined, "atlas-web", "beacon", "nobody"]) {
                const now = settingsFor({ store: doc, mine: null }, project);
                const today = settingsOfToday(doc, project);

                for (const key of Object.keys(WORK_SETTINGS_DEFAULTS) as (keyof WebSettings)[]) {
                    expect(now[key]).toEqual(today[key]);
                }

                expect(settingsFor(doc, project)).toEqual(now);
            }
        }
    });

    test("an empty or broken document of the person changes nothing", () => {
        for (const raw of [undefined, null, "broken", {}, { global: "x", projects: { beacon: 3 } }]) {
            const mine = parseMineDoc(raw);
            expect(settingsFor({ store: STORE_DOC, mine }, "beacon")).toEqual(settingsOfToday(STORE_DOC, "beacon"));
        }
    });

    test("the flat document of today loads as the store's global settings", () => {
        const doc = parseSettingsDoc({ time: { tones: false }, activityTime: "time", density: "comfortable" });

        expect(doc.projects).toEqual({});
        const settings = settingsFor({ store: doc, mine: null }, "atlas-web");
        expect(settings.time.tones).toBe(false);
        expect(settings.activityTime).toBe("time");
        expect(settings.density).toBe("comfortable");
        expect(settings.look).toBe(WORK_SETTINGS_DEFAULTS.look);
    });
});

describe("following the global settings again", () => {
    test("a project drops its own keys, so a later global change reaches it", () => {
        const own = STORE_DOC.projects["atlas-web"];
        const followed = patchDoc(STORE_DOC, followGlobalPatch(own), "project", "atlas-web");
        const later = patchDoc(followed, { density: "compact", treeOpenLevels: 2 }, "global");

        expect(followed.projects["atlas-web"]).toBeUndefined();
        expect(settingsFor(later, "atlas-web").treeOpenLevels).toBe(2);
    });
});

describe("the layer a person writes to", () => {
    const mine = parseMineDoc({ v: 1, global: { density: "compact" }, projects: {} });

    test("a key patched to undefined leaves the person's document, and the store's value shows", () => {
        const set = patchMine(mine, { showClosed: false }, { scope: "project", project: "beacon" });
        const removed = patchMine(set, { showClosed: undefined }, { scope: "project", project: "beacon" });

        expect(removed.projects).toEqual({});
        expect(patchMine(mine, { density: undefined }, { scope: "global" }).global).toEqual({});
    });

    test("following again drops the person's own keys, so a later global change reaches the project", () => {
        const set = patchMine(mine, { treeOpenLevels: 6 }, { scope: "project", project: "other" });
        const followed = patchMine(set, followGlobalPatch(set.projects.other ?? {}), {
            scope: "project",
            project: "other",
        });
        const store = patchDoc(STORE_DOC, { treeOpenLevels: 2 }, "global");

        expect(settingsFor({ store, mine: followed }, "other").treeOpenLevels).toBe(2);
    });

    test("an import and its undo write the person's layer and leave it as it was", async () => {
        const store = createWorkSettingsStore({
            storage: memoryStorage(),
            hasPeople: async () => true,
            call: async (method) =>
                method === "mySet" || method === "uiSet"
                    ? okReply<unknown>(method, { rev: 2 })
                    : okReply<unknown>(method, {
                          values: { [WEB_SETTINGS_KEY]: { value: method === "myGet" ? mine : STORE_DOC, rev: 1 } },
                      }),
        });
        await store.start();
        const before = writeLayerOf(store.get());

        await writeSettingsDoc(
            parseMineDoc({ v: 1, global: { showClosed: true }, projects: { gamma: { treeOpenLevels: 5 } } }),
            store
        );
        expect(store.get().mine).toEqual({
            v: 1,
            global: { showClosed: true },
            projects: { gamma: { treeOpenLevels: 5 } },
        });

        await writeSettingsDoc(before, store);
        expect(store.get().mine).toEqual(mine);
    });
});

describe("pairings.outside", () => {
    test("defaults to click, keeps open, and a bad value falls back to click", () => {
        expect(WORK_SETTINGS_DEFAULTS.pairings.outside).toBe("click");
        expect(parseSettings({ pairings: { outside: "open" } }).pairings.outside).toBe("open");
        expect(parseSettings({ pairings: { outside: "always" } }).pairings.outside).toBe("click");
        expect(parseSettings({ pairings: "open" }).pairings.outside).toBe("click");
    });

    test("a person can set it over the store", () => {
        const mine = parseMineDoc({ global: { pairings: { outside: "open" } } });
        expect(settingsFor({ store: STORE_DOC, mine }).pairings.outside).toBe("open");
    });
});

describe("the settings store reads the person's document", () => {
    const storeDoc = { v: 1, global: { density: "comfortable" }, projects: {} };
    const mineDoc = { v: 1, global: { density: "compact" }, projects: {} };

    test("without hasPeople it never asks myGet", async () => {
        const asked: string[] = [];
        const store = createWorkSettingsStore({
            storage: memoryStorage(),
            call: async (method) => {
                asked.push(method);
                return okReply<unknown>(method, { values: { [WEB_SETTINGS_KEY]: { value: storeDoc, rev: 1 } } });
            },
        });

        await store.start();
        expect(asked).toEqual(["uiGet"]);
        expect(store.get().mine).toBeNull();
        expect(store.get().doc.global.density).toBe("comfortable");
    });

    test("with people it layers the person's document over the store's", async () => {
        const seen: { store: WebSettingsDoc; mine: MineSettingsDoc | null }[] = [];
        const store = createWorkSettingsStore({
            storage: memoryStorage(),
            hasPeople: async () => true,
            onChange: (docs) => seen.push(docs),
            call: async (method) =>
                okReply<unknown>(method, {
                    values: { [WEB_SETTINGS_KEY]: { value: method === "myGet" ? mineDoc : storeDoc, rev: 1 } },
                }),
        });

        await store.start();
        const state = store.get();
        expect(state.source).toBe("server");
        expect(state.mine?.global).toEqual({ density: "compact" });
        expect(settingsFor({ store: state.doc, mine: state.mine }).density).toBe("compact");
        expect(seen.at(-1)?.mine?.global.density).toBe("compact");
    });

    test("a refused myGet leaves the store's settings alone", async () => {
        const store = createWorkSettingsStore({
            storage: memoryStorage(),
            hasPeople: async () => true,
            call: async (method) => {
                if (method === "myGet") {
                    return failReply(method, [errorDiagnostic("PEOPLE_MISSING", "no people")]);
                }

                return okReply<unknown>(method, { values: { [WEB_SETTINGS_KEY]: { value: storeDoc, rev: 1 } } });
            },
        });

        await store.start();
        expect(store.get().mine).toBeNull();
        expect(settingsFor({ store: store.get().doc, mine: store.get().mine }).density).toBe("comfortable");
    });

    test("a person's change goes to their own document, and an admin can still write the store's", async () => {
        const sent: { method: string; params: Record<string, unknown> }[] = [];
        const store = createWorkSettingsStore({
            storage: memoryStorage(),
            hasPeople: async () => true,
            call: async (method, params) => {
                sent.push({ method, params });

                if (method === "mySet" || method === "uiSet") {
                    return okReply<unknown>(method, { rev: 2 });
                }

                return okReply<unknown>(method, {
                    values: { [WEB_SETTINGS_KEY]: { value: method === "myGet" ? mineDoc : storeDoc, rev: 1 } },
                });
            },
        });

        await store.start();
        await store.update({ showClosed: true }, { scope: "global" });
        const mySet = sent.find((call) => call.method === "mySet");
        expect(mySet?.params).toMatchObject({ ifRev: 1, value: { global: { density: "compact", showClosed: true } } });
        expect(sent.some((call) => call.method === "uiSet")).toBe(false);
        expect(store.get().doc.global.showClosed).toBe(false);

        await store.update({ density: "compact" }, { scope: "global", layer: "store" });
        expect(sent.find((call) => call.method === "uiSet")?.params).toMatchObject({ ifRev: 1 });
    });

    test("two quick changes and a revision conflict on the first: the server and the page keep both and the other tab's", async () => {
        const sent: Record<string, unknown>[] = [];
        // The server holds the other tab's change at revision 2; this tab read revision 1.
        let server = { rev: 1, value: mineDoc as unknown };
        const store = createWorkSettingsStore({
            storage: memoryStorage(),
            hasPeople: async () => true,
            call: async (method, params) => {
                if (method === "mySet") {
                    sent.push(params);

                    if (params.ifRev !== server.rev) {
                        return failReply(method, [errorDiagnostic("REV_CONFLICT", "newer")]);
                    }

                    server = { rev: server.rev + 1, value: params.value };
                    return okReply<unknown>(method, { rev: server.rev });
                }

                if (method === "myGet") {
                    return okReply<unknown>(method, { values: { [WEB_SETTINGS_KEY]: server } });
                }

                return okReply<unknown>(method, { values: { [WEB_SETTINGS_KEY]: { value: storeDoc, rev: 1 } } });
            },
        });

        await store.start();
        // Make the other tab's write land before this tab's first write is sent.
        server = { rev: 2, value: { v: 1, global: { density: "compact", look: "native" }, projects: {} } };
        const first = store.update({ showClosed: true }, { scope: "global" });
        const second = store.update({ letterKeys: false }, { scope: "global" });
        expect(await first).toBe(true);
        expect(await second).toBe(true);

        expect(server.value).toMatchObject({ global: { look: "native", showClosed: true, letterKeys: false } });
        expect(store.get().mine?.global).toMatchObject({ look: "native", showClosed: true, letterKeys: false });
        expect(sent.at(-1)?.ifRev).toBe(3);
    });

    test("reset forgets the person who left: the next start reads the new person, with no revision of the old one", async () => {
        let who = "alice";
        const docs: Record<string, { value: unknown; rev: number }> = {
            alice: { value: { v: 1, global: { density: "compact" }, projects: {} }, rev: 7 },
            bob: { value: { v: 1, global: { look: "native" }, projects: {} }, rev: 1 },
        };
        const sent: Record<string, unknown>[] = [];
        const store = createWorkSettingsStore({
            storage: memoryStorage(),
            hasPeople: async () => true,
            call: async (method, params) => {
                if (method === "mySet") {
                    sent.push(params);
                    return okReply<unknown>(method, { rev: docs[who].rev + 1 });
                }

                const found = method === "myGet" ? docs[who] : { value: storeDoc, rev: 1 };
                return okReply<unknown>(method, { values: { [WEB_SETTINGS_KEY]: found } });
            },
        });

        await store.start();
        expect(store.get().mine?.global).toEqual({ density: "compact" });

        store.reset();
        expect(store.get().mine).toBeNull();
        who = "bob";
        await store.start();
        expect(store.get().mine?.global).toEqual({ look: "native" });

        await store.update({ showClosed: true }, { scope: "global" });
        expect(sent.at(-1)).toMatchObject({ ifRev: 1, value: { global: { look: "native", showClosed: true } } });
        expect(sent.at(-1)?.value).not.toMatchObject({ global: { density: "compact" } });
    });

    test("a revision that waits behind a write is dropped when the person changed", async () => {
        const docs: Record<string, unknown> = { alice: mineDoc, bob: mineDoc };
        let who = "alice";
        const sent: string[] = [];
        const held = Promise.withResolvers<void>();
        const writing = Promise.withResolvers<void>();
        const store = createWorkSettingsStore({
            storage: memoryStorage(),
            hasPeople: async () => true,
            call: async (method) => {
                if (method === "mySet") {
                    sent.push(who);
                    writing.resolve();
                    await held.promise;
                    return okReply<unknown>(method, { rev: 2 });
                }

                const value = method === "myGet" ? docs[who] : storeDoc;
                return okReply<unknown>(method, { values: { [WEB_SETTINGS_KEY]: { value, rev: 1 } } });
            },
        });
        await store.start();
        const saved = store.update({ showClosed: false }, { scope: "global" });
        const revised = store.revise(() => ({ global: { density: "comfortable" }, projects: {} }));

        await writing.promise;
        store.reset();
        who = "bob";
        held.resolve();
        await saved;
        await revised;

        expect(sent).toEqual(["alice"]);
    });

    test("a failed read of the person's document never sends their change to the shared one, and is read again", async () => {
        const asked: string[] = [];
        let fail = true;
        const store = createWorkSettingsStore({
            storage: memoryStorage(),
            hasPeople: async () => true,
            call: async (method) => {
                asked.push(method);

                if (method === "myGet" && fail) {
                    throw new Error("fixture network down");
                }

                if (method === "mySet" || method === "uiSet") {
                    return okReply<unknown>(method, { rev: 2 });
                }

                return okReply<unknown>(method, {
                    values: { [WEB_SETTINGS_KEY]: { value: method === "myGet" ? mineDoc : storeDoc, rev: 1 } },
                });
            },
        });

        await store.start();
        expect(store.get().mine).toBeNull();

        expect(await store.update({ showClosed: true }, { scope: "global" })).toBe(false);
        expect(asked).not.toContain("uiSet");
        expect(asked.filter((method) => method === "myGet")).toHaveLength(2);

        fail = false;
        expect(await store.update({ showClosed: true }, { scope: "global" })).toBe(true);
        expect(asked).not.toContain("uiSet");
        expect(asked.at(-1)).toBe("mySet");
        expect(store.get().mine?.global).toMatchObject({ density: "compact", showClosed: true });
    });
});

describe("a revision the server refuses leaves what is stored on the page", () => {
    const stored = { v: 1, global: { density: "comfortable" }, projects: {} };
    const wanted = () => ({ v: 1, global: { density: "compact" }, projects: {} });

    /** A server that refuses every write; `down` makes the reads after the refusal fail too. */
    function refusing(people: boolean, down = false) {
        const storage = memoryStorage();
        let refused = false;
        const store = createWorkSettingsStore({
            storage,
            hasPeople: async () => people,
            call: async (method) => {
                if (method === "uiSet" || method === "mySet") {
                    refused = true;
                    return failReply(method, [errorDiagnostic("NOT_ALLOWED", "no")]);
                }

                if (down && refused) {
                    throw new Error("offline");
                }

                return okReply<unknown>(method, { values: { [WEB_SETTINGS_KEY]: { value: stored, rev: 1 } } });
            },
        });
        return { storage, store };
    }

    for (const down of [false, true]) {
        test(`the shared document, ${down ? "the read fails too" : "read again"}`, async () => {
            const { storage, store } = refusing(false, down);
            await store.start();

            await expect(store.revise(wanted)).rejects.toThrow();
            expect(store.get().doc.global.density).toBe("comfortable");
            const local: unknown = SafeJSON.parse(storage.read(LOCAL_DOC_KEY) ?? "{}");
            expect(parseSettingsDoc(local).global.density).toBe("comfortable");
        });

        test(`the person's own document, ${down ? "the read fails too" : "read again"}`, async () => {
            const { store } = refusing(true, down);
            await store.start();

            await expect(store.revise(wanted)).rejects.toThrow();
            expect(store.get().mine?.global.density).toBe("comfortable");
        });
    }
});

describe("an undo of a settings change reads the stored settings, not this tab's copy", () => {
    /** A tab that changed the tree depth, and the server it wrote to; `elsewhere` is another tab's write. */
    async function changed() {
        const server = { rev: 1, value: parseSettingsDoc({ global: { density: "comfortable" } }) };
        const racing: (() => void)[] = [];
        const store = createWorkSettingsStore({
            storage: memoryStorage(),
            call: async (method, params) => {
                if (method === "uiGet") {
                    return okReply<unknown>(method, { values: { [WEB_SETTINGS_KEY]: structuredClone(server) } });
                }

                racing.shift()?.();

                if (params.ifRev !== server.rev) {
                    return failReply(method, [errorDiagnostic("REV_CONFLICT", "newer")]);
                }

                server.rev += 1;
                server.value = parseSettingsDoc(params.value);
                return okReply<unknown>(method, { rev: server.rev });
            },
        });
        await store.start();
        const before = writeLayerOf(store.get());
        await store.update({ treeOpenLevels: 4 }, { scope: "global" });
        const written = writeLayerOf(store.get());
        const elsewhere = (global: Partial<WebSettings>) => {
            server.rev += 1;
            server.value = patchDoc(server.value, global, "global");
        };
        return { server, store, racing, elsewhere, made: { before, written } };
    }

    test("a plain undo writes the old value back", async () => {
        const { server, store, made } = await changed();

        expect(await revertSettings(made, store)).toEqual([]);
        expect(server.value.global.treeOpenLevels).toBe(WORK_SETTINGS_DEFAULTS.treeOpenLevels);
    });

    test("a later change of the same setting elsewhere stays and is named", async () => {
        const { server, store, elsewhere, made } = await changed();
        elsewhere({ treeOpenLevels: 6 });

        expect(await revertSettings(made, store)).toEqual(["global treeOpenLevels"]);
        expect(server.value.global.treeOpenLevels).toBe(6);
    });

    test("a change of another setting elsewhere stays beside the undone one", async () => {
        const { server, store, elsewhere, made } = await changed();
        elsewhere({ showClosed: true });

        expect(await revertSettings(made, store)).toEqual([]);
        expect(server.value.global).toMatchObject({
            showClosed: true,
            treeOpenLevels: WORK_SETTINGS_DEFAULTS.treeOpenLevels,
        });
    });

    test("a change between the read and the write is read again, not overwritten", async () => {
        const { server, store, racing, elsewhere, made } = await changed();
        racing.push(() => elsewhere({ treeOpenLevels: 6 }));

        expect(await revertSettings(made, store)).toEqual(["global treeOpenLevels"]);
        expect(server.value.global.treeOpenLevels).toBe(6);
    });
});
