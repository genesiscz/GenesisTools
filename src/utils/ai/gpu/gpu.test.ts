import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { createModalCompany, type ModalRun } from "./companies/modal/company";
import { type DeploymentFile, isAwake, readDeployment, saveDeployment } from "./deployments";
import { GPU_MODELS } from "./models";
import { chargeAwake, usualStartSec } from "./money";
import { type GpuDoor, type GpuNotReady, openGpu } from "./open";
import { OLD_PROGRAM } from "./program";
import { gpuState, gpuStateWords } from "./state";
import type { GpuCompany, GpuState } from "./types";

const MODEL = "zonos3-small";
const USD_PER_SEC = 0.001;
const NOW = Date.parse("2027-01-15T12:00:00Z");
const home = process.env.GENESIS_TOOLS_HOME;
let folder = "";

beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "gt-gpu-"));
    env.testing.set("GENESIS_TOOLS_HOME", folder);
});

afterEach(() => {
    if (home === undefined) {
        env.testing.unset("GENESIS_TOOLS_HOME");
    } else {
        env.testing.set("GENESIS_TOOLS_HOME", home);
    }

    rmSync(folder, { recursive: true, force: true });
});

const deployment = (more: Partial<DeploymentFile> = {}): DeploymentFile => ({
    version: 1,
    model: MODEL,
    accountId: "acc_work",
    url: "https://work--genesis-zonos3-small-server.modal.direct",
    idleSec: 60,
    monthLimitUsd: 30,
    startsSec: [],
    awake: null,
    month: { id: "2027-01", usd: 0 },
    ...more,
});

const awakeAt = (ms: number) => ({ since: new Date(ms).toISOString(), lastUse: new Date(ms).toISOString() });

function company({
    bill = null,
    state = { kind: "asleep" },
    place = "work/main",
}: {
    bill?: number | null;
    state?: GpuState;
    place?: string;
} = {}): GpuCompany {
    return {
        id: "modal",
        title: "Modal",
        site: "modal.com",
        budget: { page: "https://modal.com", words: "" },
        usdPerSec: () => USD_PER_SEC,
        missingProgram: async () => null,
        place: async () => place,
        program: () => "now",
        deploy: async () => {
            throw new Error("not in this test");
        },
        find: async () => ({ url: null, state }),
        billUsd: async () => bill,
        headers: ({ callKey }) => ({ Authorization: `Bearer ${callKey}` }),
        remove: async () => {},
    };
}

/** A clock that only sleeping and answering move, and a server that answers in the order of `answers`. */
function door(answers: number[] = [], given: GpuCompany = company()) {
    let time = NOW;
    const asked: { url: string; auth: string | null }[] = [];
    const made: GpuDoor = {
        account: async () => ({ id: "acc_work", company: given, login: { callKey: "wk-1.ws-2" } }),
        company: async () => given,
        fetch: async (url, init) => {
            asked.push({ url, auth: new Headers(init?.headers).get("authorization") });
            time += 500;
            const status = answers.shift() ?? 200;
            return new Response("{}", { status });
        },
        now: () => new Date(time),
        sleep: async (ms) => {
            time += ms;
        },
    };
    return { made, asked, move: (sec: number) => (time += sec * 1000) };
}

const refused = async (work: Promise<unknown>): Promise<GpuNotReady> => {
    try {
        await work;
    } catch (error) {
        return error as GpuNotReady;
    }

    throw new Error("it did not refuse");
};

describe("whether a GPU is awake", () => {
    test("counts it as asleep a little before the company stops it", () => {
        const file = deployment({ awake: awakeAt(NOW) });
        expect(isAwake(file, new Date(NOW + 44_000))).toBe(true);
        expect(isAwake(file, new Date(NOW + 46_000))).toBe(false);
        expect(isAwake(deployment(), new Date(NOW))).toBe(false);
    });

    test("pays each second once, with the idle time ahead", () => {
        const first = chargeAwake({
            file: deployment(),
            from: new Date(NOW),
            to: new Date(NOW + 10_000),
            usdPerSec: 1,
        });
        expect(first.usd).toBe(10 + 75);
        const again = chargeAwake({
            file: deployment({ awake: awakeAt(NOW + 10_000), month: first.month }),
            from: new Date(NOW + 20_000),
            to: new Date(NOW + 21_000),
            usdPerSec: 1,
        });
        expect(again.usd).toBe(11);
        expect(again.month.usd).toBe(85 + 11);
    });

    test("takes the middle one of the measured starts", () => {
        expect(usualStartSec({ startsSec: [90, 50, 60] }, GPU_MODELS[MODEL])).toBe(60);
        expect(usualStartSec({ startsSec: [] }, GPU_MODELS[MODEL])).toBe(65);
    });
});

