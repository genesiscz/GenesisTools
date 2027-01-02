import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshot } from "./screens-runner";

/** A program in place of the app: it writes the picture behind `--snapshot` and prints `text`. */
function app(text: string): string {
    const file = join(mkdtempSync(join(tmpdir(), "screens-app-")), "app.sh");
    writeFileSync(file, `#!/bin/sh\necho "$@" > "$3"\nprintf '%b' '${text}'\n`);
    chmodSync(file, 0o755);
    return file;
}

describe("one run of the app for a picture", () => {
    const shoot = async (text: string) => {
        const raw = join(mkdtempSync(join(tmpdir(), "screens-raw-")), "a.png");
        const result = await snapshot({ binary: app(text), args: ["--voices", "--x"], raw, env: {} });
        return { ...result, args: (await Bun.file(raw).text()).trim() };
    };

    test("gives the face its picture without activation", async () => {
        const result = await shoot("assistant voice: 4 elements, 2 keys with a name, 0 without\n");
        expect(result.faults).toEqual([]);
        expect(result.args).toMatch(/^--voices --snapshot \S+ --no-activate --x$/);
    });

    test("fails on a control without a name, whatever the face is called", async () => {
        const named = await shoot("assistant voice: 4 elements, 1 keys with a name, 1 without\n  nameless: AXButton\n");
        expect(named.faults).toEqual(["nameless: AXButton"]);
        const counted = await shoot("voices voice: 4 elements, 1 keys with a name, 2 without\n");
        expect(counted.faults).toEqual(["2 controls without a name"]);
    });
});
