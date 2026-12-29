import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOME_SANDBOX_VARIABLE, homeSandboxArgs, insideHomeSandbox, sandboxStarts } from "./test-home-sandbox";

const base = realpathSync(mkdtempSync(join(tmpdir(), "home-sandbox-")));
const command = ["bun", "test", "a.test.ts"];
const mac = { root: base, env: {}, platform: "darwin" as const, canStart: () => true };

afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("insideHomeSandbox", () => {
    test("wraps the command on macOS and leaves it alone everywhere else", () => {
        expect(insideHomeSandbox(command, mac).slice(-3)).toEqual(command);
        expect(insideHomeSandbox(command, mac)[0]).toBe("/usr/bin/sandbox-exec");
        expect(insideHomeSandbox(command, { ...mac, platform: "linux" })).toEqual(command);
    });

    test("says so when no sandbox starts, and stays quiet when somebody switched it off", () => {
        const told: string[] = [];
        const refused = { ...mac, canStart: () => false, warn: (message: string) => told.push(message) };

        expect(insideHomeSandbox(command, refused)).toEqual(command);
        expect(told).toHaveLength(1);
        expect(insideHomeSandbox(command, { ...refused, env: { [HOME_SANDBOX_VARIABLE]: "0" } })).toEqual(command);
        expect(insideHomeSandbox(command, { ...refused, platform: "linux" })).toEqual(command);
        expect(told).toHaveLength(1);
    });

    test("the two opt-outs switch it off", () => {
        for (const name of [HOME_SANDBOX_VARIABLE, "GENESIS_TOOLS_TEST_ALLOW_REAL_HOME"]) {
            const value = name === HOME_SANDBOX_VARIABLE ? "0" : "1";
            expect(insideHomeSandbox(command, { ...mac, env: { [name]: value } })).toEqual(command);
        }
    });
});

// The profile runs around a small shell with a throwaway folder as the home. A run that already is inside the sandbox
// can still start it: sandbox-exec itself is started outside.
test.skipIf(process.platform !== "darwin" || !sandboxStarts())(
    "the kernel refuses writes and deletes in the home, and nothing else",
    () => {
        const home = join(base, "home.with+signs");
        const checkout = join(home, "checkout");
        const logs = join(home, ".genesis-tools", "logs");
        mkdirSync(checkout, { recursive: true });
        mkdirSync(logs, { recursive: true });
        mkdirSync(join(home, "keep"));
        const script = [
            "echo x > $H/config.json; rmdir $H/keep",
            "echo x > $H/checkout/report; echo x > $H/../outside",
            "echo x > $H/.genesis-tools/logs/2026-01-02-processes.jsonl; echo x > $H/.genesis-tools/logs/2026-01-02.log",
            "ps -p $$ -o pid= > $H/checkout/ps",
        ].join("; ");
        Bun.spawnSync([...homeSandboxArgs({ home, writable: [checkout] }), "/bin/sh", "-c", script], {
            env: { H: home, PATH: "/bin:/usr/bin" },
            stderr: "ignore",
        });
        const there = (path: string) => existsSync(join(home, path));

        expect(there("config.json")).toBe(false);
        expect(there("keep")).toBe(true);
        expect(there("checkout/report")).toBe(true);
        expect(there("../outside")).toBe(true);
        expect(there(".genesis-tools/logs/2026-01-02-processes.jsonl")).toBe(true);
        expect(there(".genesis-tools/logs/2026-01-02.log")).toBe(false);
        expect(Bun.file(join(checkout, "ps")).size).toBeGreaterThan(1);
    }
);
