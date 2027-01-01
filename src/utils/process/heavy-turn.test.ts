import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { heavyElsewhere, heavyHolder, heavyTurn } from "./heavy-turn";

let home = "";
let restore: (() => void) | undefined;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "heavy-turn-"));
    const before = env.tools.getHome();
    env.testing.set("GENESIS_TOOLS_HOME", home);
    restore = () => env.testing.set("GENESIS_TOOLS_HOME", before);
});

afterEach(() => {
    restore?.();
    rmSync(home, { recursive: true, force: true });
});

describe("heavyTurn", () => {
    test("runs one piece of work at a time, and lets work inside it through", async () => {
        const seen: string[] = [];
        const waited: Array<string | undefined> = [];
        const running = Promise.withResolvers<void>();
        const first = heavyTurn("an export", async () => {
            running.resolve();
            await heavyTurn("its scan", async () => {
                seen.push("inner");
            });
            await Bun.sleep(150);
            seen.push("first ends");
        });
        await running.promise;
        expect(heavyHolder()?.what).toBe("an export");
        const second = heavyTurn("a scan", async () => seen.push("second"), {
            onWait: (holder) => waited.push(holder?.what),
        });
        await Promise.all([first, second]);
        expect(seen).toEqual(["inner", "first ends", "second"]);
        expect(waited).toEqual(["an export"]);
    });

    test("is taken over from a process that was killed in it", async () => {
        const ledger = join(home, "ledger");
        const script = join(import.meta.dir, "heavy-turn.ts");
        const code = `const { heavyTurn } = await import(${SafeJSON.stringify(script)}); const { appendFileSync } = await import("node:fs"); await heavyTurn("held", async () => { appendFileSync(${SafeJSON.stringify(ledger)}, "in"); await Bun.sleep(60000); });`;
        const child = Bun.spawn([process.execPath, "-e", code], { env: { ...process.env, GENESIS_TOOLS_HOME: home } });

        try {
            const deadline = Date.now() + 10_000;

            while (!existsSync(ledger)) {
                if (Date.now() > deadline) {
                    throw new Error("the child never took the heavy turn");
                }

                await Bun.sleep(10);
            }

            let ran = false;
            const mine = heavyTurn("after", async () => {
                ran = true;
                appendFileSync(ledger, " after");
            });
            await Bun.sleep(150);
            expect(ran).toBe(false);
            child.kill("SIGKILL");
            await mine;
            expect(readFileSync(ledger, "utf8")).toBe("in after");
        } finally {
            child.kill("SIGKILL");
        }
    });

    test("a lock that cannot be read any more names nobody", () => {
        mkdirSync(toolDataDir("locks", "heavy.lock"), { recursive: true });
        expect(heavyElsewhere()).toBeNull();
    });
});
