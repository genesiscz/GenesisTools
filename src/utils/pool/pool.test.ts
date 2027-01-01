import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { getGenesisToolsConfigPath } from "@genesiscz/utils/GenesisTools/config";
import { SafeJSON } from "@genesiscz/utils/json";
import type { PowerSnapshot } from "@genesiscz/utils/macos/power";
import { decide } from "@genesiscz/utils/power/decide";
import { emptyPolicy } from "@genesiscz/utils/power/policy";
import { readSharedSnapshot } from "@genesiscz/utils/power/reading";
import { isMac } from "@genesiscz/utils/test/skip";
import { COMMAND_LINES } from "./__fixtures__/command-lines";
import { agentVariables, sessionVariables } from "./agent";
import { type AskDeps, type TurnRequest, waitForTurn } from "./ask";
import { type BusyProcess, busyJobs } from "./busy";
import { callersWorkers, kindOf, POOL_KINDS, shimPrograms } from "./kinds";
import { kindsOf, modesOf, readPoolPolicy, SHIPPED_MODES } from "./policy";
import { roomNow } from "./room";
import { offFile, readPoolConfig, ticketsDir } from "./state";
import { countedNow, dropTicket, ownerRecord, readLine, type Ticket, writeTicket } from "./tickets";
import { type Ask, turnOf } from "./turns";
import { withTurn } from "./with-turn";

const HERE = { cores: 16, felt: 6 };
const AWAY = { cores: 16, felt: 16 };
let made = 0;

function ask(change: Partial<Ask> = {}): Ask {
    made++;
    return { id: `job-${made}`, cores: 10, sized: true, felt: true, key: null, askedAt: made, ...change };
}

describe("the rule for cores", () => {
    test("a suite alone gets what its class may use now, and its own number when nobody is there", () => {
        expect(turnOf(ask(), [], [], HERE)).toEqual({ cores: 6 });
        expect(turnOf(ask(), [], [], AWAY)).toEqual({ cores: 10 });
    });

    test("a job beside a full Mac gets two workers and never waits", () => {
        expect(turnOf(ask(), [ask()], [ask({ cores: 6 })], HERE)).toEqual({ cores: 2 });
        expect(turnOf(ask({ felt: false, cores: 4 }), [], [ask({ cores: 16 })], HERE)).toEqual({ cores: 2 });
    });

    test("work that nobody feels takes nothing from the limit of the work that one feels", () => {
        const build = ask({ felt: false, cores: 4 });
        expect(turnOf(build, [], [ask({ cores: 6 })], HERE)).toEqual({ cores: 4 });
        expect(turnOf(ask(), [], [build], HERE)).toEqual({ cores: 6 });
    });

    test("a job of one process stays at one, and a job that takes no number is only counted", () => {
        expect(turnOf(ask({ cores: 1 }), [], [ask({ cores: 16 })], HERE)).toEqual({ cores: 1 });
        expect(turnOf(ask({ cores: 14, sized: false }), [], [ask({ cores: 16 })], HERE)).toEqual({ cores: 14 });
    });
});

describe("the keys", () => {
    test("one key goes to one job, in the order of asking, and another key is free", () => {
        const holder = ask({ key: "app" });
        const [first, second] = [ask({ key: "app" }), ask({ key: "app" })];
        expect(turnOf(first, [second], [holder], AWAY)).toEqual({ key: "app", by: holder.id });
        expect(turnOf(second, [first], [], AWAY)).toEqual({ key: "app", by: first.id });
        expect(turnOf(first, [second], [], AWAY)).toEqual({ cores: 10 });
        expect(turnOf(ask({ key: "swift" }), [first], [ask({ key: "app", cores: 4 })], AWAY)).toEqual({ cores: 10 });
    });

    test("two jobs of the same millisecond agree who is first", () => {
        const [a, b] = [ask({ key: "app", id: "a", askedAt: 5 }), ask({ key: "app", id: "b", askedAt: 5 })];
        expect(turnOf(a, [b], [], AWAY)).toEqual({ cores: 10 });
        expect(turnOf(b, [a], [], AWAY)).toEqual({ key: "app", by: "a" });
    });

    test("a forgotten job stops to count after 45 minutes and loses its key after 60", () => {
        const old = (minutes: number): Ticket =>
            countedNow(ticket({ startedAt: 0, cores: 8, key: "app" }), minutes * 60_000);
        expect(old(44)).toMatchObject({ cores: 8, key: "app" });
        expect(old(46)).toMatchObject({ cores: 0, key: "app" });
        expect(old(61)).toMatchObject({ cores: 0, key: null });
    });
});

