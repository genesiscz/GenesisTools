import { describe, expect, test } from "bun:test";
import {
    createWorkSettingsStore,
    type MineSettingsDoc,
    parseMineDoc,
    parseSettings,
    parseSettingsDoc,
    type SettingsStorage,
    settingsFor,
    WEB_SETTINGS_KEY,
    type WebSettings,
    type WebSettingsDoc,
    WORK_SETTINGS_DEFAULTS,
} from "@app/work/ui/lib/settings";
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
        await store.update({ showClosed: true }, "global");
        const mySet = sent.find((call) => call.method === "mySet");
        expect(mySet?.params).toMatchObject({ ifRev: 1, value: { global: { density: "compact", showClosed: true } } });
        expect(sent.some((call) => call.method === "uiSet")).toBe(false);
        expect(store.get().doc.global.showClosed).toBe(false);

        await store.update({ density: "compact" }, "global", undefined, "store");
        expect(sent.find((call) => call.method === "uiSet")?.params).toMatchObject({ ifRev: 1 });
    });
});
