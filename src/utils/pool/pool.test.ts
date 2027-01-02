import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { getGenesisToolsConfigPath } from "@genesiscz/utils/GenesisTools/config";
import { SafeJSON } from "@genesiscz/utils/json";
import { metrics, spoolDir } from "@genesiscz/utils/metrics";
import { decide } from "@genesiscz/utils/power/decide";
import { recordCheckRun } from "@genesiscz/utils/power/gate";
import { emptyPolicy } from "@genesiscz/utils/power/policy";
import { readSharedSnapshot } from "@genesiscz/utils/power/reading";
import type { PowerSnapshot } from "@genesiscz/utils/power/snapshot";
import { setBackground } from "@genesiscz/utils/process/priority";
import { isMac } from "@genesiscz/utils/test/skip";
import { COMMAND_LINES } from "./__fixtures__/command-lines";
import { agentVariables, sessionVariables } from "./agent";
import { type AskDeps, settle, type TurnRequest, waitForTurn } from "./ask";
import { type BusyProcess, busyJobs } from "./busy";
import { JOB_RUN_METRIC, outcomeOfStatus, placeOf } from "./job-run";
import { callersWorkers, kindOf, POOL_KINDS, shimPrograms } from "./kinds";
import { kindsOf, modesOf, readPoolPolicy, shippedModes } from "./policy";
import { roomNow } from "./room";
import { isSwitchedOff, offFile, poolDir, readPoolConfig, stateFor, ticketsDir } from "./state";
import { endStepBack, type Held, runStepBack, type StepBackDeps, stepBackOnce } from "./step-back";
import { countedNow, endFile, ownerRecord, readLine, type Ticket, writeTicket } from "./tickets";
import { dropTrials, isTrialSession, type PoolTrial, readTrials, trialDir, trialFile } from "./trial";
import { type Ask, classIn, isFeltIn, roomBeside, turnOf } from "./turns";
import { withTurn } from "./with-turn";

/** What the metrics hear of ended jobs, oldest first, since the test began. */
function jobRuns(
    command: string
): { value: number; dims: Record<string, unknown>; context: Record<string, unknown> }[] {
    metrics.flush();
    return readdirSync(spoolDir())
        .flatMap((name) => readFileSync(join(spoolDir(), name), "utf8").split("\n"))
        .filter((line) => line.includes(`"metric":"${JOB_RUN_METRIC}"`))
        .map((line) => SafeJSON.parse(line, { strict: true }))
        .filter(({ dims }) => dims.command === command);
}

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

