import { expect, test } from "bun:test";
import { join } from "node:path";

/** The nice value a process ends with when it starts at `from` and asks for 10. */
async function niceAfter(from: number): Promise<string> {
    const code = `import { getPriority } from "node:os"; import { yieldAtLeast } from "${join(import.meta.dir, "priority.ts")}"; yieldAtLeast(10); console.log(getPriority());`;
    const proc = Bun.spawn(["nice", "-n", String(from), process.execPath, "-e", code], {
        env: process.env,
        stdout: "pipe",
        stderr: "inherit",
    });
    return (await new Response(proc.stdout).text()).trim();
}

test.skipIf(process.platform === "win32")("a process that is already nicer than asked stays as it is", async () => {
    expect(await niceAfter(15)).not.toBe("10");
    expect(Number(await niceAfter(15))).toBeGreaterThanOrEqual(15);
});
