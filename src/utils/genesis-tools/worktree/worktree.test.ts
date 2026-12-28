import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeDriver } from "../../fs/watch-driver/fake";
import type { WatchDriver, WatchOpen } from "../../fs/watch-driver/types";
import { TestRepo } from "../../git/test-repo";
import { SafeJSON } from "../../json";
import { startGenesisToolsService } from "../service/host";
import { createWorktreeService, DEFAULT_RELEASE_IDLE_MS } from "./service";
import { callWorktreeSnapshot, lineReader, requestServiceStart } from "./thin-client";

describe("the thin client's line reader", () => {
    it("keeps a UTF-8 character whole when a chunk boundary cuts it in two", () => {
        const bytes = new TextEncoder().encode('{"path":"ČEZ/a.md"}\n{"n":2}\n');
        const cut = bytes.indexOf(0xc4) + 1;
        const read = lineReader();
        const lines = [...read(bytes.slice(0, cut)), ...read(bytes.slice(cut))];
        expect(lines).toEqual(['{"path":"ČEZ/a.md"}', '{"n":2}']);
    });
});

describe("worktree.snapshot through the service and the thin client", () => {
    let repo: TestRepo;
    let dir: string;
    const driver = fakeDriver();
    let stop: () => Promise<void> = async () => {};

    beforeAll(async () => {
        repo = await TestRepo.create({ prefix: "worktree-service-" });
        await repo.commitMany({ files: { "a.txt": "a\n" }, message: "base" });
        // A short folder: a unix socket path has a 104-byte limit on macOS.
        dir = realpathSync(mkdtempSync("/tmp/gtwt-"));
        const started = await startGenesisToolsService({
            dir,
            idleMs: 60_000,
            worktree: createWorktreeService({ drivers: { watchman: driver } }),
        });

        if (started.status !== "started") {
            throw new Error("the isolated service did not start");
        }

        stop = async () => {
            started.host.stop("test over");
            await started.host.stopped;
        };
    });

    afterAll(async () => {
        await stop();
        repo.cleanup();
        rmSync(dir, { recursive: true, force: true });
    });

    it("answers opening, then ok with the status, then the changes since a mark", async () => {
        const params = { root: repo.dir, driver: "watchman" as const };
        const first = await callWorktreeSnapshot(params, { deadlineMs: 5_000, dir });
        expect(first.ok && first.result).toEqual({ state: "unavailable", reason: "opening" });

        let second = await callWorktreeSnapshot(params, { deadlineMs: 5_000, dir });

        for (let tries = 0; tries < 50 && second.ok && second.result.state !== "ok"; tries++) {
            await Bun.sleep(100);
            second = await callWorktreeSnapshot(params, { deadlineMs: 5_000, dir });
        }

        expect(second.ok && second.result.state).toBe("ok");
        const mark = second.ok && second.result.state === "ok" ? second.result.mark : "";
        expect(mark.startsWith("v1:watchman:fake-1:")).toBe(true);

        appendFileSync(join(repo.dir, "a.txt"), "edit\n");
        driver.emit(repo.dir, [{ path: "a.txt", exists: true }]);
        const third = await callWorktreeSnapshot({ ...params, since: mark }, { deadlineMs: 5_000, dir });
        expect(third.ok && third.result.state === "ok" && third.result.changed).toEqual([
            { path: "a.txt", exists: true },
        ]);
        expect(third.ok && third.result.state === "ok" && third.result.entries.map((entry) => entry.path)).toEqual([
            "a.txt",
        ]);
    });

    it("an opening root reserves capacity and closes a watch resolved after disposal", async () => {
        let resolveOpen: (value: WatchOpen) => void = () => {};
        let closed = 0;
        const pending: WatchDriver = {
            facts: driver.facts,
            available: driver.available,
            release: driver.release,
            dispose: async () => {},
            open: () =>
                new Promise((resolve) => {
                    resolveOpen = resolve;
                }),
        };
        const service = createWorktreeService({ drivers: { watchman: pending }, maxRoots: 1 });
        const other = await TestRepo.create({ prefix: "worktree-capacity-" });
        try {
            const signal = new AbortController().signal;
            expect(await service.snapshot({ root: repo.dir, driver: "watchman" }, signal)).toEqual({
                state: "unavailable",
                reason: "opening",
            });
            await Promise.resolve();
            expect(await service.snapshot({ root: other.dir, driver: "watchman" }, signal)).toEqual({
                state: "unavailable",
                reason: "over-capacity",
            });
            await service.dispose();
            resolveOpen({
                ok: true,
                watched: {
                    instance: "delayed",
                    changesSince: async () => ({ kind: "lost", reason: "closed" }),
                    close: async () => {
                        closed++;
                    },
                },
            });
            await Promise.resolve();
            await Promise.resolve();
            expect(closed).toBe(1);
        } finally {
            await service.dispose();
            other.cleanup();
        }
    });

    it("failed inventory seeding closes its watch", async () => {
        let closed = 0;
        let failed!: () => void;
        const failedSeed = new Promise<void>((resolve) => {
            failed = resolve;
        });
        const failing: WatchDriver = {
            facts: driver.facts,
            available: driver.available,
            release: driver.release,
            dispose: async () => {},
            open: async () => ({
                ok: true,
                watched: {
                    instance: "failed",
                    changesSince: async () => ({ kind: "lost", reason: "driver-error" }),
                    close: async () => {
                        closed++;
                        failed();
                    },
                },
            }),
        };
        const service = createWorktreeService({ drivers: { watchman: failing } });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await service.snapshot({ root: repo.dir, driver: "watchman" }, new AbortController().signal);
            // A deadline, so a regression that never closes the watch fails here with a reason instead of hanging.
            const outcome = await Promise.race([
                failedSeed.then(() => "closed" as const),
                new Promise<"no close">((resolve) => {
                    timer = setTimeout(() => resolve("no close"), 2_000);
                }),
            ]);
            expect(outcome).toBe("closed");
            expect(closed).toBe(1);
            expect(service.watchers()).toEqual([]);
        } finally {
            clearTimeout(timer);
            await service.dispose();
        }
    });

    it("a peer cannot retain an unterminated oversized response", async () => {
        const peerDir = realpathSync(mkdtempSync("/tmp/gt-frame-"));
        const unix = join(peerDir, "peer.sock");
        const oversized = "x".repeat(8 * 1024 * 1024 + 1);
        let sent = 0;
        const listener = Bun.listen({
            unix,
            socket: {
                open(socket) {
                    sent += socket.write(oversized.slice(sent));
                },
                data() {},
                drain(socket) {
                    sent += socket.write(oversized.slice(sent));
                },
            },
        });
        try {
            writeFileSync(join(peerDir, "service.json"), SafeJSON.stringify({ pid: process.pid, socket: unix }));
            const answer = await callWorktreeSnapshot(
                { root: repo.dir, driver: "watchman" },
                { deadlineMs: 2_000, dir: peerDir }
            );
            expect(answer).toMatchObject({ ok: false, reason: "rpc-error" });
        } finally {
            listener.stop(true);
            rmSync(peerDir, { recursive: true, force: true });
        }
    });

    it("startup is guarded even with a scratch directory and concurrent injected launches share one claim", async () => {
        const stampDir = join(dir, "startup");
        await requestServiceStart({ dir: stampDir });
        expect(existsSync(stampDir)).toBe(false);
        let starts = 0;
        await Promise.all(
            Array.from({ length: 10 }, () =>
                requestServiceStart({
                    dir: stampDir,
                    launch: async () => {
                        starts++;
                    },
                })
            )
        );
        expect(starts).toBe(1);
        await requestServiceStart({
            dir: join(stampDir, "start-request.stamp", "bad"),
            launch: async () => {
                starts++;
            },
        });
        expect(starts).toBe(1);
    });

    it("an unknown root is not-a-worktree, and a held fence makes the thin client time out as ok: false", async () => {
        const unknown = await callWorktreeSnapshot(
            { root: join(dir, "nowhere"), driver: "watchman" },
            { deadlineMs: 5_000, dir }
        );
        expect(unknown.ok && unknown.result).toEqual({ state: "unavailable", reason: "not-a-worktree" });

        const release = driver.hold(repo.dir);
        const timedOut = await callWorktreeSnapshot(
            { root: repo.dir, driver: "watchman", fenceMs: 2_000 },
            { deadlineMs: 50, dir }
        );
        release();
        expect(timedOut).toMatchObject({ ok: false, reason: "timeout" });
        expect((await callWorktreeSnapshot({ root: repo.dir, driver: "watchman" }, { deadlineMs: 50 })).ok).toBe(false);
    });
});