describe("beside a run whose numbers must be exact", () => {
    test("a build steps back and a new suite gets two workers, also while nobody is there", () => {
        const exact = ask({ cores: 16, sized: false, exact: true });
        expect(roomBeside(AWAY, [ask()])).toEqual(AWAY);
        const room = roomBeside(AWAY, [exact]);
        expect(classIn("utility", room)).toBe("utility");
        expect(turnOf(ask(), [], [exact], room)).toEqual({ cores: 2 });
    });

    test("a build that stepped back takes nothing from the limit of what one feels", () => {
        const build = ask({ stepsBack: true });
        expect([isFeltIn(build, AWAY), isFeltIn(build, HERE), isFeltIn(ask(), HERE)]).toEqual([true, false, true]);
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

    test("a new kind that every object has a member for still gets the defaults", () => {
        const { policy } = readPoolPolicy({ state: "on", kinds: { constructor: { starts: ["cargo build"] } } });
        expect(kindsOf(policy).constructor).toMatchObject({ cores: 4, class: "normal", starts: ["cargo build"] });
    });

    test("a mode of the owner is asked first", () => {
        const { policy } = readPoolPolicy({
            modes: {
                here: { felt: 4 },
                call: { when: { holdWhen: [{ keepAwakeBy: ["zoom.us"] }] }, cores: 8, felt: 2 },
            },
        });
        const modes = modesOf(policy);
        expect(modes.map(({ name }) => name)).toEqual(["call", ...shippedModes().map(({ name }) => name)]);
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
        roomNow({ policy: { state: "on" }, power: emptyPolicy(), mac: { at: now, signals }, chosen, now }).mode.name;

    test("a person at the Mac is here, and after a minute without a key or the pointer, or after their own number, away", () => {
        expect(modeOf({ ...calm, presence: presence(59) })).toBe("here");
        expect(modeOf({ ...calm, presence: presence(61) })).toBe("away");
        const { policy } = readPoolPolicy({ state: "on", awayAfterMinutes: 10 });
        const own = (idle: number): string =>
            roomNow({
                policy,
                power: emptyPolicy(),
                mac: { at: now, signals: { ...calm, presence: presence(idle) } },
                chosen: null,
                now,
            }).mode.name;
        expect([own(9 * 60), own(11 * 60)]).toEqual(["here", "away"]);
        expect(readPoolPolicy({ awayAfterMinutes: 0 }).problem).toContain("awayAfterMinutes");
    });

    test("a Mac that does not say who is there counts as used, and a battery is low", () => {
        expect(modeOf({ ...calm, presence: { ok: false, reason: "no answer" } })).toBe("here");
        const battery = { ...ac, value: { ...ac.value, source: "battery" as const } };
        expect(modeOf({ ...calm, battery, presence: presence(11 * 60) })).toBe("low");
    });

    test("a term that is known to be false keeps a mode out, whatever nobody knows about the person", () => {
        const policy = {
            state: "on" as const,
            modes: { mine: { when: { holdWhen: [{ on: "battery" as const, inUse: 10 }] }, cores: 4, felt: 2 } },
        };
        const pick = (battery: PowerSnapshot["signals"]["battery"]): string => {
            const signals = { ...calm, battery, presence: { ok: false as const, reason: "no answer" } };
            return roomNow({ policy, power: emptyPolicy(), mac: { at: now, signals }, chosen: null, now }).mode.name;
        };

        expect(pick(ac)).toBe("here");
        expect(pick({ ...ac, value: { ...ac.value, source: "battery" } })).toBe("mine");
        expect(pick({ ok: false, reason: "no answer" })).toBe("mine");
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
            const { mode } = roomNow({ policy, power, mac: snapshot, chosen: null, now: snapshot.at });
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

    test("a choice that ended after the shared reading was made is over", () => {
        const input = {
            policy: { state: "on" },
            power: emptyPolicy(),
            mac: { at: now - 4_000, signals: calm },
        } as const;
        const chosen = { mode: "low", until: now - 2_000, by: "owner" } as const;
        expect(roomNow({ ...input, chosen, now }).mode.name).not.toBe("low");
        expect(roomNow({ ...input, chosen, now: now - 3_000 }).mode.name).toBe("low");
    });

    test("a command that only shows reads the Mac and leaves the shared reading alone", async () => {
        const path = join(mkdtempSync(join(tmpdir(), "pool-mac-")), "mac.json");
        await readSharedSnapshot(["presence"], { path, maxAgeMs: 60_000, keep: false });
        expect(existsSync(path)).toBe(false);
        await readSharedSnapshot(["presence"], { path, maxAgeMs: 60_000 });
        expect(existsSync(path)).toBe(true);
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
        place: { project: "shop", part: "app" },
        session: "s",
        shown: `build ${ownerPid}`,
        ...change,
    });
    const deps = (dir: string, state: AskDeps["state"], lines: string[] = []): AskDeps => ({
        state,
        dir,
        say: (line) => lines.push(line),
        readRoom: async () => ({ mode: shippedModes()[1], because: "a test", room: HERE }),
    });

    afterEach(async () => {
        rmSync(offFile(), { force: true });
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
        // The one of `yield` got no number, so it counts with its own 10.
        expect(readLine(Date.now(), dir).running.map(({ cores }) => cores)).toEqual([6, 2, 10, 14]);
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

    test("nothing steps back while nobody is at the Mac", async () => {
        const dir = freshDir();
        const away = async () => ({ mode: shippedModes()[2], because: "a test", room: AWAY });
        const free = await waitForTurn(request(sleeper().pid), { ...deps(dir, "yield"), readRoom: away });
        expect(free).toMatchObject({ class: "normal" });
        expect(readLine(Date.now(), dir).running).toMatchObject([{ class: "normal", felt: true }]);

        const other = request(sleeper().pid, { row: { ...POOL_KINDS["app-build"], key: undefined } });
        expect(await waitForTurn(other, deps(dir, "yield"))).toMatchObject({ class: "utility" });
    });

    test("a running build steps back with all it started when the person returns, and goes on when they leave", async () => {
        const dir = freshDir();
        const build = sleeper().pid;
        const suite = sleeper().pid;
        const row = { ...POOL_KINDS["app-build"], key: undefined };
        const mac = { room: AWAY, isOff: false };
        const calls: [number, boolean][] = [];
        const watched: string[] = [];
        const readMac = async () => ({ mode: shippedModes()[1], because: "a test", room: mac.room });
        const turn = { ...deps(dir, "on"), readRoom: readMac, watchStepBack: () => watched.push("build") };
        await waitForTurn(request(build, { row }), turn);
        await waitForTurn(request(suite, { kind: "test-suite", row: POOL_KINDS["test-suite"] }), turn);
        expect(watched).toEqual(["build"]);

        const back: StepBackDeps = {
            dir,
            readRoom: readMac,
            isOff: () => mac.isOff,
            treeOf: (pid) => [pid, process.pid],
            setBackground: (pid, on) => calls.push([pid, on]) > 0,
        };
        const held: Held = new Map();
        const look = async (): Promise<unknown> => [await stepBackOnce(held, back), calls.splice(0)];
        expect(await look()).toEqual([true, []]);
        mac.room = HERE;
        expect(await look()).toEqual([
            true,
            [
                [build, true],
                [process.pid, true],
            ],
        ]);
        expect(await look()).toEqual([true, []]);
        mac.room = AWAY;
        expect(await look()).toEqual([
            true,
            [
                [build, false],
                [process.pid, false],
            ],
        ]);

        // The pool is switched off: nobody is held, and nobody watches any more.
        mac.room = HERE;
        await look();
        mac.isOff = true;
        expect(await look()).toEqual([
            false,
            [
                [build, false],
                [process.pid, false],
            ],
        ]);
        await runStepBack(back);
        expect(calls).toEqual([]);
    });

    test("a process that a killed watcher still held goes free with the pool, and never one that has its pid now", () => {
        const kept = ownerRecord(sleeper().pid);
        const reused = { ...ownerRecord(sleeper().pid), startedAt: 1_000_000 };
        writeFileSync(poolDir("stepped-back.json"), SafeJSON.stringify([kept, reused]));
        const calls: [number, boolean][] = [];
        const setBackground = (pid: number, on: boolean): boolean => calls.push([pid, on]) > 0;
        expect(endStepBack({ setBackground })).toBe(2);
        expect(calls).toEqual([[kept.pid, false]]);
        expect(endStepBack({ setBackground })).toBe(0);
    });

    test.skipIf(!isMac)("macOS holds a running process in the background class and lets it go", () => {
        const { pid } = sleeper();
        // lint-rules-ignore: the priority of the kernel is in no reader of ours, and this test is the only one to ask
        const priority = (): number => Number(Bun.spawnSync(["/bin/ps", "-o", "pri=", "-p", String(pid)]).stdout);
        const before = priority();
        expect(setBackground(pid, true)).toBe(true);
        expect(priority()).toBeLessThan(10);
        expect(setBackground(pid, false)).toBe(true);
        expect(priority()).toBe(before);
        expect(setBackground(999_999, true)).toBe(false);
    });

    test("a waiter with a trial keeps its place while the pool is off for all others", async () => {
        const dir = freshDir();
        const session = "33333333-cccc";
        const first = sleeper();
        mkdirSync(trialDir(), { recursive: true });
        writeFileSync(offFile(), "");
        writeFileSync(
            trialFile(session),
            SafeJSON.stringify({ v: 1, session, state: "yield", until: Date.now() + 60_000, by: "agent" })
        );

        try {
            await waitForTurn(request(first.pid, { session }), deps(dir, "yield"));
            const waiting = waitForTurn(request(sleeper().pid, { session }), deps(dir, "yield"));
            await Bun.sleep(1_300);
            expect(readLine(Date.now(), dir).waiting).toHaveLength(1);
            first.kill("SIGKILL");
            expect(await waiting).toMatchObject({ class: "utility" });
        } finally {
            dropTrials("all");
        }
    });

    test("the length of a job is that of its process, also when nobody looked for a minute", () => {
        const dir = freshDir();
        const startedAt = Date.now() - 90_000;
        const gone = { ...ownerRecord(process.pid), startedAt: 1_000 };
        const seen = ticket({ owner: gone, startedAt, shown: "a seen end", project: "shop", part: "app", state: "on" });
        const unseen = ticket({ owner: gone, startedAt, shown: "an unseen end" });
        writeTicket(seen, dir);
        writeTicket(unseen, dir);
        // A test that failed after 20 s: exit code 1 stands above the 8 bits of a signal.
        writeFileSync(endFile(seen.id, dir), `${startedAt + 20_000} 256\n`);

        settle(readLine(Date.now(), dir), startedAt + 90_000, dir);
        expect(jobRuns("a seen end")).toMatchObject([
            { value: 20_000, dims: { outcome: "failed", project: "shop", part: "app", state: "on", by: "agent" } },
        ]);
        expect(jobRuns("an unseen end")).toMatchObject([{ value: 90_000, dims: { outcome: "unknown" } }]);
        expect(readdirSync(dir)).toEqual([]);
    });

    test("app tests of two trees run side by side with fewer workers each, and one tree takes turns", async () => {
        const dir = freshDir();
        const appTest = (folder: string) =>
            request(sleeper().pid, { kind: "app-test", row: POOL_KINDS["app-test"], folder });

        expect(await waitForTurn(appTest("/one"), deps(dir, "on"))).toMatchObject({ cores: 4 });
        expect(await waitForTurn(appTest("/two"), deps(dir, "on"))).toMatchObject({ cores: 2 });
        const signal = AbortSignal.timeout(1_300);
        await expect(waitForTurn(appTest("/one"), { ...deps(dir, "on"), signal })).rejects.toThrow();
    });

    test("two jobs of one process that ask in the same millisecond have two tickets", async () => {
        const dir = freshDir();
        const now = spyOn(Date, "now").mockReturnValue(Date.now());

        try {
            const suite = { kind: "test-suite", row: POOL_KINDS["test-suite"] };
            const grants = await Promise.all(
                [1, 2].map(() => waitForTurn(request(process.pid, suite), deps(dir, "yield")))
            );
            expect(new Set(grants.map((grant) => grant?.id)).size).toBe(2);
        } finally {
            now.mockRestore();
        }
    });

    test("what a job starts needs no turn of its own", async () => {
        const dir = freshDir();
        writeTicket(ticket({ key: '"app" in /work' }), dir);
        const grant = await waitForTurn(request(sleeper().pid), deps(dir, "on"));
        expect(grant).toMatchObject({ class: "utility", cores: null, waitedMs: 0 });
        expect(readdirSync(dir)).toHaveLength(1);
    });

    test("a ticket whose pid belongs to another process now, and a file that is none, hold nobody back", async () => {
        const dir = freshDir();
        const holder = sleeper();
        const key = '"app" in /work';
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

    test("work that somebody already gave up on does not start, also when it needs no turn", async () => {
        const before = env.testing.snapshot();
        let started = false;

        try {
            asAgent("off");
            const signal = AbortSignal.abort(new Error("given up"));
            const work = async (): Promise<void> => {
                started = true;
            };
            await expect(withTurn({ ...turn, signal }, work)).rejects.toThrow("given up");
            expect(started).toBe(false);
        } finally {
            env.testing.restore(before);
        }
    });

    test.skipIf(!isMac)("counts the workers that the caller wrote in the arguments", async () => {
        const before = env.testing.snapshot();

        try {
            asAgent("yield");
            await withTurn({ kind: "app-test", shown: "the app tests", args: ["--jobs", "14"] }, async () => {
                expect(running()).toMatchObject([{ cores: 14, wanted: 14 }]);
            });
        } finally {
            env.testing.restore(before);
        }
    });

    test("a check below a marker whose process is gone counts as one without a turn", () => {
        const before = env.testing.snapshot();
        const turnOfCheck = (marker: string): unknown => {
            env.testing.set("GT_POOL_JOB", marker);
            recordCheckRun({ gate: "run.test", outcome: "pass", durationMs: 1, trigger: marker, snapshot: null });
            metrics.flush();
            const events = readdirSync(spoolDir())
                .flatMap((name) => readFileSync(join(spoolDir(), name), "utf8").split("\n"))
                .filter((line) => line.includes('"metric":"check.run"'))
                .map((line) => SafeJSON.parse(line, { strict: true }));
            return events.find(({ dims }) => dims.trigger === marker)?.dims.turn;
        };

        try {
            asAgent("yield");
            const gone = Bun.spawnSync(["/usr/bin/true"], { env: env.getProcessEnv() }).pid;
            expect(turnOfCheck(`${process.pid}.session-a`)).toBe(true);
            expect(turnOfCheck(`${gone}.session-a`)).toBeUndefined();
        } finally {
            env.testing.restore(before);
        }
    });

    test("is measured also while the pool is off, without the time in which it waited for its own lock", async () => {
        const before = env.testing.snapshot();
        const named = (shown: string) => ({ kind: "app-build", shown }) as const;

        try {
            asAgent("off");
            const code = await withTurn(named("a build that fails"), async (begin) => {
                await Bun.sleep(120);
                begin();
                await withTurn(named("a build inside"), async () => 0);
                return 3;
            });
            expect(code).toBe(3);
            await withTurn(named("a build that throws"), () => Promise.reject(new Error("no"))).catch(() => {});
            env.testing.unset(session);
            await withTurn(named("a build of a person"), async () => 0);
        } finally {
            env.testing.restore(before);
        }

        const [failed] = jobRuns("a build that fails");
        expect(failed).toMatchObject({ dims: { outcome: "failed", state: "off", by: "agent" } });
        expect(failed.value).toBeLessThan(100);
        expect(Number(failed.context.waitedMs)).toBeGreaterThanOrEqual(115);
        expect(jobRuns("a build inside")).toEqual([]);
        expect(jobRuns("a build that throws")).toMatchObject([{ dims: { outcome: "failed" } }]);
        expect(jobRuns("a build of a person")).toMatchObject([{ dims: { outcome: "ok", by: "person" } }]);
    });
});

describe("a trial", () => {
    const [session, other] = ["11111111-aaaa", "22222222-bbbb"];
    const off = { policy: readPoolPolicy(undefined).policy, power: emptyPolicy(), problem: null };
    const write = (change: Partial<PoolTrial> = {}): void => {
        const trial: PoolTrial = { v: 1, session, state: "on", until: Date.now() + 60_000, by: "agent", ...change };
        mkdirSync(trialDir(), { recursive: true });
        writeFileSync(trialFile(trial.session), SafeJSON.stringify(trial));
    };

    afterEach(() => {
        dropTrials("all");
        rmSync(offFile(), { force: true });
    });

    test("gives the pool to one session while it is off for every other one", () => {
        mkdirSync(dirname(offFile()), { recursive: true });
        writeFileSync(offFile(), "");
        write();

        expect([isSwitchedOff(session), isSwitchedOff(other), isSwitchedOff()]).toEqual([false, true, true]);
        expect([stateFor(session, off), stateFor(other, off), stateFor("", off)]).toEqual(["on", "off", "off"]);
        expect(stateFor(session, { ...off, problem: "the config does not parse" })).toBe("off");
        expect(stateFor(other, { ...off, policy: { ...off.policy, state: "yield" } })).toBe("off");
    });

    test("ends by itself, and its file goes, so the shims of that session stop to ask", () => {
        write({ until: Date.now() - 1 });
        write({ session: other });
        expect(stateFor(session, off)).toBe("off");
        expect(readTrials().map((trial) => trial.session)).toEqual([other]);
        expect(dropTrials("ended")).toEqual([session]);
        expect(readdirSync(trialDir())).toEqual([other]);
    });

    test("needs a name that is one file", () => {
        expect(["", "../../etc/passwd", "a/b", ".hidden12", "short"].filter(isTrialSession)).toEqual([]);
        expect(isTrialSession("0199f0c2-7a11-7d33-9f00-aaaaaaaaaaaa")).toBe(true);
    });
});

describe("whose work it was", () => {
    const repo = mkdtempSync(join(tmpdir(), "pool-place-"));
    const git = (...args: string[]): void =>
        void Bun.spawnSync(["git", "-C", join(repo, "shop"), ...args], { env: env.getProcessEnv() });

    test("is the repository and the folder in it, and a worktree counts as its main checkout", () => {
        mkdirSync(join(repo, "shop", "apps", "web"), { recursive: true });
        git("init", "-q");
        git("-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "-q", "--allow-empty", "-m", "one");
        git("worktree", "add", "-q", "--detach", join(repo, "elsewhere"));
        mkdirSync(join(repo, "elsewhere", "apps", "web"), { recursive: true });

        expect(placeOf(join(repo, "shop"))).toEqual({ project: "shop", part: "." });
        expect(placeOf(join(repo, "shop", "apps", "web"))).toEqual({ project: "shop", part: "apps/web" });
        expect(placeOf(join(repo, "elsewhere", "apps", "web"))).toEqual({ project: "shop", part: "apps/web" });
        expect(placeOf(repo)).toEqual({ project: null, part: null });
    });

    test("an exit code is a failure, and a signal is no failure of the command", () => {
        expect([0, 256, 7 << 8, 15, 9, 0x8b].map(outcomeOfStatus)).toEqual([
            "ok",
            "failed",
            "failed",
            "stopped",
            "stopped",
            "stopped",
        ]);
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

    test("count a command whose many workers are each small", () => {
        const workers = Array.from({ length: 64 }, (_, at) => process(100 + at, 12, "node", 40));
        const jobs = busyJobs({
            processes: [process(11, 1, "zsh"), process(12, 11, "node"), ...workers, process(200, 11, "bun", 10)],
            tickets: new Map(),
            isAgents: () => true,
            isAlone: () => false,
            now: 61_000,
            sampleMs: 1_000,
        });
        expect(jobs.map(({ pid }) => pid)).toEqual([11 + 1]);
        expect(jobs[0].cores).toBeCloseTo(2.56);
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
