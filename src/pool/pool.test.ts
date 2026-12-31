import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { env } from "@genesiscz/utils/env";
import {
    agentVariables,
    POOL_KINDS,
    type PoolState,
    poolDir,
    sessionVariables,
    shimPrograms,
} from "@genesiscz/utils/pool";
import { COMMAND_LINES } from "@genesiscz/utils/pool/__fixtures__/command-lines";
import { ownerRecord, type Ticket, writeTicket } from "@genesiscz/utils/pool/tickets";
import { persistentFixture } from "@genesiscz/utils/test/persistent-fixture";
import { isMac } from "@genesiscz/utils/test/skip";
import { type ShimSandbox, STAND_IN, shimSandbox } from "./lib/check";
import { folderOf, lineOfProcess, shownCommand } from "./lib/command-line";
import { buildFront, installPool, uninstallPool } from "./lib/install";
import { type JobSeen, remember } from "./lib/look";
import { BLOCK_START, renderBlock, withBlock } from "./lib/shim";
import { chooseMode, forgetChoice } from "./lib/state-change";

const [SESSION = ""] = sessionVariables();
const AGENT = { [SESSION]: "s1" };
/** Writes down that it was asked, and gives three workers. */
const FRONT = `require("fs").appendFileSync("asked", process.argv.slice(2).join(" ") + "\\n");
process.stdout.write("normal 3 --jobs");`;

const standIns = dirname(
    shimPrograms().map((program) =>
        persistentFixture(program, STAND_IN, (path) => writeFileSync(path, STAND_IN, { mode: 0o755 }))
    )[0]
);

function sandbox(front = FRONT, state: PoolState = "yield"): ShimSandbox & { asked(): string[] } {
    const dir = mkdtempSync(join(tmpdir(), "pool-shims-"));
    const made = shimSandbox({ dir, front, kinds: POOL_KINDS, state, real: standIns });
    const asked = join(made.home, "asked");
    return { ...made, asked: () => (existsSync(asked) ? readFileSync(asked, "utf8").trim().split("\n") : []) };
}

describe("a shim", () => {
    test("of an agent asks once and becomes the command, with its input, its exit code and the workers", async () => {
        const box = sandbox();
        const run = await box.run("swift", ["build", "--product", "a b"], AGENT);
        expect(run).toEqual({
            code: 7,
            stdout: "swift build --product a b --jobs 3 <from stdin> job=s1 workers=3",
            stderr: "",
        });
        const [asked] = box.asked();
        expect(asked).toMatch(/^swift-build \d+ s1 \S+pool-shims-\S+ swift build --product a b$/);
    });

    test("runs the command alone for a person, for light work, and while the pool is off", async () => {
        const box = sandbox();
        const alone = { code: 7, stdout: "swift build <from stdin> job= workers=", stderr: "" };
        expect(await box.run("swift", ["build"])).toEqual(alone);
        expect((await box.run("swift", ["package", "resolve"], AGENT)).stdout).toContain("job= workers=");
        expect((await box.run("swift", ["build", "x".repeat(20_000)], AGENT)).stdout).toContain("job= workers=");
        writeFileSync(join(box.home, "off"), "");
        expect(await box.run("swift", ["build"], AGENT)).toEqual(alone);
        expect(box.asked()).toEqual([]);
    });

    test("does not ask inside a job of the same session that still lives", async () => {
        const box = sandbox();
        const inside = (job: string) => box.run("swift", ["build"], { ...AGENT, GT_POOL_JOB: job });
        await inside(`${process.pid}.s1`);
        expect(box.asked()).toEqual([]);
        await inside("99999999.s1");
        await inside(`${process.pid}.another`);
        expect(box.asked()).toHaveLength(2);
    });

    test("lets a server and a watcher run outside the pool, with all that they start", async () => {
        const box = sandbox();
        expect((await box.run("bun", ["run", "dev"], AGENT)).stdout).toBe("bun run dev <from stdin> job=s1 workers=");
        expect((await box.run("node", ["x/jest", "--watch"], AGENT)).stdout).toContain("job=s1 workers=");
        expect(box.asked()).toEqual([]);
    });

    test("runs the command when the front crashes or says nothing", async () => {
        for (const front of ["process.exit(3);", 'throw new Error("broken");']) {
            const run = await sandbox(front).run("swift", ["build"], AGENT);
            expect(run).toMatchObject({ code: 7, stdout: "swift build <from stdin> job=s1 workers=" });
        }
    });

    test("names a fault of the front that the command itself never shows", async () => {
        const box = sandbox(
            'require("fs").mkdirSync("../logs"); require("fs").writeFileSync("../logs/day.log", \'{"level":40,"msg":"no lock"}\');'
        );
        expect(await box.run("swift", ["build"], AGENT)).toMatchObject({ code: 7, stderr: "" });
        expect(box.faults()).toEqual(['{"level":40,"msg":"no lock"}']);
    });

    test("sees the same kind in a command line as the table", async () => {
        const box = sandbox();
        const seen: string[] = [];

        for (const [line] of COMMAND_LINES) {
            const [program = "", ...args] = line.split(" ");
            await box.run(program, args, { ...AGENT, GT_POOL: "off" });
        }

        seen.push(...readFileSync(join(box.home, "skipped"), "utf8").trim().split("\n"));
        expect(box.asked()).toEqual([]);
        expect(seen).toEqual(COMMAND_LINES.flatMap(([, kind]) => kind ?? []));
    });
});

