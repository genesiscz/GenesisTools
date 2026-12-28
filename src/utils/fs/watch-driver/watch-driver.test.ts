import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { fakeDriver } from "./fake";
import { isWatchDriverId, WATCH_DRIVER_IDS, WATCH_DRIVERS } from "./registry";
import { type WatchmanClient, watchmanDriver } from "./watchman";
import { memoryLedger } from "./watchman-ledger";

describe("watch driver registry", () => {
    it("names every driver by its table key and loads none at import", () => {
        expect([...WATCH_DRIVER_IDS]).toEqual(["watchman", "parcel"]);
        expect(isWatchDriverId("watchman")).toBe(true);
        expect(isWatchDriverId("toString")).toBe(false);
        expect(isWatchDriverId("fsmonitor")).toBe(false);
    });

    it("every driver states its facts and answers available() without opening a root", async () => {
        for (const id of WATCH_DRIVER_IDS) {
            const driver = await WATCH_DRIVERS[id].load();
            expect(typeof driver.facts.outlivesProcess).toBe("boolean");
            expect(["daemon-cookie", "own-cookie"]).toContain(driver.facts.fence);
            const available = await driver.available();
            expect(typeof available.ok).toBe("boolean");
            await driver.dispose();
        }
    });
});

describe("the driver contract on the fake", () => {
    const root = "/repo";

    it("a null boundary gives a clock only, and a later boundary gives every change after it", async () => {
        const driver = fakeDriver();
        const opened = await driver.open({ root, gitDir: "/repo/.git" });
        expect(opened.ok).toBe(true);

        if (!opened.ok) {
            return;
        }

        const first = await opened.watched.changesSince(null, { fenceMs: 50 });
        expect(first.kind === "changes" && first.changes).toEqual([]);
        driver.emit(root, [{ path: "a.txt", exists: true }]);
        driver.emit(root, [{ path: "b.txt", exists: false }]);
        const clock = first.kind === "changes" ? first.clock : null;
        const second = await opened.watched.changesSince(clock, { fenceMs: 50 });
        expect(second.kind === "changes" && second.changes).toEqual([
            { path: "a.txt", exists: true },
            { path: "b.txt", exists: false },
        ]);
        const third = await opened.watched.changesSince(second.kind === "changes" ? second.clock : null, {
            fenceMs: 50,
        });
        expect(third.kind === "changes" && third.changes).toEqual([]);
    });

    it("a loss is reported once, and a fresh instance refuses an older clock", async () => {
        const driver = fakeDriver();
        const opened = await driver.open({ root, gitDir: "/repo/.git" });

        if (!opened.ok) {
            throw new Error("fake open failed");
        }

        const start = await opened.watched.changesSince(null, { fenceMs: 50 });
        const clock = start.kind === "changes" ? start.clock : "";
        driver.lose(root, "overflow");
        expect(await opened.watched.changesSince(clock, { fenceMs: 50 })).toEqual({ kind: "lost", reason: "overflow" });
        driver.lose(root, "fresh-instance");
        expect((await opened.watched.changesSince(clock, { fenceMs: 50 })).kind).toBe("lost");
        const after = await opened.watched.changesSince(clock, { fenceMs: 50 });
        expect(after.kind === "lost" && after.reason).toBe("fresh-instance");
        expect(opened.watched.instance).toBe("fake-2");
    });

    it("a held fence times out at fenceMs, and a released one answers", async () => {
        const driver = fakeDriver();
        const opened = await driver.open({ root, gitDir: "/repo/.git" });

        if (!opened.ok) {
            throw new Error("fake open failed");
        }

        const release = driver.hold(root);
        const timedOut = await opened.watched.changesSince(null, { fenceMs: 10 });
        expect(timedOut).toEqual({ kind: "lost", reason: "fence-timeout" });
        const pending = opened.watched.changesSince(null, { fenceMs: 5_000 });
        release();
        expect((await pending).kind).toBe("changes");
        await opened.watched.close();
        expect(await opened.watched.changesSince(null, { fenceMs: 10 })).toEqual({ kind: "lost", reason: "closed" });
    });
});