describe("the kinds", () => {
    test.each([...COMMAND_LINES])("%s", (line, kind) => {
        expect(kindOf(line)).toBe(kind);
    });

    test("only programs that a row starts with need a shim", () => {
        expect(shimPrograms()).toEqual(["bun", "ffmpeg", "node", "php", "swift", "xcodebuild"]);
    });

    test("a number of the caller is found in every spelling, and a flag without one stops ours", () => {
        const jobs = POOL_KINDS["swift-build"].workers;
        const jest = POOL_KINDS["js-tests"].workers;
        const suite = POOL_KINDS["test-suite"].workers;
        expect(callersWorkers(jobs, ["build", "--jobs", "6"], 14)).toBe(6);
        expect(callersWorkers(jobs, ["build", "--jobs=6"], 14)).toBe(6);
        expect(callersWorkers(jobs, ["build", "-j8"], 14)).toBe(8);
        expect(callersWorkers(jobs, ["build"], 14)).toBeNull();
        expect(callersWorkers(jest, ["--maxWorkers=50%"], 14)).toBe(7);
        expect(callersWorkers(jest, ["--runInBand"], 14)).toBe(1);
        expect(callersWorkers(jest, ["-w"], 14)).toBe("its own");
        expect(callersWorkers(jest, ["a.test.ts", "--", "x"], 14)).toBe("its own");
        expect(callersWorkers(suite, ["scripts/test.ts", "--parallel"], 14)).toBeNull();
        expect(callersWorkers(suite, ["scripts/test.ts", "--parallel=3"], 14)).toBe(3);
    });
});

describe("the config", () => {
    test("without a key the pool is off", () => {
        expect(readPoolPolicy(undefined)).toEqual({ policy: { state: "off" }, problem: null });
    });

    test("a key that does not parse means off, with the reason", () => {
        const { policy, problem } = readPoolPolicy({ state: "on", kinds: { "swift-build": { cores: "many" } } });
        expect(policy.state).toBe("off");
        expect(problem).toContain("kinds");
    });

    test("an entry with a shipped name changes only what it says, and a new row stands behind the shipped ones", () => {
        const { policy } = readPoolPolicy({
            state: "on",
            kinds: { "swift-build": { cores: 6 }, gradle: { cores: 8, class: "utility", starts: ["node *gradle"] } },
        });
        const kinds = kindsOf(policy);
        expect(kinds["swift-build"]).toEqual({ ...POOL_KINDS["swift-build"], cores: 6 });
        expect(kindOf("node x/gradle assemble", kinds)).toBe("gradle");
    });

    test("a mode of the owner is asked first", () => {
        const { policy } = readPoolPolicy({
            modes: {
                here: { felt: 4 },
                call: { when: { holdWhen: [{ keepAwakeBy: ["zoom.us"] }] }, cores: 8, felt: 2 },
            },
        });
        const modes = modesOf(policy);
        expect(modes.map(({ name }) => name)).toEqual(["call", ...SHIPPED_MODES.map(({ name }) => name)]);
        expect(modes[2]).toMatchObject({ name: "here", cores: 16, felt: 4 });
    });
});

