import { describe, expect, test } from "bun:test";
import { sourceFolders } from "./messages";
import type { Sources } from "./sources";
import {
    DashboardSupervisor,
    type SupervisorDeps,
    WORKER_MIN_AGE_MS,
    WORKER_RSS_LIMIT,
    type WorkerExit,
} from "./supervisor";

/** The supervisor over scripted code, builds and workers; `steps` holds what happened, in order. */
function scripted(options: { uncommitted?: boolean } = {}) {
    const steps: string[] = [];
    const exits: ((exit: WorkerExit) => void)[] = [];
    const world = {
        now: 0,
        sources: { page: "p1", server: "s1" } as Sources | null,
        failBuild: false,
        failLoad: false,
        ended: null as number | null,
    };
    const deps: SupervisorDeps = {
        sources: async () => world.sources,
        uncommitted: async () => options.uncommitted === true,
        async build(name) {
            steps.push(`build ${name}`);

            if (world.failBuild) {
                throw new Error("the code does not build");
            }
        },
        start({ build }) {
            const id = exits.length + 1;
            const exited = Promise.withResolvers<WorkerExit>();
            exits.push(exited.resolve);
            const loaded = world.failLoad
                ? Promise.reject(new Error("the code does not load"))
                : Promise.resolve(["work"]);
            steps.push(`start ${id} ${build}`);
            return {
                loaded,
                exited: exited.promise,
                listen: async () => void steps.push(`listen ${id}`),
                async stop() {
                    steps.push(`stop ${id}`);
                    exited.resolve({ code: 0, signal: null });
                },
            };
        },
        end: (code) => {
            world.ended = code;
        },
        now: () => world.now,
    };
    return { world, steps, exits, dashboard: new DashboardSupervisor(deps) };
}

const SMALL = 300 * 1024 ** 2;

describe("the dashboard's supervisor", () => {
    test("a commit to the page builds it and loads the new worker before the old one frees the port", async () => {
        const { world, steps, dashboard } = scripted();
        await dashboard.start();
        await dashboard.seen(SMALL);
        expect(steps).toEqual(["build p1", "start 1 p1", "listen 1"]);

        world.sources = { page: "p2", server: "s2" };
        await dashboard.seen(SMALL);
        expect(steps.slice(3)).toEqual(["build p2", "start 2 p2", "stop 1", "listen 2"]);
        expect(world.ended).toBeNull();
    });

    test("a commit to server code alone keeps the build of the page", async () => {
        const { world, steps, dashboard } = scripted();
        await dashboard.start();
        world.sources = { page: "p1", server: "s2" };
        await dashboard.seen(SMALL);
        expect(steps.slice(3)).toEqual(["build p1", "start 2 p1", "stop 1", "listen 2"]);
    });

    test("code that does not build or load leaves the old worker, and is tried again only after a new commit", async () => {
        const { world, steps, dashboard } = scripted();
        await dashboard.start();
        world.sources = { page: "p2", server: "s2" };
        world.failBuild = true;
        await dashboard.seen(SMALL);
        await dashboard.seen(SMALL);
        expect(steps.slice(3)).toEqual(["build p2"]);

        world.failBuild = false;
        world.failLoad = true;
        world.sources = { page: "p3", server: "s3" };
        await dashboard.seen(SMALL);
        expect(steps.slice(4)).toEqual(["build p3", "start 2 p3"]);

        world.failLoad = false;
        world.sources = { page: "p4", server: "s4" };
        await dashboard.seen(SMALL);
        expect(steps.slice(6)).toEqual(["build p4", "start 3 p4", "stop 1", "listen 3"]);
    });

    test("a worker over the memory limit is replaced, but not a young one", async () => {
        const { world, steps, dashboard } = scripted();
        await dashboard.start();
        await dashboard.seen(WORKER_RSS_LIMIT + 1);
        expect(steps).toHaveLength(3);

        world.now = WORKER_MIN_AGE_MS + 1;
        await dashboard.seen(WORKER_RSS_LIMIT + 1);
        expect(steps.slice(3)).toEqual(["build p1", "start 2 p1", "stop 1", "listen 2"]);
    });

    test("a crash starts a new worker; a signal from outside, or a third crash, ends the dashboard", async () => {
        const killed = scripted();
        await killed.dashboard.start();
        killed.exits[0]({ code: null, signal: "SIGTERM" });
        await Bun.sleep(0);
        expect([killed.world.ended, killed.exits.length]).toEqual([0, 1]);

        const crashing = scripted();
        await crashing.dashboard.start();

        for (const worker of [0, 1, 2]) {
            expect(crashing.world.ended).toBeNull();
            crashing.exits[worker]({ code: 1, signal: null });
            await Bun.sleep(0);
        }

        expect([crashing.world.ended, crashing.exits.length]).toEqual([1, 3]);
    });

    test("uncommitted edits get a build of their own", async () => {
        const { world, steps, dashboard } = scripted({ uncommitted: true });
        world.now = 36;
        await dashboard.start();
        expect(steps[0]).toBe("build p1-10");
        await dashboard.seen(SMALL);
        expect(steps).toHaveLength(3);
    });

    test("the folders of src/ come from the loaded modules, without the packages", () => {
        const loaded = [
            "/r/src/work/a.ts",
            "/r/src/utils/work/b.ts",
            "/r/node_modules/x/src/y/z.js",
            "/r/src/index.ts",
        ];
        expect(sourceFolders(loaded)).toEqual(["utils", "work"]);
    });
});