describe("the watchman driver's deadline", () => {
    it("a daemon that never answers loses the fenced call as fence-timeout and the next call gets a new client", async () => {
        const clients: FakeClient[] = [];

        class FakeClient extends EventEmitter {
            constructor() {
                super();
                clients.push(this);
            }

            readonly queued: ((error: Error | null, response?: unknown) => void)[] = [];

            command(args: unknown[], done: (error: Error | null, response?: unknown) => void): void {
                if (args[0] === "watch-list") {
                    done(null, { roots: [] });
                } else if (args[0] === "watch-project") {
                    done(null, { watch: "/repo" });
                } else if (args[0] === "clock" && args.length === 2) {
                    done(null, { clock: "c:1:2" });
                } else {
                    this.queued.push(done);
                }
            }

            end(): void {
                // fb-watchman's own end() cancels the queued commands at once and answers each with an error.
                for (const done of this.queued.splice(0)) {
                    done(new Error("The client was ended"));
                }

                this.emit("end");
            }
        }

        // The fake goes in through the driver's own seam: a module mock would stay for every later test of the process.
        const driver = watchmanDriver({
            openMs: 50,
            graceMs: 10,
            client: () => new FakeClient(),
            ledger: memoryLedger(),
        });
        const opened = await driver.open({ root: "/repo", gitDir: "/repo/.git" });

        if (!opened.ok) {
            throw new Error(`open failed: ${opened.detail}`);
        }

        const started = performance.now();
        const lost = await opened.watched.changesSince("c:1:2", { fenceMs: 10 });

        expect(lost).toMatchObject({ kind: "lost", reason: "fence-timeout" });
        expect(performance.now() - started).toBeLessThan(1_000);
        await opened.watched.changesSince("c:1:2", { fenceMs: 10 });
        expect(clients.length).toBe(2);
    });
});

/** A Watchman daemon in memory: its watched roots, the subscriptions other clients hold, and every command it got. */
class FakeDaemon {
    readonly roots = new Set<string>();
    readonly subscribed = new Set<string>();
    readonly triggered = new Set<string>();
    readonly commands: unknown[][] = [];

    client(): WatchmanClient {
        const daemon = this;
        return {
            command(args, done) {
                daemon.commands.push(args);
                const [name, root] = args;

                if (name === "watch-list") {
                    done(null, { roots: [...daemon.roots] });
                } else if (name === "watch-project" && typeof root === "string") {
                    daemon.roots.add(root);
                    done(null, { watch: root });
                } else if (name === "clock") {
                    done(null, { clock: "c:1:2:3" });
                } else if (name === "debug-get-subscriptions" && typeof root === "string") {
                    done(null, { subscriptions: daemon.subscribed.has(root) ? [{ name: "metro" }] : [] });
                } else if (name === "trigger-list") {
                    done(null, {
                        triggers: typeof root === "string" && daemon.triggered.has(root) ? [{ name: "build" }] : [],
                    });
                } else if (name === "watch-del" && typeof root === "string") {
                    daemon.roots.delete(root);
                    done(null, { "watch-del": true });
                } else {
                    done(new Error(`unexpected ${String(name)}`), null);
                }
            },
            end() {},
            on() {
                return undefined;
            },
        };
    }
}

