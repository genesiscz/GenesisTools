import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { getStyle } from "@genesiscz/utils/recording-editor/style-library/store";
import { captureOutput } from "@genesiscz/utils/test/capture-out";
import { Command } from "commander";
import { register } from "./styles";

const home = () => mkdtempSync(join(tmpdir(), "styles-cli-"));
const before = env.get("GENESIS_TOOLS_HOME");

beforeEach(() => {
    env.testing.set("GENESIS_TOOLS_HOME", home());
});

afterAll(() => {
    if (before === undefined) {
        env.testing.unset("GENESIS_TOOLS_HOME");
        return;
    }

    env.testing.set("GENESIS_TOOLS_HOME", before);
});

/** One `tools recorder styles` call, in this process. */
async function styles(...args: string[]) {
    const program = new Command().exitOverride();
    register(program);
    const printed = await captureOutput(async () => {
        await program.parseAsync(["styles", ...args], { from: "user" });
    });
    process.exitCode = 0;
    return printed;
}

describe("recorder styles", () => {
    it("keeps what the source style does that the file over it does not say", async () => {
        const file = join(home(), "over.json");
        writeFileSync(file, SafeJSON.stringify({ ms: 600 }));
        const source = getStyle("crossfade");

        const { stderr } = await styles("save", "Longer", "--from", "crossfade", "--transition", file, "--json");
        expect(stderr).toBe("");
        const saved = getStyle("my-longer");

        if (source?.kind !== "transition" || saved?.kind !== "transition") {
            throw new Error("save wrote no transition");
        }

        expect(saved.transition).toEqual({ ...source.transition, ms: 600, title: "Longer" });

        writeFileSync(file, SafeJSON.stringify({ fill: { color: "#00FF00" } }));
        await styles("save", "Greener", "--from", "karaoke", "--look", file, "--json");
        const base = getStyle("karaoke");
        const greener = getStyle("my-greener");
        expect(greener?.kind === "text" && greener.look.said).toEqual(base?.kind === "text" && base.look.said);
        expect(greener?.kind === "text" && greener.look.fill).toMatchObject({ color: "#00FF00" });
    });

    it("says the values of a flag that was given without one", async () => {
        for (const [flag, value] of [
            ["--kind", "transition"],
            ["--use", "caption"],
        ]) {
            const { stderr } = await styles("list", flag);
            expect(stderr).toContain(value);
            expect(stderr).toContain("tools recorder styles list");
        }
    });
});