describe("the block in the shell files", () => {
    const block = renderBlock("/pool/bin");

    test("stands once at the end, moves there again, and leaves nothing behind", () => {
        const text = "export A=1\n";
        const once = withBlock(text, block);
        expect(once.startsWith(text)).toBe(true);
        expect(withBlock(once, block)).toBe(once);
        expect(withBlock(`${once}export B=2\n`, block).split(BLOCK_START)).toHaveLength(2);
        expect(withBlock(once, null).trim()).toBe(text.trim());
        expect(withBlock(text, null)).toBe(text);
    });

    test("puts the folder first on PATH once, and only for an agent", () => {
        const bin = mkdtempSync(join(tmpdir(), "pool-bin-"));
        const twice = `${renderBlock(bin)}\n${renderBlock(bin)}\necho "$PATH"`;
        const pathWith = (variables: Record<string, string>): string =>
            Bun.spawnSync(["/bin/sh", "-uc", twice], { env: { PATH: "/usr/bin:/bin", ...variables } })
                .stdout.toString()
                .trim();
        expect(pathWith({})).toBe("/usr/bin:/bin");

        for (const name of agentVariables()) {
            expect(pathWith({ [name]: "1" })).toBe(`${bin}:/usr/bin:/bin`);
        }
    });
});

test.skipIf(!isMac)(
    "an install checks the real front, writes the block, stays off, and can be taken back",
    async () => {
        const home = mkdtempSync(join(tmpdir(), "pool-home-"));
        writeFileSync(join(home, ".zshrc"), "alias a=b\n");
        const { programs, files } = await installPool(home, standIns);
        expect(programs).toEqual(shimPrograms());
        expect(files).toEqual([".zshenv", ".zshrc"]);
        expect(existsSync(poolDir("off"))).toBe(true);
        expect(existsSync(poolDir("check", ".bun"))).toBe(false);
        expect((await installPool(home, standIns)).files).toEqual([]);

        expect(uninstallPool(home).files).toEqual([".zshenv", ".zshrc"]);
        expect(readFileSync(join(home, ".zshrc"), "utf8").trim()).toBe("alias a=b");
        expect(readFileSync(poolDir("bin", "swift"), "utf8")).not.toContain("front.js");
    },
    30_000
);

test.skipIf(!isMac)(
    "two builds with one key take turns through the real front",
    async () => {
        const box = sandbox(await buildFront(), "yield");
        const build = ["run", "scripts/native/swift-package.ts", "build"];
        const runs = await Promise.all([box.run("bun", build.slice(1), AGENT), box.run("bun", build.slice(1), AGENT)]);
        expect(runs.map(({ code }) => code)).toEqual([7, 7]);
        // Yield hands out no number; the stand-in ends at once, so nobody waits longer than one look.
        expect(runs.map(({ stdout }) => stdout.split("workers=")[1])).toEqual(["", ""]);
    },
    30_000
);