describe("the watchman driver releases only the idle watches it added", () => {
    const MINUTE = 60_000;

    const setup = (options: { gone?: string[] } = {}) => {
        const daemon = new FakeDaemon();
        const ledger = memoryLedger();
        let at = 1_000_000;
        const driver = watchmanDriver({
            client: () => daemon.client(),
            ledger,
            now: () => at,
            exists: (path) => !(options.gone ?? []).includes(path),
        });
        return {
            daemon,
            ledger,
            driver,
            advance: (ms: number) => {
                at += ms;
            },
        };
    };

    it("records a root it added and leaves out one another program already watched", async () => {
        const { daemon, ledger, driver } = setup();
        daemon.roots.add("/theirs");
        await driver.open({ root: "/theirs", gitDir: "/theirs/.git" });
        await driver.open({ root: "/ours", gitDir: "/ours/.git" });
        expect(Object.keys(ledger.read())).toEqual(["/ours"]);
    });

    it("keeps an open or recently used root, and runs watch-del once it is idle past idleMs", async () => {
        const { daemon, ledger, driver, advance } = setup();
        const opened = await driver.open({ root: "/ours", gitDir: "/ours/.git" });

        if (!opened.ok) {
            throw new Error(opened.detail);
        }

        advance(60 * MINUTE);
        expect(await driver.release({ idleMs: 30 * MINUTE })).toEqual({
            ok: true,
            released: [],
            kept: [{ root: "/ours", reason: "in-use" }],
            forgotten: [],
        });

        await opened.watched.close();
        advance(10 * MINUTE);
        const early = await driver.release({ idleMs: 30 * MINUTE });
        expect(early.ok && early.kept).toEqual([{ root: "/ours", reason: "recent" }]);

        advance(21 * MINUTE);
        const dry = await driver.release({ idleMs: 30 * MINUTE, dryRun: true });
        expect(dry.ok && dry.released).toEqual([{ root: "/ours", reason: "idle" }]);
        expect(daemon.roots.has("/ours")).toBe(true);

        const idle = await driver.release({ idleMs: 30 * MINUTE });
        expect(idle.ok && idle.released).toEqual([{ root: "/ours", reason: "idle" }]);
        expect(daemon.roots.has("/ours")).toBe(false);
        expect(ledger.read()).toEqual({});
    });

    it("releases a root whose folder is gone at once, and keeps one another client subscribes to", async () => {
        const { daemon, driver } = setup({ gone: ["/deleted"] });

        for (const root of ["/deleted", "/metro"]) {
            const opened = await driver.open({ root, gitDir: `${root}/.git` });

            if (opened.ok) {
                await opened.watched.close();
            }
        }

        daemon.subscribed.add("/metro");
        const answer = await driver.release({ idleMs: 30 * MINUTE });
        expect(answer.ok && answer.released).toEqual([{ root: "/deleted", reason: "gone" }]);

        const later = await driver.release({ idleMs: 0 });
        expect(later.ok && later.kept).toEqual([{ root: "/metro", reason: "subscribed" }]);
        expect(daemon.commands.filter(([name]) => name === "watch-del")).toEqual([["watch-del", "/deleted"]]);
    });

    it("ends a watch it added at once when the close asks for it, unless someone still holds it", async () => {
        const { daemon, ledger, driver } = setup();
        daemon.roots.add("/theirs");
        const openRoot = async (root: string) => {
            const opened = await driver.open({ root, gitDir: `${root}/.git` });

            if (!opened.ok) {
                throw new Error(opened.detail);
            }

            return opened.watched;
        };
        const [first, second] = [await openRoot("/ours"), await openRoot("/ours")];
        const [theirs, metro, kept] = [await openRoot("/theirs"), await openRoot("/metro"), await openRoot("/kept")];
        daemon.subscribed.add("/metro");

        await first.close({ end: true });
        expect(daemon.roots.has("/ours")).toBe(true);
        await second.close({ end: true });
        await theirs.close({ end: true });
        await metro.close({ end: true });
        await kept.close();
        expect([...daemon.roots].sort()).toEqual(["/kept", "/metro", "/theirs"]);
        expect(Object.keys(ledger.read()).sort()).toEqual(["/kept", "/metro"]);
    });

    it("keeps a root another client holds only by a trigger", async () => {
        const { daemon, driver } = setup();
        const opened = await driver.open({ root: "/built", gitDir: "/built/.git" });

        if (opened.ok) {
            await opened.watched.close();
        }

        daemon.triggered.add("/built");
        const answer = await driver.release({ idleMs: 0 });
        expect(answer.ok && answer.kept).toEqual([{ root: "/built", reason: "subscribed" }]);
        expect(daemon.roots.has("/built")).toBe(true);
    });

    it("forgets a ledger root the daemon no longer watches, and touches nothing it never added", async () => {
        const { daemon, ledger, driver } = setup();
        ledger.record("/restarted-away", 0);
        daemon.roots.add("/theirs");
        const answer = await driver.release({ idleMs: 0 });
        expect(answer).toEqual({ ok: true, released: [], kept: [], forgotten: ["/restarted-away"] });
        expect(daemon.roots.has("/theirs")).toBe(true);
        expect(ledger.read()).toEqual({});
    });
});