describe("the mode", () => {
    const now = Date.now();
    const ac: PowerSnapshot["signals"]["battery"] = {
        ok: true,
        value: {
            source: "ac",
            battery: null,
            adapter: null,
            flow: { wallWatts: null, systemWatts: null, batteryWatts: null },
            reader: "ioreg",
        },
    };
    const presence = (idleSeconds: number): PowerSnapshot["signals"]["presence"] => ({
        ok: true,
        value: { idleSeconds, locked: false },
    });
    const calm: PowerSnapshot["signals"] = {
        battery: ac,
        powerMode: { ok: true, value: { mode: "automatic" } },
        thermal: { ok: true, value: { level: "nominal", cpuSpeedLimit: 100, nominal: true } },
    };
    const modeOf = (
        signals: PowerSnapshot["signals"],
        chosen: Parameters<typeof roomNow>[0]["chosen"] = null
    ): string =>
        roomNow({ policy: { state: "on" }, power: emptyPolicy(), mac: { at: now, signals }, chosen }).mode.name;

    test("a person at the Mac is here, a Mac that nobody used for 11 minutes is away", () => {
        expect(modeOf({ ...calm, presence: presence(12) })).toBe("here");
        expect(modeOf({ ...calm, presence: presence(11 * 60) })).toBe("away");
    });

    test("a Mac that does not say who is there counts as used, and a battery is low", () => {
        expect(modeOf({ ...calm, presence: { ok: false, reason: "no answer" } })).toBe("here");
        const battery = { ...ac, value: { ...ac.value, source: "battery" as const } };
        expect(modeOf({ ...calm, battery, presence: presence(11 * 60) })).toBe("low");
    });

    test("a mode and a gate with one preset of the owner hold at the same moment", () => {
        const power = {
            ...emptyPolicy(),
            presets: { careful: { holdWhen: [{ batteryBelow: 60 }, { inUse: 5 }] } },
            tooling: { gates: { "daemon.*": { preset: "careful" } } },
        };
        const policy = {
            state: "on" as const,
            modes: { careful: { when: { preset: "careful" }, cores: 4, felt: 2 } },
        };
        const at = (percent: number): PowerSnapshot["signals"]["battery"] => ({
            ok: true,
            value: {
                ...ac.value,
                battery: { percent, state: "charging", minutesToEmpty: null, minutesToFull: null, cycleCount: null },
            },
        });

        for (const [percent, idle, held] of [
            [40, 3_600, true],
            [80, 60, true],
            [80, 3_600, false],
        ] as const) {
            const snapshot = { at: now, signals: { ...calm, battery: at(percent), presence: presence(idle) } };
            const verdict = decide({
                gate: "daemon.backup",
                inputs: { policy: power, pauses: { pauses: {} }, problems: [], revision: "test" },
                snapshot,
                overrides: { force: false, ci: false, outer: null },
                now,
            });
            const { mode } = roomNow({ policy, power, mac: snapshot, chosen: null });
            expect({ percent, idle, gate: !verdict.run, pool: mode.name === "careful" }).toEqual({
                percent,
                idle,
                gate: held,
                pool: held,
            });
        }
    });

    test("a waiter takes the reading that another process made a moment ago", async () => {
        const path = join(mkdtempSync(join(tmpdir(), "power-reading-")), "mac.json");
        const shared = { at: Date.now(), signals: { presence: presence(777) } };
        writeFileSync(path, SafeJSON.stringify(shared));
        expect(await readSharedSnapshot(["presence"], { path, maxAgeMs: 60_000 })).toEqual(shared);
    });

    test("a choice by hand wins until its time is over", () => {
        const signals = { ...calm, presence: presence(11 * 60) };
        expect(modeOf(signals, { mode: "low", until: now + 1_000, by: "owner" })).toBe("low");
        expect(modeOf(signals, { mode: "low", until: now - 1_000, by: "owner" })).toBe("away");
        expect(modeOf(signals, { mode: "gone", until: null, by: "owner" })).toBe("away");
    });
});

function ticket(change: Partial<Ticket> = {}): Ticket {
    made++;
    return {
        v: 1,
        id: `ticket-${made}`,
        kind: "swift-build",
        class: "utility",
        cores: 4,
        wanted: 4,
        sized: true,
        felt: false,
        key: null,
        askedAt: Date.now(),
        waitedMs: 0,
        owner: ownerRecord(process.pid),
        startedAt: Date.now(),
        seenAt: Date.now(),
        session: "s",
        folder: "/work",
        shown: "swift build",
        mode: "here",
        ...change,
    };
}