describe("the door to a GPU", () => {
    test("does not touch a sleeping server when it may not wake it", async () => {
        saveDeployment(deployment());
        const { made, asked } = door();
        const error = await refused(openGpu({ model: MODEL, whenAsleep: "refuse" }, made));
        expect(error.code).toBe("asleep");
        expect(error.wake?.sec).toBe(65);
        expect(error.wake?.usd).toBeCloseTo(0.14);
        expect(asked).toEqual([]);
    });

    test("says that nothing is set up", async () => {
        expect((await refused(openGpu({ model: MODEL, whenAsleep: "wake" }, door().made))).code).toBe("not-set-up");
    });

    test("does not wake when the bill of the company leaves no room", async () => {
        saveDeployment(deployment({ monthLimitUsd: 5 }));
        const { made, asked } = door([], company({ bill: 4.5 }));
        const error = await refused(openGpu({ model: MODEL, whenAsleep: "wake" }, made));
        expect(error.code).toBe("limit");
        expect(error.message).toContain("$4.50");
        expect(error.message).toContain("$5.00");
        expect(asked).toEqual([]);
    });

    test("does not send a request to an awake GPU when the limit has no room", async () => {
        saveDeployment(deployment({ awake: awakeAt(NOW), month: { id: "2027-01", usd: 29.9 } }));
        const { made, asked } = door();
        const site = await openGpu({ model: MODEL, whenAsleep: "refuse" }, made);
        expect((await refused(site.fetch("/v1/audio/speech"))).code).toBe("limit");
        expect(asked).toEqual([]);
    });

    test("wakes, measures the start and counts the money", async () => {
        saveDeployment(deployment());
        const { made, asked } = door([503, 503, 200]);
        const site = await openGpu({ model: MODEL, whenAsleep: "wake" }, made);
        const woke = readDeployment(MODEL);
        expect(woke?.startsSec).toEqual([6]);
        expect(woke?.awake).not.toBeNull();
        expect(woke?.month.usd).toBeCloseTo((5.5 + 75) * USD_PER_SEC);

        const response = await site.fetch("/v1/audio/speech", { method: "POST" });
        expect(response.status).toBe(200);
        expect(asked.at(-1)).toEqual({
            url: "https://work--genesis-zonos3-small-server.modal.direct/v1/audio/speech",
            auth: "Bearer wk-1.ws-2",
        });
        expect(readDeployment(MODEL)?.month.usd).toBeCloseTo((6 + 75) * USD_PER_SEC);
    });

    test("a start that fails ends the wait at once and is counted", async () => {
        saveDeployment(deployment());
        const { made, asked } = door([500]);
        const error = await refused(openGpu({ model: MODEL, whenAsleep: "wake" }, made));
        expect(error.code).toBe("broken");
        expect(error.message).toContain("500");
        expect(asked).toHaveLength(1);
        expect(readDeployment(MODEL)?.awake).toBeNull();
        expect(readDeployment(MODEL)?.month.usd).toBeGreaterThan(0);
    });

    test("a server that never answers is given up at the start limit", async () => {
        saveDeployment(deployment());
        const { made, asked } = door(Array.from({ length: 2000 }, () => 503));
        const error = await refused(openGpu({ model: MODEL, whenAsleep: "wake" }, made));
        expect(error.code).toBe("broken");
        expect(asked.length).toBeLessThan(400);
        expect(readDeployment(MODEL)?.startsSec).toEqual([]);
    });

    test("a request that finds it asleep again says so and pays for the start it caused", async () => {
        saveDeployment(deployment({ awake: awakeAt(NOW) }));
        const { made } = door([503]);
        const site = await openGpu({ model: MODEL, whenAsleep: "refuse" }, made);
        expect((await refused(site.fetch("/v1/audio/speech"))).code).toBe("asleep");
        expect(readDeployment(MODEL)?.awake).toBeNull();
        expect(readDeployment(MODEL)?.month.usd).toBeCloseTo(140 * USD_PER_SEC);
    });
});

