import { describe, expect, test } from "bun:test";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { getGenesisToolsConfigPath } from "@genesiscz/utils/GenesisTools/config";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Dims } from "@genesiscz/utils/metrics";
import {
    agentVariables,
    chosenFile,
    dropTrials,
    POOL_KINDS,
    type PoolState,
    poolDir,
    readPoolConfig,
    readTrials,
    sessionVariables,
    shimPrograms,
    trialDir,
    trialFile,
    withPoolLock,
} from "@genesiscz/utils/pool";
import { COMMAND_LINES } from "@genesiscz/utils/pool/__fixtures__/command-lines";
import { ownerRecord, type Ticket, writeTicket } from "@genesiscz/utils/pool/tickets";
import { emptyPolicy } from "@genesiscz/utils/power/policy";
import { pathWithoutShims, programOnPath } from "@genesiscz/utils/process/program-on-path";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { persistentFixture } from "@genesiscz/utils/test/persistent-fixture";
import { isMac } from "@genesiscz/utils/test/skip";
import { Command } from "commander";
import { registerTrialCommands } from "./commands/trial";
import { front } from "./front";
import { type ShimSandbox, STAND_IN, shimSandbox } from "./lib/check";
import { folderOf, lineOfProcess, shownCommand } from "./lib/command-line";
import { examine } from "./lib/doctor";
import { binDir, buildFront, frontPath, installPool, SHELL_FILES, uninstallPool, writeShims } from "./lib/install";
import { type JobSeen, keepLook, measuredState, readMemory, remember } from "./lib/look";
import { BLOCK_START, renderBlock, renderPassThrough, withBlock } from "./lib/shim";
import { readSkips, runExact } from "./lib/skip";
import { chooseMode, forgetChoice, setAwayAfter, setPoolState } from "./lib/state-change";
import { statusText, trialLines } from "./lib/status-text";
import { allRowsArgs, everyEvent, jobOfCheck, jobOfPool, timesRows } from "./lib/times";
import { agentRefusal, startTrial } from "./lib/trial-start";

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

    test("asks for a session on trial while the pool is off for all others", async () => {
        const box = sandbox();
        writeFileSync(join(box.home, "off"), "");
        mkdirSync(join(box.home, "trial"));
        writeFileSync(join(box.home, "trial", "s1"), "{}");
        const workers = async (variables: Record<string, string>): Promise<string> =>
            (await box.run("swift", ["build"], variables)).stdout.split("workers=")[1];
        expect(await workers(AGENT)).toBe("3");
        expect(await workers({ [SESSION]: "s2" })).toBe("");
        // An agent that names no session must not find the folder of the trials in the place of a file.
        expect(await workers({ CLAUDECODE: "1" })).toBe("");
        expect(box.asked()).toHaveLength(1);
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
        // No turn, so no `GT_POOL_JOB`: a check below this command writes its own time.
        for (const front of ["process.exit(3);", 'throw new Error("broken");', ""]) {
            const run = await sandbox(front).run("swift", ["build"], AGENT);
            expect(run).toMatchObject({ code: 7, stdout: "swift build <from stdin> job= workers=" });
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

    test("refuses a start line without its end line, and keeps what follows it", () => {
        expect(() => withBlock(`export A=1\n${BLOCK_START}\nexport B=2\n`, block)).toThrow("has no line");
        expect(() => withBlock(`${BLOCK_START}\nexport B=2\n${block}\n`, null)).toThrow("has no line");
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

test("a shim takes an empty entry of PATH as the current folder, also the last one", () => {
    const script = '#!/bin/sh\necho "here $*"\n';
    const here = persistentFixture("gt-here-tool", script, (path) => writeFileSync(path, script, { mode: 0o755 }));

    for (const path of ["/x/pool/bin::/usr/bin", "/x/pool/bin:"]) {
        const run = Bun.spawnSync(["/bin/sh", "-c", renderPassThrough("gt-here-tool", null), "shim", "a"], {
            cwd: dirname(here),
            env: { PATH: path },
        });
        expect([run.exitCode, run.stdout.toString()]).toEqual([0, "here a\n"]);
    }
});

test("a bash that has only .profile gets the block there", async () => {
    const home = mkdtempSync(join(tmpdir(), "pool-profile-"));
    writeFileSync(join(home, ".profile"), "alias a=b\n");
    writeFileSync(join(home, ".bash_login"), `${renderBlock("/pool/bin")}\n`);
    mkdirSync(poolDir(), { recursive: true });

    expect((await uninstallPool(home)).files).toEqual([".bash_login"]);
    expect(SHELL_FILES).toContain(".profile");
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
        mkdirSync(trialDir(), { recursive: true });
        writeFileSync(trialFile("session-of-a-trial"), "{}");

        expect((await uninstallPool(home)).files).toEqual([".zshenv", ".zshrc"]);
        expect(readdirSync(trialDir())).toEqual([]);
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
        // A folder of this one run would make a row of its own in the table of times.
        expect(shownCommand("ffmpeg", ["-i", "a.mov", "/tmp/shots-x1/out"])).toBe("ffmpeg");
        expect(shownCommand("bun", ["test", "/code/shop/src/a.test.ts"])).toBe("bun test a.test.ts");
        const stream = "rtmp://alice:not-a-real-secret@example.com/live/key";
        expect(shownCommand("ffmpeg", ["-i", "a.mov", stream])).toBe("ffmpeg");
        expect(shownCommand("ffmpeg", ["-i", "a.mov", "https://example.com/live/stream-key"])).toBe("ffmpeg");
        expect(shownCommand("ffmpeg", ["-i", "a.mov", "alice:not-a-real-secret@example.com/live"])).toBe("ffmpeg");
        expect(shownCommand("bun", ["add", "@scope/pkg@1.2.0"])).toBe("bun add @scope/pkg@1.2.0");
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

    test("a build and a test of the app of one checkout share a key, however they are started", () => {
        const app = "/repo/src/macos/GenesisTools";
        const starts = [
            ["/repo/src/macos/index.ts", "permissions", "build"],
            ["run", "/repo/tools", "macos", "permissions", "test"],
            ["scripts/native/swift-package.ts", "test", "--package-path", "src/macos/GenesisTools"],
        ];

        expect(starts.map((args) => folderOf("bun", args, "/repo"))).toEqual([app, app, app]);
        expect(folderOf("bun", ["scripts/native/kit-catalog.ts"], "/repo")).toBe("/repo/src/macos/GenesisKit");
        expect(folderOf("bun", ["test"], "/repo")).toBe("/repo");
    });
});

test("a look waits for the one that is writing, and adds to what it wrote", async () => {
    const at = Date.now();
    mkdirSync(poolDir(), { recursive: true });
    let second: Promise<string[]> | undefined;

    try {
        await withFileLock(poolDir("looks.json.lock"), async () => {
            second = keepLook(
                { at, jobs: [], skipped: ["tests"] },
                { at, mode: "low", felt: { loopMs: 1, lateMs: 0 } }
            );
            await Bun.sleep(50);
            const first = { last: null, missed: {}, skipped: { tests: { times: 4, lastAt: at } } };
            writeFileSync(poolDir("looks.json"), SafeJSON.stringify(first));
        });
        await second;
        expect(readMemory(at).skipped.tests.times).toBe(5);
    } finally {
        rmSync(poolDir("looks.json"), { force: true });
    }
});

test("the counts of a look hold the last 30 days only, also those of a file without days", () => {
    const day = 24 * 60 * 60_000;
    const now = 100 * day;
    const old = { last: null, missed: {}, skipped: { tests: { times: 100, lastAt: now - 20 * day } } };
    const again = remember(old, { at: now, jobs: [], skipped: ["tests", "constructor"] });
    expect(again.skipped.tests.times).toBe(101);
    expect(again.skipped.constructor).toMatchObject({ times: 1, lastAt: now });

    // 15 days later the hundred are 35 days old, and the one of today is not.
    const later = remember(again, { at: now + 15 * day, jobs: [], skipped: ["tests"] });
    expect(later.skipped.tests.times).toBe(2);

    mkdirSync(poolDir(), { recursive: true });
    writeFileSync(poolDir("looks.json"), SafeJSON.stringify(old));

    try {
        expect(readMemory(now).skipped.tests.times).toBe(100);
        expect(readMemory(now + 15 * day).skipped).toEqual({});
    } finally {
        rmSync(poolDir("looks.json"), { force: true });
    }
});

test("a waiting job is never named as the holder of its own turn", () => {
    const waiter = (pid: number, askedAt: number): Ticket => ({
        v: 1,
        id: `w-${pid}`,
        kind: "swift-build",
        class: "utility",
        cores: 4,
        wanted: 4,
        sized: true,
        felt: false,
        key: "swift",
        askedAt,
        waitedMs: 0,
        owner: { ...ownerRecord(process.pid), pid },
        startedAt: null,
        seenAt: askedAt,
        session: "s",
        folder: "/work",
        shown: "swift build",
        mode: null,
    });
    const text = statusText({
        config: { policy: { state: "on" }, power: emptyPolicy(), problem: null },
        isOff: false,
        room: { mode: { name: "here", cores: 16, felt: 6 }, because: "test", room: { cores: 16, felt: 6 } },
        line: { running: [], waiting: [waiter(4001, 1), waiter(4002, 2)], ended: [], gaveUp: [], broken: [] },
        memory: { last: null, missed: {}, skipped: {} },
        trials: [],
        now: 3,
    });
    expect(text).toContain("the turn swift, which is free now");
    expect(text).toContain("4001 has the turn swift");
    expect(text).not.toContain("4002 has the turn");
});

test("the hint for the rows that a table left out asks for all of them, with what the caller chose", () => {
    const args = allRowsArgs({ by: "kind", sort: "runs", since: "30d", project: "shop", rows: 150 });
    expect(args.join(" ")).toBe("times --by kind --sort runs --since 30d --project shop --limit 150");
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
    expect(first.missed).toMatchObject({ esbuild: { kind: null, times: 1, cores: 5, lastAt: 1_000 } });
    const second = remember(first, { at: 2_000, jobs: [job({ cores: 3 })], skipped: ["tests"] });
    expect(second.missed.esbuild).toMatchObject({ times: 2, cores: 5, lastAt: 2_000 });
    expect(second.skipped.tests.times).toBe(2);
    expect(remember(second, { at: 40 * 24 * 60 * 60_000, jobs: [], skipped: [] })).toMatchObject({
        missed: {},
        skipped: {},
    });
});

test("a look that cannot write its file keeps the skipped commands for the next one", async () => {
    const at = Date.now();
    mkdirSync(join(poolDir("looks.json"), "in-the-way"), { recursive: true });
    writeFileSync(poolDir("skipped"), "tests\n");
    const look = () => keepLook({ at, jobs: [], skipped: [] }, { at, mode: "low", felt: { loopMs: 1, lateMs: 0 } });

    try {
        await expect(look()).rejects.toThrow();
        rmSync(poolDir("looks.json"), { recursive: true });
        writeFileSync(poolDir("skipped"), "lint\n");
        expect(await look()).toEqual(["tests"]);
        expect(await look()).toEqual(["lint"]);
        expect(readMemory(at).skipped).toMatchObject({ tests: { times: 1 }, lint: { times: 1 } });
    } finally {
        rmSync(poolDir("looks.json"), { recursive: true, force: true });
        rmSync(poolDir("skipped.taken"), { force: true });
    }
});

test("a choice waits for the owner's choice that is being written, and then yields to it", async () => {
    const until = Date.now() + 60_000;
    mkdirSync(poolDir(), { recursive: true });
    let asked: ReturnType<typeof chooseMode> | undefined;

    try {
        await withPoolLock(async () => {
            asked = chooseMode({ mode: "low", until, by: "agent" });
            await Bun.sleep(50);
            writeFileSync(chosenFile(), SafeJSON.stringify({ mode: "away", until, by: "owner" }));
        });
        expect(await asked).toEqual({ ok: false, stays: { mode: "away", until, by: "owner" } });
    } finally {
        forgetChoice();
    }
});

test("the front drops an ended trial for a shim, and not for doctor, which names no session", async () => {
    const session = "0199f0c2-7a11-7d33-9f00-dddddddddddd";
    mkdirSync(trialDir(), { recursive: true });
    mkdirSync(poolDir(), { recursive: true });
    writeFileSync(poolDir("off"), "");
    writeFileSync(trialFile(session), SafeJSON.stringify({ v: 1, session, state: "on", until: 1, by: "owner" }));

    try {
        expect(await front([])).toBe("");
        expect(existsSync(trialFile(session))).toBe(true);
        expect(await front(["tests", "1", session])).toBe("");
        expect(existsSync(trialFile(session))).toBe(false);
    } finally {
        dropTrials("all");
        rmSync(poolDir("off"), { force: true });
    }
});

test.skipIf(!isMac)(
    "an install that runs while somebody switches the pool on does not bring the off file back",
    async () => {
        const config = getGenesisToolsConfigPath();
        const before = existsSync(config) ? readFileSync(config, "utf8") : null;
        mkdirSync(dirname(config), { recursive: true });
        writeFileSync(config, SafeJSON.stringify({ pool: { state: "off" } }));
        rmSync(poolDir("off"), { force: true });

        try {
            const written = writeShims(standIns);
            writeFileSync(config, SafeJSON.stringify({ pool: { state: "on" } }));
            await written;
            expect(existsSync(poolDir("off"))).toBe(false);
        } finally {
            if (before === null) {
                rmSync(config, { force: true });
            } else {
                writeFileSync(config, before);
            }
        }
    },
    30_000
);

test("a choice that ends while another one waits for the lock counts as ended", async () => {
    mkdirSync(poolDir(), { recursive: true });
    let asked: ReturnType<typeof chooseMode> | undefined;

    try {
        writeFileSync(chosenFile(), SafeJSON.stringify({ mode: "away", until: Date.now() + 150, by: "owner" }));
        await withPoolLock(async () => {
            asked = chooseMode({ mode: "low", until: Date.now() + 60_000, by: "agent" });
            await Bun.sleep(300);
        });
        expect((await asked)?.ok).toBe(true);
    } finally {
        forgetChoice();
    }
});

test("trial end waits for a start that writes, and ends all of it", async () => {
    mkdirSync(trialDir(), { recursive: true });
    const trialOf = (session: string) =>
        writeFileSync(trialFile(session), SafeJSON.stringify({ v: 1, session, state: "on", until: 4e12, by: "owner" }));
    const program = new Command().exitOverride();
    registerTrialCommands(program);
    let ended: Promise<unknown> = Promise.resolve();

    try {
        trialOf("session-of-a-start-a");
        await withPoolLock(async () => {
            ended = program.parseAsync(["trial", "end"], { from: "user" });
            await Bun.sleep(100);
            expect(readTrials()).toHaveLength(1);
            trialOf("session-of-a-start-b");
        });
        await ended;
        expect(readTrials()).toEqual([]);
    } finally {
        dropTrials("all");
    }
});

test("PATH without the shims also leaves out a shim folder that is written another way", () => {
    const root = mkdtempSync(join(tmpdir(), "pool-path-"));
    const bin = join(root, "pool", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gt-path-tool"), "#!/bin/sh\n", { mode: 0o755 });

    for (const folder of [bin, `${bin}/.`, `${root}/pool//bin`, `${bin}/../bin/`]) {
        expect(programOnPath("gt-path-tool", folder)).toBeNull();
    }

    expect(pathWithoutShims("/a::/b/./c")).toBe("/a::/b/./c");
});

test.skipIf(!isMac)(
    "doctor reports a missing front also when the shims are older than the code",
    async () => {
        const home = mkdtempSync(join(tmpdir(), "pool-doctor-"));
        const shims = shimPrograms().map((program) => join(binDir(), program));
        mkdirSync(binDir(), { recursive: true });
        const before = existsSync(frontPath()) ? readFileSync(frontPath()) : null;
        rmSync(frontPath(), { force: true });

        for (const shim of shims) {
            writeFileSync(shim, "#!/bin/sh\n# an older shim\n");
        }

        try {
            const findings = await examine(home);
            expect(findings).toContainEqual(expect.objectContaining({ level: "err", what: "front" }));
        } finally {
            for (const shim of shims) {
                rmSync(shim, { force: true });
            }

            if (before) {
                writeFileSync(frontPath(), before);
            }
        }
    },
    60_000
);

test.skipIf(!isMac)(
    "an install that cannot write one shell file puts the others back",
    async () => {
        const home = mkdtempSync(join(tmpdir(), "pool-readonly-"));
        writeFileSync(join(home, ".zprofile"), "alias a=b\n");
        writeFileSync(join(home, ".zshrc"), "alias c=d\n", { mode: 0o444 });

        await expect(installPool(home, standIns)).rejects.toThrow("No shell file was changed");
        expect(readFileSync(join(home, ".zprofile"), "utf8")).toBe("alias a=b\n");
        expect(existsSync(join(home, ".zshenv"))).toBe(false);
    },
    30_000
);

test("an agent never ends a choice of the owner, and the owner ends every choice", async () => {
    const hour = 60 * 60_000;
    mkdirSync(poolDir(), { recursive: true });
    const quiet = { mode: "low", until: 2 * hour, by: "agent" } as const;
    const away = { mode: "away", until: 3 * hour, by: "owner" } as const;

    try {
        expect((await chooseMode(quiet, hour)).ok).toBe(true);
        expect((await chooseMode(away, hour)).ok).toBe(true);
        expect(await chooseMode(quiet, hour)).toEqual({ ok: false, stays: away });
        expect((await chooseMode(quiet, 4 * hour)).ok).toBe(true);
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
            key: `"app" in ${realpathSync(dirname(dirname(box.home)))}`,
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
        const inLine = (): number =>
            readdirSync(join(box.home, "tickets")).filter((name) => name.endsWith(".json")).length;

        // A busy Mac starts the front late, so the time counts from its place in the line.
        for (let i = 0; i < 1_000 && inLine() < 2; i++) {
            await Bun.sleep(20);
        }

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

test.skipIf(!isMac)(
    "the real front lets somebody watch for the end, and the end has the exit code",
    async () => {
        const box = sandbox(await buildFront(), "yield");
        const shop = dirname(dirname(box.home));
        mkdirSync(join(shop, ".git"));
        const before = Date.now();
        expect((await box.run("swift", ["build"], AGENT)).code).toBe(7);
        const ended = Date.now();
        const tickets = join(box.home, "tickets");
        const ends = (): string[] => readdirSync(tickets).filter((name) => name.endsWith(".end"));

        for (let i = 0; i < 100 && ends().length === 0; i++) {
            await Bun.sleep(20);
        }

        const [at, status] = readFileSync(join(tickets, ends()[0]), "utf8").trim().split(" ").map(Number);
        expect(status).toBe(7 << 8);
        expect(at).toBeGreaterThanOrEqual(before);
        expect(at).toBeLessThanOrEqual(ended + 50);
        const [ticket] = readdirSync(tickets).filter((name) => name.endsWith(".json"));
        expect(SafeJSON.parse(readFileSync(join(tickets, ticket), "utf8"))).toMatchObject({
            project: basename(shop),
            part: ".",
            state: "yield",
        });
    },
    30_000
);

test.skipIf(!isMac)(
    "the real front removes a trial whose time is over and runs the command without a turn",
    async () => {
        const box = sandbox(await buildFront(), "off");
        writeFileSync(join(box.home, "off"), "");
        mkdirSync(join(box.home, "trial"));
        const file = join(box.home, "trial", "session-over");
        writeFileSync(file, SafeJSON.stringify({ v: 1, session: "session-over", state: "on", until: 1, by: "agent" }));
        const run = await box.run("swift", ["build"], { [SESSION]: "session-over" });
        expect(run).toMatchObject({ code: 7, stderr: "" });
        expect(existsSync(file)).toBe(false);
        expect(existsSync(join(box.home, "tickets"))).toBe(false);
    },
    30_000
);

describe("a run whose numbers must be exact", () => {
    test("is the command itself with its exit code, asks for no turn below it, and leaves the order behind", async () => {
        const why = "measure the clips tests before and after";
        const inside = '[ "${GT_POOL_JOB%%.*}" = "$PPID" ] && [ -z "$GT_POOL_CORES" ] && exit 3';
        expect(await runExact(["/bin/sh", "-c", inside], why)).toBe(3);
        expect(await runExact(["/bin/sh", "-c", "kill -TERM $$"], why)).toBe(143);
        expect(readSkips()).toMatchObject([
            { why, code: 3 },
            { why, code: 143 },
        ]);
    });

    test("the time after which nobody counts as at the Mac is saved beside the state", async () => {
        await setAwayAfter(5);
        expect(readPoolConfig().policy).toMatchObject({ awayAfterMinutes: 5 });
        await setAwayAfter(1);
    });
});

describe("a trial that an agent starts", () => {
    const wish = {
        sessions: ["a", "b"],
        state: "on",
        lastsMs: 3_600_000,
        quote: "turn it on for two sessions",
        saidIn: "c",
    } as const;

    test("needs words of the owner, two sessions at most and two days at most", () => {
        expect(agentRefusal(wish)).toBeNull();
        expect(agentRefusal({ ...wish, quote: undefined })).toContain("own words");
        expect(agentRefusal({ ...wish, saidIn: undefined })).toContain("own words");
        expect(agentRefusal({ ...wish, quote: "yes please" })).toContain("under 5 words");
        expect(agentRefusal({ ...wish, sessions: ["a", "b", "c"] })).toContain("2 sessions");
        expect(agentRefusal({ ...wish, lastsMs: 49 * 3_600_000 })).toContain("48 hours");
    });

    test("looks the words up in what the owner wrote, and counts the trials that run", async () => {
        const claude = mkdtempSync(join(tmpdir(), "pool-claude-"));
        const ids = ["1", "2", "3"].map((digit) => `${digit.repeat(8)}-1111-4111-8111-111111111111`);
        // The trials of this test end in an hour of the real clock, so the words are of today too.
        const now = Date.now();
        const ago = (hours: number): string => new Date(now - hours * 3_600_000).toISOString();
        const folder = join(claude, "projects", "-code-shop");
        mkdirSync(folder, { recursive: true });
        const row = (uuid: number, type: string, content: unknown, timestamp: string): string =>
            SafeJSON.stringify({
                type,
                uuid: `u${uuid}`,
                sessionId: ids[2],
                timestamp,
                cwd: "/code/shop",
                message: { role: type, content },
            });
        const rows = [
            row(1, "user", "please turn it on for all sessions", ago(60)),
            row(2, "user", "maybe turn it on and test it on two sessions", ago(2)),
            row(3, "assistant", [{ type: "text", text: "turn it on for every session now" }], ago(1)),
            row(4, "user", "try the pool on those other two sessions", "not a time"),
        ];

        for (const id of ids) {
            writeFileSync(join(folder, `${id}.jsonl`), id === ids[2] ? rows.join("\n") : rows[2]);
        }

        await env.testing.withOverrides({ CLAUDE_CONFIG_DIR: claude }, async () => {
            const start = (quote: string, sessions: string[]) =>
                startTrial({ sessions, state: "on", lastsMs: 3_600_000, quote, saidIn: ids[2] }, "agent", now);

            try {
                await expect(start("yes please", [ids[0]])).rejects.toThrow("under 5 words");
                await expect(start("turn it on for every session now", [ids[0]])).rejects.toThrow("in no message");
                await expect(start("please turn it on for all sessions", [ids[0]])).rejects.toThrow("48 hours");
                await expect(start("try the pool on those other two sessions", [ids[0]])).rejects.toThrow("48 hours");
                expect(readTrials(now)).toEqual([]);

                const words = "turn it on and test it on two sessions";
                const started = await start(words, [ids[0], ids[1]]);
                expect(started).toMatchObject([{ session: ids[0], words: { quote: words, sessionId: ids[2] } }, {}]);
                expect(readTrials(now)).toHaveLength(2);
                await expect(start(words, [ids[2]])).rejects.toThrow("2 sessions on trial at once");
                dropTrials("all");

                // Two trials that end while the start prepares are over when it counts.
                for (const session of [ids[1], ids[2]]) {
                    const trial = { v: 1, session, state: "on", until: Date.now() + 100, by: "agent" };
                    writeFileSync(trialFile(session), SafeJSON.stringify(trial));
                }

                const late = {
                    sessions: [ids[0]],
                    state: "on",
                    lastsMs: 60_000,
                    quote: words,
                    saidIn: ids[2],
                } as const;
                const [begun] = await startTrial(late, "agent", undefined, () => Bun.sleep(300));
                expect(begun.until).toBeGreaterThan(Date.now() + 59_000);
                dropTrials("all");

                const wished = {
                    sessions: [ids[0]],
                    state: "on",
                    lastsMs: 3_600_000,
                    quote: words,
                    saidIn: ids[2],
                } as const;
                const broken = () => Promise.reject(new Error("the shims failed their check"));
                await expect(startTrial(wished, "agent", now, broken)).rejects.toThrow("failed their check");
                expect(readTrials(now)).toEqual([]);

                // Two other starts write while this one stands at the lock: it counts them, and does not add a third.
                const { promise: isReady, resolve: ready } = Promise.withResolvers<void>();
                let third: Promise<unknown> = Promise.resolve();
                await withPoolLock(async () => {
                    third = startTrial(wished, "agent", now, async () => ready()).catch((error: unknown) => error);
                    await isReady;
                    await Bun.sleep(50);
                    mkdirSync(trialDir(), { recursive: true });

                    for (const session of [ids[1], ids[2]]) {
                        const trial = { v: 1, session, state: "on", until: now + 3_600_000, by: "agent" };
                        writeFileSync(trialFile(session), SafeJSON.stringify(trial));
                    }
                });
                expect(String(await third)).toContain("2 sessions on trial at once");
                expect(readTrials(now)).toHaveLength(2);
                expect(trialLines(started)[0]).toContain(`on your words: "${words}"`);

                await setPoolState("off");
                expect(readTrials(now)).toEqual([]);
            } finally {
                dropTrials("all");
            }
        });
    });
});

test("the hours of a trial stand apart in the metrics", () => {
    expect([measuredState("off", 0), measuredState("off", 2), measuredState("on", 2)]).toEqual(["off", "trial", "on"]);
});

describe("the table of times", () => {
    test("asks again until every event of the span is there, also when one ms holds several", async () => {
        const all = [9, 8, 8, 8, 7, 5, 5, 3].map((at, id) => ({ id, at, value: 1, dims: {} }));
        const asked: (number | undefined)[] = [];
        const page = async (until: number | undefined) => {
            asked.push(until);
            return all.filter(({ at }) => until === undefined || at < until).slice(0, 4);
        };
        expect((await everyEvent(page, 4)).map(({ id }) => id).sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
        expect(asked).toEqual([undefined, 9, 8, 4]);
    });

    test("goes on to the older events when one millisecond fills a whole page", async () => {
        const all = [9, 9, 9, 7, 5].map((at, id) => ({ id, at, value: 1, dims: {} }));
        const page = async (until: number | undefined) =>
            all.filter(({ at }) => until === undefined || at < until).slice(0, 2);
        // The third event of that millisecond is out of reach of the service; the older ones are not.
        expect((await everyEvent(page, 2)).map(({ id }) => id).sort()).toEqual([0, 1, 3, 4]);
    });

    const event = (value: number, dims: Dims, context?: unknown) => ({ id: 1, at: 1, value, dims, context });
    const check = (value: number, dims: Dims, command: string, where = "GenesisTools") =>
        jobOfCheck(event(value, { check: "test", outcome: "pass", ...dims }, { where, command }));

    test("reads a check once: not when it was held, and not when the pool measured the command", () => {
        expect(check(5, { outcome: "held" }, "bun scripts/test.ts a")).toBeNull();
        expect(check(5, { turn: true }, "bun scripts/test.ts a")).toBeNull();
        expect(check(5, {}, "bun scripts/test.ts src/work --parallel=4")).toMatchObject({
            kind: "tests",
            command: "test.ts src/work",
            failed: false,
        });
        expect(check(5, { outcome: "timeout", check: "json" }, "", "Shop pre-commit")).toMatchObject({
            kind: "json",
            project: "Shop",
            failed: true,
        });
    });

    test("ranks the groups by the time they took together, and keeps two repositories apart", () => {
        const run = (value: number, project: string, command: string, outcome = "ok") =>
            jobOfPool(event(value, { kind: "tests", project, part: null, command, outcome }));
        const jobs = [
            run(1_000, "shop", "jest"),
            run(3_000, "shop", "jest", "failed"),
            run(9_000, "shop", "vitest"),
            run(5_000, "blog", "jest", "unknown"),
        ];
        const rows = timesRows(jobs, { by: "command", sort: "together" });
        expect(rows.map(({ name, project, togetherMs }) => [name, project, togetherMs])).toEqual([
            ["vitest", "shop", 9_000],
            ["jest", "blog", 5_000],
            ["jest", "shop", 4_000],
        ]);
        expect(rows[2]).toMatchObject({ runs: 2, failed: 1, halfMs: 2_000, tenthMs: 2_800, longestMs: 3_000 });
        expect(rows[1].failed).toBe(0);
        expect(timesRows(jobs, { by: "command", sort: "runs" })[0]).toMatchObject({ project: "shop", runs: 2 });
        expect(timesRows(jobs, { by: "project", sort: "together" }).map((row) => [row.name, row.project])).toEqual([
            ["shop", null],
            ["blog", null],
        ]);
        expect(timesRows(jobs, { by: "part", sort: "together" })[0].name).toBe("not noted");
    });
});