describe("the worktree service's cooldown and CPU share", () => {
    let repo: TestRepo;
    const live = new AbortController().signal;

    beforeAll(async () => {
        repo = await TestRepo.create({ prefix: "worktree-cooldown-" });
        await repo.commitMany({ files: { "a.txt": "a\n" }, message: "base" });
    });

    afterAll(() => {
        repo.cleanup();
    });

    const ready = async (service: ReturnType<typeof createWorktreeService>) => {
        const params = { root: repo.dir, driver: "watchman" as const };
        let answer = await service.snapshot(params, live);

        for (let tries = 0; tries < 100 && answer.state !== "ok"; tries++) {
            await Bun.sleep(20);
            answer = await service.snapshot(params, live);
        }

        expect(answer.state).toBe("ok");
        return params;
    };

    it("a caller that left starts no cooldown; a fence the driver gave up on does", async () => {
        const driver = fakeDriver();
        const service = createWorktreeService({ drivers: { watchman: driver }, fenceCooldownMs: 60_000 });

        try {
            const params = await ready(service);
            const release = driver.hold(repo.dir);
            const left = new AbortController();
            const pending = service.snapshot({ ...params, fenceMs: 2_000 }, left.signal);
            left.abort();
            expect(await pending).toEqual({ state: "unavailable", reason: "fence-timeout" });
            release();
            expect((await service.snapshot(params, live)).state).toBe("ok");

            const stuck = driver.hold(repo.dir);
            expect(await service.snapshot({ ...params, fenceMs: 20 }, live)).toEqual({
                state: "unavailable",
                reason: "fence-timeout",
            });
            stuck();
            expect(await service.snapshot(params, live)).toEqual({ state: "unavailable", reason: "fence-timeout" });
        } finally {
            await service.dispose();
        }
    });

    it("asks the driver to release idle watches after a call, at most once per interval, never at 0", async () => {
        const driver = fakeDriver();
        let at = 1_000_000;
        const service = createWorktreeService({
            drivers: { watchman: driver },
            releaseEveryMs: 60_000,
            now: () => at,
        });

        try {
            const params = await ready(service);
            await service.snapshot(params, live);
            await Bun.sleep(1);
            expect(driver.releaseCalls).toEqual([{ idleMs: DEFAULT_RELEASE_IDLE_MS, dryRun: false }]);

            at += 60_001;
            await service.snapshot({ ...params, releaseIdleMs: 0 }, live);
            await Bun.sleep(1);
            expect(driver.releaseCalls.length).toBe(1);

            await service.snapshot({ ...params, releaseIdleMs: 120_000 }, live);
            await Bun.sleep(1);
            expect(driver.releaseCalls.at(-1)).toEqual({ idleMs: 120_000, dryRun: false });
            expect(driver.releaseCalls.length).toBe(2);
        } finally {
            await service.dispose();
        }
    });

    it("an evicted root ends its daemon watch; the ones open at dispose keep theirs", async () => {
        const driver = fakeDriver();
        const service = createWorktreeService({ drivers: { watchman: driver }, maxRoots: 1 });
        const other = await TestRepo.create({ prefix: "worktree-evict-" });

        try {
            await ready(service);
            await service.snapshot({ root: other.dir, driver: "watchman" }, live);
            expect(driver.closeCalls).toEqual([{ root: realpathSync(repo.dir), end: true }]);
            await service.dispose();
            expect(driver.closeCalls.slice(1).every((call) => !call.end)).toBe(true);
        } finally {
            await service.dispose();
            other.cleanup();
        }
    });

    it("dispose waits for an eviction that still ends its watch, then disposes the driver", async () => {
        const fake = fakeDriver();
        const steps: string[] = [];
        let finishEnd: () => void = () => {};
        const slow: WatchDriver = {
            ...fake,
            open: async (spec) => {
                const opened = await fake.open(spec);

                if (!opened.ok) {
                    return opened;
                }

                const { watched } = opened;
                return {
                    ok: true,
                    watched: {
                        instance: watched.instance,
                        changesSince: (since, options) => watched.changesSince(since, options),
                        close: async (options) => {
                            if (options?.end) {
                                await new Promise<void>((resolve) => {
                                    finishEnd = resolve;
                                });
                                steps.push("watch ended");
                            }
                        },
                    },
                };
            },
            dispose: async () => {
                steps.push("driver disposed");
            },
        };
        const service = createWorktreeService({ drivers: { watchman: slow }, maxRoots: 1 });
        const other = await TestRepo.create({ prefix: "worktree-evict-slow-" });

        try {
            await ready(service);
            await service.snapshot({ root: other.dir, driver: "watchman" }, live);
            const disposed = service.dispose();
            await Bun.sleep(20);
            finishEnd();
            await disposed;
            expect(steps).toEqual(["watch ended", "driver disposed"]);
        } finally {
            await service.dispose();
            other.cleanup();
        }
    });

    it("a watch whose stream failed is retired, so the next call opens a new one", async () => {
        const driver = fakeDriver();
        const service = createWorktreeService({ drivers: { watchman: driver } });

        try {
            const params = await ready(service);
            driver.lose(repo.dir, "driver-error");
            expect(await service.snapshot(params, live)).toEqual({ state: "unavailable", reason: "fence-timeout" });
            expect(await service.snapshot(params, live)).toEqual({ state: "unavailable", reason: "opening" });
            await ready(service);
        } finally {
            await service.dispose();
        }
    });

    it("marks the CPU of calls that overlapped as shared, and a lone call as its own", async () => {
        const driver = fakeDriver();
        const service = createWorktreeService({ drivers: { watchman: driver } });

        try {
            const params = await ready(service);
            const release = driver.hold(repo.dir);
            const first = service.snapshot({ ...params, fenceMs: 2_000 }, live);
            const second = service.snapshot({ ...params, fenceMs: 2_000 }, live);
            release();
            const answers = await Promise.all([first, second]);
            expect(answers.map((answer) => answer.state === "ok" && answer.cost.cpuShared)).toEqual([true, true]);

            await Bun.sleep(10);
            const lone = await service.snapshot(params, live);
            expect(lone.state === "ok" && lone.cost.cpuShared).toBe(false);
        } finally {
            await service.dispose();
        }
    });
});