describe("tickets and waiting", () => {
    const children: Bun.Subprocess[] = [];
    const freshDir = (): string => join(mkdtempSync(join(tmpdir(), "pool-")), "tickets");

    function sleeper(): Bun.Subprocess {
        const child = Bun.spawn(["sleep", "30"], { env: env.getProcessEnv(), stdio: ["ignore", "ignore", "ignore"] });
        children.push(child);
        return child;
    }

    const request = (ownerPid: number, change: Partial<TurnRequest> = {}): TurnRequest => ({
        kind: "app-build",
        row: POOL_KINDS["app-build"],
        callers: null,
        ownerPid,
        folder: "/work",
        session: "s",
        shown: `build ${ownerPid}`,
        ...change,
    });
    const deps = (dir: string, state: AskDeps["state"], lines: string[] = []): AskDeps => ({
        state,
        dir,
        say: (line) => lines.push(line),
        readRoom: async () => ({ mode: SHIPPED_MODES[1], because: "a test", room: HERE }),
    });

    afterEach(async () => {
        dropTicket("off", dirname(offFile()));
        await Promise.all(
            children.splice(0).map((child) => {
                child.kill("SIGKILL");
                return child.exited;
            })
        );
    });

    test("the second job with one key starts when the process of the first ends, and is told whom it waits for", async () => {
        const dir = freshDir();
        const [first, second] = [sleeper(), sleeper()];
        const lines: string[] = [];
        expect(await waitForTurn(request(first.pid), deps(dir, "yield"))).toMatchObject({
            class: "utility",
            cores: null,
        });
        const waiting = waitForTurn(request(second.pid), deps(dir, "yield", lines));
        await Bun.sleep(2_400);
        expect(readLine(Date.now(), dir)).toMatchObject({ running: [{ owner: { pid: first.pid } }], waiting: [{}] });
        first.kill("SIGKILL");
        expect((await waiting)?.waitedMs).toBeGreaterThan(2_000);
        expect(lines[0]).toStartWith(`pool: this waits: build ${first.pid} (process ${first.pid}) has the turn "app"`);
        expect(lines[0]).toContain("do not start it again");
        expect(lines[1]).toStartWith("pool: started after");
        expect(readLine(Date.now(), dir).running).toHaveLength(1);
    }, 15_000);

    test("only the state on hands out a number, and a job with two workers is told why", async () => {
        const dir = freshDir();
        const suite = { kind: "test-suite", row: POOL_KINDS["test-suite"] };
        const lines: string[] = [];
        expect(await waitForTurn(request(sleeper().pid, suite), deps(dir, "on"))).toMatchObject({ cores: 6 });
        expect(await waitForTurn(request(sleeper().pid, suite), deps(dir, "on", lines))).toMatchObject({ cores: 2 });
        expect(lines).toEqual([expect.stringContaining("runs with 2 workers, because others run now: build")]);
        expect(await waitForTurn(request(sleeper().pid, suite), deps(dir, "yield"))).toMatchObject({ cores: null });
        const callers = await waitForTurn(request(sleeper().pid, { ...suite, callers: 14 }), deps(dir, "on"));
        expect(callers).toMatchObject({ cores: null });
        expect(readLine(Date.now(), dir).running.map(({ cores }) => cores)).toEqual([6, 2, 2, 14]);
    });

    test("a waiter goes on without a turn when the pool is switched off", async () => {
        const dir = freshDir();
        await waitForTurn(request(sleeper().pid), deps(dir, "yield"));
        const waiting = waitForTurn(request(sleeper().pid), deps(dir, "yield"));
        await Bun.sleep(100);
        mkdirSync(dirname(offFile()), { recursive: true });
        writeFileSync(offFile(), "");

        try {
            expect(await waiting).toBeNull();
        } finally {
            await Bun.file(offFile()).delete();
        }

        expect(readLine(Date.now(), dir).waiting).toEqual([]);
    });

    test("what a job starts needs no turn of its own", async () => {
        const dir = freshDir();
        writeTicket(ticket({ key: '"app" of this Mac' }), dir);
        const grant = await waitForTurn(request(sleeper().pid), deps(dir, "on"));
        expect(grant).toMatchObject({ class: "utility", cores: null, waitedMs: 0 });
        expect(readdirSync(dir)).toHaveLength(1);
    });

    test("a ticket whose pid belongs to another process now, and a file that is none, hold nobody back", async () => {
        const dir = freshDir();
        const holder = sleeper();
        const key = '"app" of this Mac';
        const reused = { ...ownerRecord(holder.pid), startedAt: 1_000 };
        writeTicket(ticket({ key, owner: reused }), dir);
        writeFileSync(join(dir, "broken.json"), "{");
        expect(readLine(Date.now(), dir)).toMatchObject({ running: [], ended: [{}], broken: ["broken"] });
        expect(readdirSync(dir)).toHaveLength(2);
        await waitForTurn(request(sleeper().pid), deps(dir, "yield"));
        expect(readdirSync(dir)).toHaveLength(1);
    });

    test("a fault of the pool lets the command run", async () => {
        const broken = { ...deps(freshDir(), "on"), readRoom: () => Promise.reject(new Error("no reading")) };
        expect(await waitForTurn(request(sleeper().pid), broken)).toBeNull();
    });
});

