import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { boundedCommand } from "@genesiscz/utils/process/bounded-command";
import { enterOrLeave } from "./keys";

const MODULE = join(import.meta.dir, "foreground.ts");

/**
 * The launcher's case in a real pseudo-terminal (`script`): an interactive zsh child runs `exec <shell function>`, as
 * `tools claude run` does with `ccc`, and the function forks a command with job control, so zsh's group holds the
 * terminal when it exits (a plain `f` without `exec` gives it back). Then a terminal call of the parent
 * fails (here EIO, because the group of a child of `script` is orphaned; in a shell tab it is a SIGTTOU stop).
 */
async function runInPty(reclaim: boolean, childGroup?: number): Promise<{ state: unknown; raw: string }> {
    const dir = mkdtempSync(join(tmpdir(), "foreground-"));
    const outFile = join(dir, "result.json");
    const code = [
        `import { reclaimTerminalForeground, terminalForegroundOwner } from ${SafeJSON.stringify(MODULE)};`,
        `import { writeFileSync } from "node:fs";`,
        "const initial = terminalForegroundOwner(0);",
        `const child = Bun.spawn({ cmd: ["/bin/zsh", "-fic", "f() { /bin/sh -c 'exit 0'; }; exec f"], stdio: ["inherit", "inherit", "inherit"] });`,
        "await child.exited;",
        `const state = ${reclaim} ? reclaimTerminalForeground(0, { initial, childGroup: ${childGroup ?? "child.pid"} }) : null;`,
        `let raw = "ok";`,
        "try { process.stdin.setRawMode(true); process.stdin.setRawMode(false); } catch (error) { raw = String(error); }",
        `writeFileSync(${SafeJSON.stringify(outFile)}, JSON.stringify({ state, raw }));`,
        "process.exit(0);",
    ].join("\n");
    try {
        const proc = await boundedCommand({
            command: ["script", "-q", "/dev/null", "bun", "-e", code],
            timeoutMs: 5_000,
            environment: { ...process.env, GENESIS_TOOLS_HOME: dir },
        });
        if (proc.status !== 0) {
            throw new Error(`PTY fixture failed: ${proc.stderr}`);
        }

        return SafeJSON.parse(readFileSync(outFile, "utf8"), { strict: true }) as { state: unknown; raw: string };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe.skipIf(process.platform !== "darwin")("the terminal after a job-control child ends", () => {
    test("NEGATIVE CONTROL: without the reclaim, the parent cannot switch the terminal to raw mode", async () => {
        const result = await runInPty(false);

        expect(result.raw).not.toBe("ok");
    });

    test("a launch cannot reclaim a foreground group it did not create", async () => {
        const result = await runInPty(true, -1);
        expect(result.state).toMatchObject({ status: "unavailable" });
        expect(result.raw).not.toBe("ok");
    });

    test("the reclaim gives the terminal back, and raw mode works again", async () => {
        const result = await runInPty(true);

        expect(result.state).toMatchObject({ status: "reclaimed" });
        expect(result.raw).toBe("ok");
    });
});

describe("enterOrLeave", () => {
    /** A keyboard of a test: it says when it is in raw mode and who still listens. */
    function keyboard() {
        const input = Object.assign(new EventEmitter(), {
            isTTY: true,
            raw: false,
            setRawMode(raw: boolean) {
                input.raw = raw;
            },
            resume: () => input,
            pause: () => input,
        });
        return input;
    }

    test("Enter goes on, Escape and Ctrl-C leave, and an arrow or a letter does nothing", async () => {
        for (const [typed, key] of [
            ["\r", "enter"],
            ["\u001b", "leave"],
            ["\u0003", "leave"],
        ] as const) {
            const input = keyboard();
            const answer = enterOrLeave({ input });
            expect(input.raw).toBe(true);
            input.emit("data", Buffer.from("\u001b[A"));
            input.emit("data", Buffer.from("x"));
            expect(input.listenerCount("data")).toBe(1);
            input.emit("data", Buffer.from(typed));
            expect([await answer, input.raw, input.listenerCount("data")]).toEqual([key, false, 0]);
        }
    });

    test("keys that come together count in their order, and a key that comes in two pieces is one key", async () => {
        for (const [chunks, key] of [
            [["\u0003\r"], "leave"],
            [["x\u0003y"], "leave"],
            [["\r\u0003"], "enter"],
            [["\u001b[A\r"], "enter"],
            [["\u001b", "[A", "\r"], "enter"],
            [["\u001b[1;", "5C", "\u0004"], "leave"],
            [["\u001b\u001b"], "leave"],
        ] as const) {
            const input = keyboard();
            const answer = enterOrLeave({ input });

            for (const chunk of chunks) {
                input.emit("data", Buffer.from(chunk));
            }

            expect([chunks, await answer]).toEqual([chunks, key]);
        }
    });

    test("a wait that the caller ends gives the keyboard back", async () => {
        const input = keyboard();
        const over = new AbortController();
        const answer = enterOrLeave({ input, signal: over.signal });
        over.abort();
        expect([await answer, input.raw, input.listenerCount("data")]).toEqual([null, false, 0]);
        expect(await enterOrLeave({ input, signal: over.signal })).toBeNull();
        expect(input.raw).toBe(false);
    });
});
