import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { CONFIG_VERSION } from "@genesiscz/utils/ai/config/schema";
import { fingerprintOf } from "@genesiscz/utils/ai/media/order";
import { giveYes, setLimit } from "@genesiscz/utils/ai/media/person";
import { listOrders, readLimit, readOrder, saveOrder } from "@genesiscz/utils/ai/media/store";
import { agentHere } from "@genesiscz/utils/cli/person";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { Command } from "commander";
import { registerVideoCommand } from "../video";
import { registerMediaCommands } from "./index";

/** The commands at a terminal that no person sits at. None of them may spend, ask for the vault key or reach a service. */

let home: string;
let printed: string[] = [];
let requests = 0;
const realFetch = globalThis.fetch;
const VIDEO = ["video", "a cloud", "--model", "xai/grok-imagine-video-1.5-lite", "--account", "work"];
const SHORT = [...VIDEO, "--seconds", "5", "--size", "720p", "--json"];

async function run(...args: string[]): Promise<number> {
    printed = [];
    process.exitCode = 0;
    const program = new Command("ai").exitOverride();
    registerMediaCommands(program);
    registerVideoCommand(program);
    const spies = [
        spyOn(out, "result").mockImplementation((text: unknown) => void printed.push(String(text))),
        spyOn(out, "println").mockImplementation((text: unknown) => void printed.push(String(text))),
        spyOn(out.log, "error").mockImplementation((text: unknown) => void printed.push(String(text))),
    ];

    try {
        await program.parseAsync(args, { from: "user" });
        return process.exitCode;
    } finally {
        process.exitCode = 0;

        for (const spy of spies) {
            spy.mockRestore();
        }
    }
}

const answer = () => SafeJSON.parse(printed.join("\n"), { strict: true });

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "gt-ai-media-"));
    env.testing.set("GENESIS_TOOLS_HOME", home);
    requests = 0;
    const refuse = async () => {
        requests++;
        throw new Error("A test tried to reach the network");
    };
    globalThis.fetch = Object.assign(refuse, { preconnect: () => {} });
    // A key in plain text: an ordinary load of the accounts would move it into the vault and ask for its key.
    const credentials = { apiKey: "test-key" };
    const billing = { mode: "metered" };
    const account = {
        id: "acc_work",
        name: "work",
        provider: "xai",
        enabled: true,
        billing,
        credentials,
        useEnvApiKey: false,
    };
    mkdirSync(join(home, ".genesis-tools", "ai"), { recursive: true });
    const config = { version: CONFIG_VERSION, _schemaVersion: 3, accounts: [account], defaults: {} };
    writeFileSync(join(home, ".genesis-tools", "ai", "config.json"), SafeJSON.stringify(config));
    AiConfigStore.invalidate();
});
afterEach(() => {
    globalThis.fetch = realFetch;
    env.testing.unset("GENESIS_TOOLS_HOME");
    AiConfigStore.invalidate();
});

describe("tools ai media and tools ai video without a person", () => {
    test("nothing that looks, and nothing at a limit of 0, loads the accounts for writing or touches the vault", async () => {
        const load = spyOn(AiConfigStore, "load");

        try {
            expect(await run(...SHORT)).toBe(1);
            expect(printed.join()).toContain("The spending limit is 0");
            const [order] = listOrders();
            expect(order).toMatchObject({ state: "queued", quote: { maxUsd: 0.15 } });
            await giveYes([order ?? saveOrder(readOrder(""))], fingerprintOf(order ? [order] : []));
            const looks = [
                ["offers"],
                ["list"],
                ["show", order?.id ?? ""],
                ["limit"],
                ["resume"],
                ["resume", order?.id ?? ""],
            ];

            for (const look of looks) {
                expect([look[0], await run("media", ...look, ...(look[0] === "show" ? [] : ["--json"]))]).toEqual([
                    look[0],
                    0,
                ]);
                expect(() => answer()).not.toThrow();
            }

            expect(readOrder(order?.id ?? "").why?.code).toBe("limit");
            expect(load).not.toHaveBeenCalled();
        } finally {
            load.mockRestore();
        }

        expect(existsSync(join(home, ".genesis-tools", "security"))).toBe(false);
        expect(requests).toBe(0);
    });

    test("a video at a redirected stream draws no spinner", async () => {
        expect(await run(...SHORT)).toBe(1);
        const [order] = listOrders();
        saveOrder({ ...(order ?? readOrder("")), state: "failed" });
        const spinner = spyOn(p, "spinner");
        const terminal = process.stdout.isTTY;
        process.stdout.isTTY = false;

        try {
            expect(await run(...SHORT.filter((arg) => arg !== "--json"))).toBe(1);
            expect(printed.join()).toContain("failed");
            expect(spinner).not.toHaveBeenCalled();
        } finally {
            process.stdout.isTTY = terminal;
            spinner.mockRestore();
        }

        expect(requests).toBe(0);
    });

    test("an agent that takes its marks out of the environment is seen by its parents", () => {
        const parent = () => ({ harness: "claude-code", sessionId: null, pid: 7, by: "ancestor" as const });
        expect(agentHere({ processEnv: {}, behind: parent })).toBe("claude-code");
        expect(agentHere({ processEnv: {}, behind: () => null })).toBeNull();
        expect(agentHere({ processEnv: { CLAUDECODE: "1" }, behind: () => null })).toBe("claude-code");
    });

    test("without a person nobody raises the limit, settles an order or says yes", async () => {
        expect(await run("media", "limit", "10")).toBe(1);
        expect(readLimit().usd).toBe(0);
        await setLimit(10);
        expect(await run(...SHORT)).toBe(1);
        const [order] = listOrders();
        expect(order?.state).toBe("queued");
        saveOrder({ ...(order ?? readOrder("")), state: "unsure" });
        expect(await run("media", "settle", order?.id ?? "", "--as", "not-paid")).toBe(1);
        expect(readOrder(order?.id ?? "").state).toBe("unsure");
        expect(requests).toBe(0);
    });

    test.each([
        ["a length that the model does not have", [...VIDEO, "--seconds", "25", "--size", "720p"], "1 to 15 s"],
        ["no size", [...VIDEO, "--seconds", "5"], "name the size"],
        ["no account", ["video", "a cloud", "--model", "xai/grok-imagine-video-1.5-lite"], "the account that pays"],
        ["a word for a number", [...VIDEO, "--seconds", "five"], "takes a number"],
        ["an amount that is none", ["media", "limit", "ten"], "not an amount"],
    ])("%s is said in words and makes no order", async (_name, args, text) => {
        expect(await run(...args)).toBe(1);
        expect(printed.join()).toContain(text);
        expect(listOrders()).toEqual([]);
    });
});