describe("work inside our own process", () => {
    const [session = ""] = sessionVariables();
    const turn = { kind: "app-build", shown: "the app build" } as const;
    const running = (): Ticket[] => readLine(Date.now(), ticketsDir()).running;

    function asAgent(state: string): void {
        for (const name of [...agentVariables(), "GT_POOL", "GT_POOL_JOB", "GT_POOL_CORES"]) {
            env.testing.unset(name);
        }

        env.testing.set(session, "session-a");
        const path = getGenesisToolsConfigPath();
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, SafeJSON.stringify({ pool: { state } }));
    }

    test.skipIf(!isMac)("has a ticket while it runs, asks once, and drops the ticket also after an error", async () => {
        const before = env.testing.snapshot();

        try {
            asAgent("yield");
            expect(readPoolConfig().policy.state).toBe("yield");
            await withTurn(turn, async () => {
                expect(running()).toMatchObject([{ kind: "app-build", owner: { pid: process.pid } }]);
                await withTurn(turn, async () => expect(running()).toHaveLength(1));
            });
            expect(running()).toEqual([]);
            const failing = withTurn(turn, () => Promise.reject(new Error("the build failed")));
            await expect(failing).rejects.toThrow("the build failed");
            expect(running()).toEqual([]);

            env.testing.unset(session);
            await withTurn(turn, async () => expect(running()).toEqual([]));
            asAgent("off");
            await withTurn(turn, async () => expect(running()).toEqual([]));
            asAgent("yield");
            env.testing.set("GT_POOL_JOB", `${process.pid}.session-a`);
            await withTurn(turn, async () => expect(running()).toEqual([]));
        } finally {
            env.testing.restore(before);
        }

        expect(existsSync(ticketsDir())).toBe(true);
    });
});

describe("the busy cores of a job", () => {
    const process = (pid: number, ppid: number, name: string, usedMs = 0): BusyProcess => ({
        pid,
        ppid,
        name,
        startMs: 1_000,
        usedMs,
    });

    test("belong to the ticket above, else to the first program below the shell of an agent, never to a person", () => {
        const processes = [
            process(10, 1, "claude", 900),
            process(11, 10, "zsh"),
            process(12, 11, "node"),
            process(13, 12, "node", 3_000),
            process(14, 12, "node", 1_000),
            process(20, 11, "swift"),
            process(21, 20, "swift-frontend", 2_000),
            process(30, 1, "Brave", 5_000),
            process(40, 11, "bun"),
            process(41, 40, "vite", 4_000),
        ];
        const jobs = busyJobs({
            processes,
            tickets: new Map([[20, "build"]]),
            isAgents: (pid) => ![10, 30].includes(pid),
            isAlone: (pid) => pid === 41,
            now: 61_000,
            sampleMs: 1_000,
        });
        expect(jobs).toEqual([
            { pid: 12, ticket: null, cores: 4, ageMs: 60_000 },
            { pid: 20, ticket: "build", cores: 2, ageMs: 60_000 },
        ]);
    });
});