describe("what the lists show", () => {
    test("is the first words, never a value of an option or a word with a secret in it", () => {
        expect(shownCommand("node", ["/x/.bin/jest", "--token", "abc", "src/a.test.ts"])).toBe("jest src/a.test.ts");
        expect(shownCommand("bun", ["scripts/test.ts", "KEY=abc", "it's a secret"])).toBe("test.ts");
        expect(shownCommand("swift", ["build", "--product", "App"])).toBe("swift build");
    });

    test("is the line of a process as a shim would see it", () => {
        expect(lineOfProcess("/opt/bin/node /x/.bin/jest --ci")).toBe("node /x/.bin/jest --ci");
        expect(lineOfProcess("/x/usr/bin/swift-build --product App")).toBe("swift build --product App");
    });

    test("two builds of one package share a key only with one scratch folder", () => {
        expect(folderOf("swift", ["build"], "/a")).toBe("/a/.build");
        expect(folderOf("swift", ["build", "--package-path", "b"], "/a")).toBe("/a/b/.build");
        expect(folderOf("swift", ["build", "--scratch-path=/tmp/x"], "/a")).toBe("/tmp/x");
        expect(folderOf("xcodebuild", ["build"], "/a")).toBe("/a");
    });
});

test("a look remembers heavy work without a turn, and forgets it after a month", () => {
    const job = (change: Partial<JobSeen>): JobSeen => ({
        pid: 1,
        ticket: null,
        cores: 5.04,
        ageMs: 60_000,
        kind: null,
        shown: "esbuild",
        ...change,
    });
    const empty = { last: null, missed: {}, skipped: {} };
    const first = remember(empty, {
        at: 1_000,
        jobs: [
            job({}),
            job({ shown: "own", ticket: "t" }),
            job({ shown: "small", cores: 1 }),
            job({ shown: "new", ageMs: 5 }),
        ],
        skipped: ["tests"],
    });
    expect(first.missed).toEqual({ esbuild: { kind: null, times: 1, cores: 5, lastAt: 1_000 } });
    const second = remember(first, { at: 2_000, jobs: [job({ cores: 3 })], skipped: ["tests"] });
    expect(second.missed.esbuild).toMatchObject({ times: 2, cores: 5, lastAt: 2_000 });
    expect(second.skipped.tests.times).toBe(2);
    expect(remember(second, { at: 40 * 24 * 60 * 60_000, jobs: [], skipped: [] })).toMatchObject({
        missed: {},
        skipped: {},
    });
});

test("an agent never ends a choice of the owner, and the owner ends every choice", () => {
    const hour = 60 * 60_000;
    mkdirSync(poolDir(), { recursive: true });
    const quiet = { mode: "low", until: 2 * hour, by: "agent" } as const;
    const away = { mode: "away", until: 3 * hour, by: "owner" } as const;

    try {
        expect(chooseMode(quiet, hour).ok).toBe(true);
        expect(chooseMode(away, hour).ok).toBe(true);
        expect(chooseMode(quiet, hour)).toEqual({ ok: false, stays: away });
        expect(chooseMode(quiet, 4 * hour).ok).toBe(true);
    } finally {
        forgetChoice();
    }
});
test.skipIf(!isMac)(
    "the real front holds a build back while another one has its key, and says who that is",
    async () => {
        const box = sandbox(await buildFront());
        const holder = Bun.spawn(["sleep", "30"], { env: env.getProcessEnv(), stdio: ["ignore", "ignore", "ignore"] });
        const ticket: Ticket = {
            v: 1,
            id: "holder",
            kind: "app-build",
            class: "utility",
            cores: 4,
            wanted: 4,
            sized: true,
            felt: false,
            key: '"app" of this Mac',
            askedAt: 0,
            waitedMs: 0,
            owner: ownerRecord(holder.pid),
            startedAt: Date.now(),
            seenAt: Date.now(),
            session: "s2",
            folder: "/work",
            shown: "the other build",
            mode: "here",
        };
        writeTicket(ticket, join(box.home, "tickets"));
        const waiting = box.run("bun", ["scripts/native/swift-package.ts", "build"], AGENT);
        // It speaks after two seconds: a shorter wait is no news.
        await Bun.sleep(2_600);
        holder.kill("SIGKILL");
        const run = await waiting;
        expect(run).toMatchObject({ code: 7, stdout: expect.stringContaining("job=s1 workers=") });
        expect(run.stderr).toContain(`this waits: the other build (process ${holder.pid}) has the turn "app"`);
        expect(run.stderr).toContain("pool: started after");
        expect(box.faults()).toEqual([]);
    },
    30_000
);

