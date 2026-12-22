import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { claimControlRun } from "./internal";
import type { VerifyControl } from "./types";
import { runVerifyCommand, runVerifyControl, TS_VERIFY_CONTROL, trimOutput } from "./verify-command";

// The verify control writes a known-bad probe into the edited folder and runs the verify command once; a command that
// does not fail and name the probe proves nothing about that folder. `ls && test ! -e <probe>` stands in for a check
// that covers the folder (it lists the probe and exits 1) and `true` for one that does not, because tsc-rs is not on
// the CI runner. Every case checks that
// the probe is gone afterwards. `echo ran >> runs.log` counts how often the command ran.

const CONTROL: VerifyControl = {
    probeName: "probe-fixture.ts",
    probeContent: "export const probeFixture: number = 1;\n",
    expectInOutput: "probe-fixture.ts",
};
const COUNT_RUNS = "echo ran >> runs.log";
/** A checker of one folder: it lists it, and it fails while the probe is there. */
const check = (folder = ".", name = CONTROL.probeName): string => `ls ${folder} && test ! -e ${folder}/${name}`;

let dir = "";

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "fr-verify-control-"));
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

const probeIn = (folder: string, name = CONTROL.probeName): boolean => fs.existsSync(path.join(folder, name));

const runs = (): number => {
    const log = path.join(dir, "runs.log");
    return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").length : 0;
};

describe("runVerifyCommand with a control", () => {
    test("`true` never names the probe: missed, status unknown, the reason, and the real verify does not run", () => {
        const result = runVerifyCommand({ command: "true", cwd: dir, control: CONTROL });
        expect(result.control).toBe("missed");
        expect(result.status).toBe("unknown");
        expect(result.exitCode).toBeNull();
        expect(result.error).toContain("the verify command did not report the probe");
        expect(probeIn(dir)).toBe(false);

        const counted = runVerifyCommand({ command: COUNT_RUNS, cwd: dir, control: CONTROL });
        expect(counted.control).toBe("missed");
        expect(runs()).toBe(1);
        expect(probeIn(dir)).toBe(false);
    });

    test("a failing checker with probeDir = cwd is caught, then the real verify runs once more without the probe", () => {
        const result = runVerifyCommand({ command: check(), cwd: dir, probeDir: dir, control: CONTROL });
        expect(result.control).toBe("caught");
        expect(result.status).toBe("pass");
        expect(result.exitCode).toBe(0);
        expect(result.shown.join("\n")).not.toContain(CONTROL.probeName);
        expect(probeIn(dir)).toBe(false);

        const counted = runVerifyCommand({
            command: `ls && ${COUNT_RUNS} && test ! -e ${CONTROL.probeName}`,
            cwd: dir,
            control: CONTROL,
        });
        expect(counted.control).toBe("caught");
        expect(runs()).toBe(2);
        expect(probeIn(dir)).toBe(false);
    });

    test("a command that lists the probe and ends 0 is missed, and the real verify does not run", () => {
        const result = runVerifyCommand({ command: `ls && ${COUNT_RUNS}`, cwd: dir, control: CONTROL });
        expect(result.control).toBe("missed");
        expect(result.status).toBe("unknown");
        expect(result.error).toContain("ended with exit 0 although a broken file was there");
        expect(runs()).toBe(1);
        expect(probeIn(dir)).toBe(false);
    });

    test("a relative cwd with no probeDir resolves the folder once", () => {
        const cwd = path.relative(process.cwd(), dir);
        const checked = runVerifyCommand({ command: check(), cwd, control: CONTROL });
        expect(checked.control).toBe("caught");
        expect(checked.status).toBe("pass");
        expect(probeIn(dir)).toBe(false);
    });

    test("the probe goes into probeDir: a check of another folder misses it", () => {
        const pkg = path.join(dir, "pkg");
        fs.mkdirSync(pkg);
        expect(runVerifyCommand({ command: check("pkg"), cwd: dir, probeDir: pkg, control: CONTROL }).control).toBe(
            "caught"
        );
        expect(runVerifyCommand({ command: check(), cwd: dir, probeDir: pkg, control: CONTROL }).control).toBe(
            "missed"
        );
        expect(probeIn(pkg)).toBe(false);
        expect(probeIn(dir)).toBe(false);
    });

    test("an existing file of the probe's name is refused and untouched, and nothing runs", () => {
        const existing = path.join(dir, CONTROL.probeName);
        fs.writeFileSync(existing, "keep\n");
        const result = runVerifyCommand({ command: `ls && ${COUNT_RUNS}`, cwd: dir, control: CONTROL });
        expect(result.status).toBe("unknown");
        expect(result.control).toBeUndefined();
        expect(result.error).toContain("already exists");
        expect(fs.readFileSync(existing, "utf8")).toBe("keep\n");
        expect(runs()).toBe(0);
    });
});

describe("runVerifyControl", () => {
    test("a timeout is unknown and the probe is still removed", () => {
        const run = runVerifyControl({ command: "sleep 3", cwd: dir, probeDir: dir, control: CONTROL, timeoutMs: 200 });
        expect(run.state).toBe("unknown");
        expect(run.reason).toContain("timed out");
        expect(probeIn(dir)).toBe(false);
    });

    test("a probe name with a folder in it is refused before anything is written", () => {
        const pkg = path.join(dir, "pkg");
        fs.mkdirSync(pkg);
        const run = runVerifyControl({
            command: COUNT_RUNS,
            cwd: dir,
            probeDir: pkg,
            control: { ...CONTROL, probeName: "../escape.ts" },
        });
        expect(run.state).toBe("unknown");
        expect(fs.readdirSync(dir).sort()).toEqual(["pkg"]);
    });

    test("the TypeScript preset is one line and names its own file", () => {
        expect(TS_VERIFY_CONTROL.probeContent.trim().split("\n")).toHaveLength(1);
        const run = runVerifyControl({
            command: check(".", TS_VERIFY_CONTROL.probeName),
            cwd: dir,
            probeDir: dir,
            control: TS_VERIFY_CONTROL,
        });
        expect(run.state).toBe("caught");
        expect(probeIn(dir, TS_VERIFY_CONTROL.probeName)).toBe(false);
    });
});

describe("trimOutput", () => {
    const passes = Array.from({ length: 200 }, (_, index) => `(pass) area > case ${index} [0.10ms]`);

    test("a failure between many passed tests stays visible", () => {
        const failure = ["error: expect(received).toBe(expected)", "(fail) area > the broken case [1.00ms]"];
        const shown = trimOutput({ lines: [...passes, ...failure, ...passes], head: 10, tail: 30 });
        expect(shown).toEqual(["… 400 line(s) of passed tests left out …", ...failure]);
    });

    test("a short output is whole, passed tests included", () => {
        expect(trimOutput({ lines: passes.slice(0, 3), head: 10, tail: 30 })).toEqual(passes.slice(0, 3));
    });
});

test("a receipt that is in the way is named, not the probe", () => {
    const receipt = path.join(dir, "receipt.json");
    fs.writeFileSync(receipt, "taken");
    process.env.FABLE_REPLACE_CONTROL_OWNER = "abc";
    process.env.FABLE_REPLACE_CONTROL_RECEIPT = receipt;
    claimControlRun();
    try {
        const result = runVerifyControl({ command: "true", cwd: dir, probeDir: dir, control: CONTROL });
        expect(result.reason).toContain(`receipt ${receipt}`);
        expect(fs.readFileSync(receipt, "utf8")).toBe("taken");
    } finally {
        claimControlRun();
    }
});
