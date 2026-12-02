import { expect, test } from "bun:test";
import { SafeJSON } from "@genesiscz/utils/json";
import { setupTaskIntegrationHome, type TaskRunResult } from "./task-integration-env";

const taskEnv = setupTaskIntegrationHome();
const SESSION = "zzp-1-admin-test";

function taskAsync(args: string[]): Promise<TaskRunResult> {
    return new Promise((resolve) => {
        const child = taskEnv.taskSpawn(args);
        let stdout = "";
        let stderr = "";

        child.stdout?.on("data", (chunk) => {
            stdout += String(chunk);
        });
        child.stderr?.on("data", (chunk) => {
            stderr += String(chunk);
        });
        child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    });
}

test("get, logs, tail and wait never answer a name that never started with another session", async () => {
    expect(taskEnv.task(["run", "--session", SESSION, "--no-tty", "--", "echo", "hi"]).code).toBe(0);

    const reads = [["get"], ["logs", "--raw"], ["tail", "--raw"], ["wait", "--timeout", "1"]];

    // One command at a time, its three reads together: twelve cold processes at once starve a parallel test run.
    for (const [command, ...rest] of reads) {
        const [missing, prefix, exact] = await Promise.all([
            taskAsync([command, "--session", "zzp-1-adm-tst", ...rest]),
            taskAsync([command, "--session", "zzp-1-admin", ...rest]),
            taskAsync([command, "--session", SESSION, ...rest]),
        ]);

        expect({ command, code: missing.code }).toEqual({ command, code: 1 });
        expect(missing.stdout).toBe("");
        expect(missing.stderr).toContain('Session "zzp-1-adm-tst" not found');
        expect(missing.stderr).not.toContain("State:");
        expect(missing.stderr).not.toContain("(resolved");

        expect({ command, code: prefix.code }).toEqual({ command, code: 0 });
        expect(prefix.stderr).toContain(`(resolved "zzp-1-admin" to "${SESSION}": no session has exactly that name)`);

        expect({ command, code: exact.code }).toEqual({ command, code: 0 });
        expect(exact.stderr).not.toContain("(resolved");
    }
}, 90_000);

test("stop and clean take the exact name and delete nothing for a guess", async () => {
    expect(taskEnv.task(["run", "--session", SESSION, "--no-tty", "--", "echo", "hi"]).code).toBe(0);

    const [missing, prefix, stopPrefix] = await Promise.all([
        taskAsync(["clean", "--session", "zzp-1-adm-tst"]),
        taskAsync(["clean", "--session", "zzp-1-admin"]),
        taskAsync(["stop", "--session", "zzp-1-admin", "--timeout", "1"]),
    ]);

    expect(missing.code).toBe(1);
    expect(prefix.code).toBe(1);
    expect(prefix.stderr).toContain(`takes the exact name, and "${SESSION}" is the only name that contains it`);
    expect(stopPrefix.code).toBe(1);

    const listed = taskEnv.task(["sessions", "--json"]);
    const names = (SafeJSON.parse(listed.stdout, { strict: true }) as Array<{ name: string }>).map((s) => s.name);
    expect(names).toContain(SESSION);

    expect(taskEnv.task(["clean", "--session", SESSION]).code).toBe(0);
    expect(taskEnv.task(["sessions", "--json"]).stdout).not.toContain(SESSION);
}, 60_000);
