import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "@app/bazar/lib/config/defaults";
import { checkBazarConfig, configValueAt, migrateBazarConfig, setBazarConfigValue } from "@app/bazar/lib/config/load";
import { SafeJSON } from "@genesiscz/utils/json";
import { Storage } from "@genesiscz/utils/storage/storage";

describe("bazar config", () => {
    test("a __proto__ or constructor key never reaches a prototype, and inherited names are no config values", () => {
        const raw = SafeJSON.parse(
            '{"__proto__": {"polluted": true}, "global": {"__proto__": {"run": 1}}, "sources": {"constructor": {"enabled": false}, "__proto__": {"enabled": false}}, "profiles": {"toString": {"enabled": true, "queries": {}}}}',
            { strict: true }
        );
        const { config, problems } = checkBazarConfig(raw);

        expect(Object.getPrototypeOf(config.global)).toBe(Object.prototype);
        expect(Object.hasOwn(config.sources, "constructor")).toBe(false);
        expect(Object.keys(config.sources)).toEqual(Object.keys(DEFAULT_CONFIG.sources));
        expect(config.profiles.toString).toMatchObject({ enabled: true, queries: {} });
        expect(problems).toContain("global.__proto__: a reserved key name; it is ignored");
        expect(configValueAt(config, "global.constructor")).toBeUndefined();
        expect(configValueAt(config, "global.run.confirmPerRun")).toBe(40);
        expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
    });

    test("array contents are checked: a null rule or one without an id is dropped, the valid ones stay", () => {
        const config = migrateBazarConfig({
            profiles: {
                ps5: {
                    targets: ["ps5_pro", 3],
                    notify: {
                        rules: [
                            null,
                            { events: ["created"], classes: [] },
                            { id: "ok", events: ["created"], classes: [] },
                        ],
                    },
                },
            },
            sources: { bazos: { route: 5 }, extra: { enabled: true, pacing: { minGapMs: "fast" } } },
        });

        expect(config.profiles.ps5.notify.rules.map((rule) => rule.id)).toEqual(["ok"]);
        expect(config.profiles.ps5.targets).toEqual(DEFAULT_CONFIG.profiles.ps5.targets);
        expect(config.sources.bazos.route).toBe("api");
        expect(config.sources.extra).toEqual({ enabled: true });
    });

    test("config set refuses a value the load would not use, and a key that reaches a prototype; a good one is written", async () => {
        const storage = new Storage(`bazar-config-test-${process.pid}`);

        try {
            await expect(
                setBazarConfigValue({ key: "profiles.ps5.notify.rules", value: [{ events: [] }], storage })
            ).rejects.toThrow("not a valid notify rule");
            await expect(setBazarConfigValue({ key: "global.__proto__.x", value: 1, storage })).rejects.toThrow(
                "not a usable key"
            );
            await setBazarConfigValue({ key: "global.run.confirmPerRun", value: 5, storage });

            expect(migrateBazarConfig(await storage.getConfig()).global.run.confirmPerRun).toBe(5);
        } finally {
            await storage.clearConfig();
        }
    });
});
