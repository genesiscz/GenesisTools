import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proveLoadedCode, recheckLoadedCode } from "./code-proof";
import { onLoadedCodeChange } from "./loaded-modules";

test("a code change restarts only once the loaded modules read the same at two checks in a row", async () => {
    // The newest mtime per check: unchanged, a checkout writing (three different values), then quiet.
    const reads = [100, 250, 260, 270, 270, 270];
    const seen: number[] = [];
    let changed = 0;

    onLoadedCodeChange({
        root: "/work/app/",
        startedAt: 200,
        everyMs: 2,
        newest: () => {
            const value = reads[Math.min(seen.length, reads.length - 1)] ?? 0;
            seen.push(value);
            return value;
        },
        onChanged: () => {
            changed++;
        },
    });

    while (changed === 0 && seen.length < 20) {
        await Bun.sleep(2);
    }
    await Bun.sleep(10);

    // It fired at the fifth read (270 twice), and the checks stopped there.
    expect(changed).toBe(1);
    expect(seen).toEqual([100, 250, 260, 270, 270]);
});

test("code that did not change since the start never restarts, and stop ends the checks", async () => {
    let reads = 0;
    let changed = false;
    const stop = onLoadedCodeChange({
        root: "/work/app/",
        startedAt: 500,
        everyMs: 2,
        newest: () => {
            reads++;
            return 400;
        },
        onChanged: () => {
            changed = true;
        },
    });

    await Bun.sleep(15);
    stop();
    const afterStop = reads;
    await Bun.sleep(10);

    expect(changed).toBe(false);
    expect(reads).toBe(afterStop);
});

test("a code proof holds while every loaded module keeps its bytes, and none is given for code it cannot vouch for", () => {
    const dir = mkdtempSync(join(tmpdir(), "code-proof-"));
    const [entry, helper] = ["entry.ts", "helper.ts"].map((name) => join(dir, name));

    try {
        writeFileSync(entry, "entry one");
        writeFileSync(helper, "helper one");
        const paths = [entry, helper];
        const startedAt = Date.now() + 60_000;
        const proof = proveLoadedCode({ mustHold: ["/helper.ts"], startedAt, paths });

        if (!proof) {
            throw new Error("no proof for modules older than the process");
        }

        expect(recheckLoadedCode(proof)).toBe(proof);

        // The same bytes written again (a checkout there and back) are the same code.
        writeFileSync(helper, "helper one");
        const moved = recheckLoadedCode(proof);
        expect(moved).not.toBeNull();
        expect(moved).not.toBe(proof);

        writeFileSync(helper, "helper two");
        expect(recheckLoadedCode(proof)).toBeNull();
        expect(recheckLoadedCode({ ...proof, bun: "0.0.0" })).toBeNull();
        rmSync(entry);
        expect(recheckLoadedCode(proof)).toBeNull();

        // Edited after the process started: the file on disk is not the code that ran.
        expect(proveLoadedCode({ mustHold: [], startedAt: 0, paths: [helper] })).toBeNull();
        // The runtime does not list the module in question.
        expect(proveLoadedCode({ mustHold: ["/builder.ts"], startedAt, paths: [helper] })).toBeNull();
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