describe("what the lists show", () => {
    test("is the first words, never a value of an option or a word with a secret in it", () => {
        expect(shownCommand("node", ["/x/.bin/jest", "--token", "abc", "src/a.test.ts"])).toBe("jest src/a.test.ts");
        expect(shownCommand("bun", ["scripts/test.ts", "KEY=abc", "it's a secret"])).toBe("test.ts");
        expect(shownCommand("swift", ["build", "--product", "App"])).toBe("swift build");
    });

    test("is the line of a process as a shim would see it", () => {
        expect(lineOfProcess("/opt/bin/node /x/.bin/jest --ci")).toBe("node /x/.bin/jest --ci");
        expect(lineOfProcess("/x/usr/bin/swift-build --product App")).toBe("swift build --product App");
    });

    test("two builds of one package share a key only with one scratch folder", () => {
        expect(folderOf("swift", ["build"], "/a")).toBe("/a/.build");
        expect(folderOf("swift", ["build", "--package-path", "b"], "/a")).toBe("/a/b/.build");
        expect(folderOf("swift", ["build", "--scratch-path=/tmp/x"], "/a")).toBe("/tmp/x");
        expect(folderOf("xcodebuild", ["build"], "/a")).toBe("/a");
    });
});

test("a look remembers heavy work without a turn, and forgets it after a month", () => {
    const job = (change: Partial<JobSeen>): JobSeen => ({
        pid: 1,
        ticket: null,
        cores: 5.04,
        ageMs: 60_000,
        kind: null,
        shown: "esbuild",
        ...change,
    });
    const empty = { last: null, missed: {}, skipped: {} };
    const first = remember(empty, {
        at: 1_000,
        jobs: [
            job({}),
            job({ shown: "own", ticket: "t" }),
            job({ shown: "small", cores: 1 }),
            job({ shown: "new", ageMs: 5 }),
        ],
        skipped: ["tests"],
    });
    expect(first.missed).toEqual({ esbuild: { kind: null, times: 1, cores: 5, lastAt: 1_000 } });
    const second = remember(first, { at: 2_000, jobs: [job({ cores: 3 })], skipped: ["tests"] });
    expect(second.missed.esbuild).toMatchObject({ times: 2, cores: 5, lastAt: 2_000 });
    expect(second.skipped.tests.times).toBe(2);
    expect(remember(second, { at: 40 * 24 * 60 * 60_000, jobs: [], skipped: [] })).toMatchObject({
        missed: {},
        skipped: {},
    });
});

test("an agent never ends a choice of the owner, and the owner ends every choice", () => {
    const hour = 60 * 60_000;
    mkdirSync(poolDir(), { recursive: true });
    const quiet = { mode: "low", until: 2 * hour, by: "agent" } as const;
    const away = { mode: "away", until: 3 * hour, by: "owner" } as const;

    try {
        expect(chooseMode(quiet, hour).ok).toBe(true);
        expect(chooseMode(away, hour).ok).toBe(true);
        expect(chooseMode(quiet, hour)).toEqual({ ok: false, stays: away });
        expect(chooseMode(quiet, 4 * hour).ok).toBe(true);
    } finally {
        forgetChoice();
    }
});