describe("the state of a model", () => {
    test("is asked from the company, and wakes nothing", async () => {
        const without = await gpuState(MODEL, { companies: [company()] });
        expect(without.state).toEqual({ kind: "asleep" });
        expect(gpuStateWords(without)).toContain("asleep at Modal. It is not set up on this Mac");

        saveDeployment(deployment({ month: { id: "2027-01", usd: 1 }, program: "now" }));
        const asleep = await gpuState(MODEL, {
            accountCompany: async () => company({ bill: 3.14 }),
            now: () => new Date(NOW),
        });
        expect(gpuStateWords(asleep)).toBe(
            "zonos3-small (ZONOS3-Small): asleep at Modal. Wakes in about 65 s, about $0.14. $3.14 of $30.00 used this month."
        );

        const awake = await gpuState(MODEL, {
            accountCompany: async () => company({ state: { kind: "awake" } }),
            now: () => new Date(NOW),
        });
        expect(gpuStateWords(awake)).toContain("It sleeps by itself 60 s after the last sentence.");
    });

    test("says when the deployed program is not the one of this tool, and stays usable", async () => {
        const shown = async (more: Partial<DeploymentFile>) => {
            saveDeployment(deployment(more));
            const state = await gpuState(MODEL, { accountCompany: async () => company(), now: () => new Date(NOW) });
            return [state.state?.kind, state.outdated !== null, gpuStateWords(state).includes(OLD_PROGRAM)];
        };

        expect(await shown({ program: "before" })).toEqual(["asleep", true, true]);
        expect(await shown({})).toEqual(["asleep", true, true]);
        expect(await shown({ program: "now" })).toEqual(["asleep", false, false]);
    });

    test("hashes the program of the app of a model", () => {
        expect(createModalCompany().program(MODEL)).toMatch(/^[0-9a-f]{12}$/);
    });

    test("asks nothing of another workspace than the one of the set-up", async () => {
        saveDeployment(deployment({ place: "work/main", month: { id: "2027-01", usd: 1 } }));
        const elsewhere = await gpuState(MODEL, {
            accountCompany: async () => company({ bill: 9, place: "other/main" }),
            now: () => new Date(NOW),
        });
        expect([elsewhere.state?.kind, elsewhere.usedUsd]).toEqual(["unknown", 1]);
        expect(gpuStateWords(elsewhere)).toContain(
            'set up in "work/main" at Modal, and this Mac points at "other/main" now'
        );
    });
});

describe("Modal", () => {
    const run =
        (answers: Record<string, string>, seen: string[] = []): ModalRun =>
        async (args) => {
            seen.push(args.join(" "));
            const key = Object.keys(answers).find((prefix) => args.join(" ").startsWith(prefix));
            return key === undefined
                ? { code: 1, out: "", err: "no such command" }
                : { code: 0, out: answers[key], err: "" };
        };
    const apps = (state: string) => `[{"app_id":"ap-1","description":"genesis-zonos3-small","state":"${state}"}]`;

    test("reads the state from the apps and the containers", async () => {
        const containers = (rows: string) =>
            createModalCompany(run({ "app list": apps("deployed"), "container list": rows }));
        expect((await containers("[]").find(MODEL))?.state).toEqual({ kind: "asleep" });
        expect((await containers('[{"app_id":"ap-1","start_time":"Pending"}]').find(MODEL))?.state).toEqual({
            kind: "starting",
        });
        expect((await containers('[{"app_id":"ap-1","start_time":"2027-01-01 20:00"}]').find(MODEL))?.state).toEqual({
            kind: "awake",
        });
        expect(await createModalCompany(run({ "app list": apps("stopped") })).find(MODEL)).toBeNull();
    });

    test("names the workspace and the environment that the login points at", async () => {
        const modal = createModalCompany(
            run({
                "environment list": '[{"name":"main","active":false},{"name":"dev","active":true}]',
                "token info": "Token: ak-1\nWorkspace: work (ac-1)\nUser: alice (us-1)\n",
            })
        );
        expect(await modal.place()).toBe("work/dev");
    });

    test("adds up the bill of this model only", async () => {
        const rows =
            '[{"description":"genesis-zonos3-small","cost":"0.12"},{"description":"other","cost":"9"},{"description":"genesis-zonos3-small","cost":"3.1"}]';
        expect(await createModalCompany(run({ "billing report": rows })).billUsd(MODEL)).toBeCloseTo(3.22);
    });

    test("deploys, takes the address and makes a key that it allows", async () => {
        const seen: string[] = [];
        const modal = createModalCompany(
            run(
                {
                    "run zonos3-small.py::download": "done",
                    "deploy zonos3-small.py":
                        "Created server => https://work--genesis-zonos3-small-server.eu-west.modal.direct",
                    "environment list": '[{"name":"main","active":"True"}]',
                    "workspace proxy-tokens create": '{"Modal-Key":"wk-1","Modal-Secret":"ws-2"}',
                    "workspace proxy-tokens allow": "",
                },
                seen
            )
        );
        const made = await modal.deploy({ model: GPU_MODELS[MODEL], idleSec: 60 });
        expect(made).toEqual({
            url: "https://work--genesis-zonos3-small-server.eu-west.modal.direct",
            login: { callKey: "wk-1.ws-2" },
        });
        expect(seen.at(-1)).toBe("workspace proxy-tokens allow wk-1 main");
    });

    test("an unreadable key answer never repeats the secret", async () => {
        const modal = createModalCompany(
            run({
                "run ": "",
                "deploy ": "https://a.modal.run",
                "environment list": "[]",
                "workspace proxy-tokens create": 'ws-secret-value {"x":1}',
            })
        );
        const error = await refused(modal.deploy({ model: GPU_MODELS[MODEL], idleSec: 60 }));
        expect(error.message).not.toContain("ws-secret");
        expect(String(error.cause)).not.toContain("ws-secret");
    });
});