describe("the fake driver's handles", () => {
    const spec = { root: "/repo", gitDir: "/repo/.git" };

    it("answers an already aborted fence as timed out, held or not", async () => {
        const driver = fakeDriver();
        const opened = await driver.open(spec);

        if (!opened.ok) {
            throw new Error(opened.detail);
        }

        const signal = AbortSignal.abort();
        const answer = await opened.watched.changesSince(null, { fenceMs: 10, signal });
        expect(answer).toMatchObject({ kind: "lost", reason: "fence-timeout" });
    });

    it("keeps a closed handle closed after the root is opened again", async () => {
        const driver = fakeDriver();
        const first = await driver.open(spec);

        if (!first.ok) {
            throw new Error(first.detail);
        }

        await first.watched.close();
        await driver.open(spec);

        expect(await first.watched.changesSince(null, { fenceMs: 10 })).toMatchObject({ reason: "closed" });
    });
});

describe("the watchman driver's release and a root taken up while it asks", () => {
    it("keeps the root instead of running watch-del", async () => {
        const daemon = new FakeDaemon();
        const ledger = memoryLedger({ "/ours": { addedAt: 0, lastUsedAt: 0 } });
        daemon.roots.add("/ours");
        const client = daemon.client();
        const driver = watchmanDriver({
            ledger,
            now: () => 1_000_000,
            exists: () => true,
            client: () => ({
                ...client,
                command(args, done) {
                    // Another process uses the root while this one waits for the daemon.
                    if (args[0] === "trigger-list") {
                        ledger.touch("/ours", 1_000_000);
                    }

                    client.command(args, done);
                },
            }),
        });

        const answer = await driver.release({ idleMs: 60_000 });

        expect(answer.ok && answer.kept).toEqual([{ root: "/ours", reason: "recent" }]);
        expect(daemon.roots.has("/ours")).toBe(true);
    });
});

describe("the watchman driver's release and a root that is being opened", () => {
    it("removes no watch between an open's watch-project and its hold", async () => {
        const daemon = new FakeDaemon();
        const client = daemon.client();
        let holdClock = false;
        let answerClock: () => void = () => {};
        let clockAsked: () => void = () => {};
        const asked = new Promise<void>((resolve) => {
            clockAsked = resolve;
        });
        const driver = watchmanDriver({
            ledger: memoryLedger(),
            exists: () => true,
            client: () => ({
                ...client,
                command(args, done) {
                    if (args[0] === "clock" && holdClock) {
                        answerClock = () => client.command(args, done);
                        clockAsked();
                        return;
                    }

                    client.command(args, done);
                },
            }),
        });
        const spec = { root: "/ours", gitDir: "/ours/.git" };
        const first = await driver.open(spec);

        if (!first.ok) {
            throw new Error(first.detail);
        }

        holdClock = true;
        const second = driver.open(spec);
        await asked;
        const closed = first.watched.close({ end: true });
        await Bun.sleep(20);
        const removedWhileOpening = !daemon.roots.has("/ours");
        answerClock();
        await Promise.all([second, closed]);

        expect(removedWhileOpening).toBe(false);
        expect(daemon.roots.has("/ours")).toBe(true);
    });
});
