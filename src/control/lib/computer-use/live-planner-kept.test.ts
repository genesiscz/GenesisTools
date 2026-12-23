import { describe, expect, test } from "bun:test";
import { withTimeout } from "@genesiscz/utils/async";
import type { PlannerModel } from "./live-contract";
import type { LivePlanner, PlanRequest } from "./live-planner";
import { PlannerKeeper } from "./live-planner-kept";
import { SecondRequestPlanner } from "./live-planner-late";

const model: PlannerModel = { kind: "session", model: "openai-sub/test", share_window: true };

function fake(plan: (request: PlanRequest) => void = () => {}) {
    const made: Array<{ prepared: number; closed: number; usable: boolean }> = [];
    const open = async (): Promise<LivePlanner> => {
        const record = { prepared: 0, closed: 0, usable: true };
        made.push(record);
        return {
            get usable() {
                return record.usable;
            },
            async prepare() {
                record.prepared++;
            },
            async plan(request) {
                plan(request);
                return { totalMs: 1, sentBytes: 1 };
            },
            close() {
                record.closed++;
            },
        };
    };
    return { made, open };
}

const request = (extra: Partial<PlanRequest> = {}): PlanRequest => ({
    prompt: "GOAL",
    signal: new AbortController().signal,
    timeoutMs: 1000,
    onText() {},
    ...extra,
});

async function run(keeper: PlannerKeeper, extra?: Partial<PlanRequest>) {
    const planner = await keeper.lease(model);
    try {
        await planner.prepare?.({ signal: new AbortController().signal, timeoutMs: 1000 });
        await planner.plan(request(extra));
    } finally {
        planner.close();
    }
}

describe("PlannerKeeper", () => {
    test("runs share the planner that was opened before the first one", async () => {
        const { made, open } = fake();
        const keeper = new PlannerKeeper(open);
        keeper.warm(model);
        await run(keeper);
        await run(keeper);
        expect(made).toEqual([{ prepared: 1, closed: 0, usable: true }]);
        keeper.close();
        expect(made[0].closed).toBe(1);
    });

    test("a planner that failed or stopped is replaced, and one that the run cancelled is not", async () => {
        let fail = true;
        const { made, open } = fake(({ onText }) => {
            if (fail) {
                throw new Error("The planner's session is full.");
            }
            onText("click");
        });
        const keeper = new PlannerKeeper(open);
        await expect(run(keeper)).rejects.toThrow("full");
        fail = false;
        await run(keeper);
        expect(made).toHaveLength(2);
        const onText = () => {
            throw new Error("the step does not fit");
        };
        await expect(run(keeper, { onText })).rejects.toThrow("does not fit");
        await run(keeper);
        expect(made).toHaveLength(2);
        made[1].usable = false;
        await run(keeper);
        expect(made).toHaveLength(3);
        keeper.close();
    });

    test("a new conversation takes over before the old one is full", async () => {
        const { made, open } = fake();
        const keeper = new PlannerKeeper(open);
        for (let i = 0; i < 21; i++) {
            await run(keeper);
        }
        expect(made.map(({ closed }) => closed)).toEqual([1, 0]);
        keeper.close();
    });

    test("a model that is not allowed refuses the run, and a planner that opens after the end is closed", async () => {
        const refused = new PlannerKeeper(async () => {
            throw new Error("Paid accounts are off");
        });
        refused.warm(model);
        await expect(refused.lease(model)).rejects.toThrow("Paid accounts are off");
        const { made, open } = fake();
        const keeper = new PlannerKeeper(open);
        keeper.warm(model);
        keeper.close();
        await Bun.sleep(0);
        expect(made).toEqual([{ prepared: 0, closed: 1, usable: true }]);
    });
});

describe("SecondRequestPlanner", () => {
    const LATE = 20;

    /** Writes `text` after `afterMs`, or stays silent until it is cancelled. */
    function writer(text: string, afterMs: number) {
        const calls: PlanRequest[] = [];
        const planner: LivePlanner = {
            async plan(asked) {
                calls.push(asked);
                await new Promise<void>((resolve, reject) => {
                    const timer = Number.isFinite(afterMs) ? setTimeout(resolve, afterMs) : undefined;
                    asked.signal.addEventListener("abort", () => {
                        clearTimeout(timer);
                        reject(asked.signal.reason);
                    });
                });

                if (text === "fail") {
                    throw new Error(`failed after ${afterMs}`);
                }

                asked.onText(text);
                return { totalMs: 1, sentBytes: 1 };
            },
            close() {},
        };
        return { planner, calls };
    }

    async function ask(first: LivePlanner, second: LivePlanner, extra: Partial<PlanRequest> = {}) {
        const read: string[] = [];
        const planner = new SecondRequestPlanner(first, second, LATE);
        const receipt = await planner.plan(request({ onText: (chunk) => read.push(chunk), ...extra }));
        return { read, receipt };
    }

    test("a silent request is asked again, and only the one that writes is read", async () => {
        const first = writer("first", Number.POSITIVE_INFINITY);
        const second = writer("second", 1);
        const { read, receipt } = await ask(first.planner, second.planner);
        expect(read).toEqual(["second"]);
        expect(receipt.secondRequest).toBe(true);
        expect(receipt.firstTextMs).toBeGreaterThanOrEqual(LATE - 2);
        expect(first.calls[0].signal.aborted).toBe(true);
        expect(second.calls[0].prompt).toBe("GOAL");
    });

    test("a request that writes in time is the only one", async () => {
        const second = writer("second", 1);
        const { read, receipt } = await ask(writer("first", 1).planner, second.planner);
        expect(read).toEqual(["first"]);
        expect(receipt).not.toHaveProperty("secondRequest");
        await Bun.sleep(LATE * 2);
        expect(second.calls).toHaveLength(0);
    });

    test("the first request still counts when it writes before the second one", async () => {
        const second = writer("second", 5_000);
        const { read } = await ask(writer("first", LATE * 2).planner, second.planner);
        expect(read).toEqual(["first"]);
        expect(second.calls[0].signal.aborted).toBe(true);
    });

    test("a cancel ends a second request that still waits for its planner to open", async () => {
        const second = writer("second", 1);
        const stuck: LivePlanner = { ...second.planner, prepare: () => new Promise<void>(() => {}) };
        const planner = new SecondRequestPlanner(writer("first", Number.POSITIVE_INFINITY).planner, stuck, LATE);
        await planner.prepare({ signal: new AbortController().signal, timeoutMs: 1000 });
        const stop = new AbortController();
        setTimeout(() => stop.abort(new Error("the user stopped it")), LATE * 3);
        const planned = planner.plan(request({ signal: stop.signal }));
        await expect(withTimeout(planned, 1000, new Error("still waiting"))).rejects.toThrow("the user stopped it");
    });

    test("a failure of both is the failure of the first, and a cancel ends both", async () => {
        const failed = ask(writer("fail", LATE * 2).planner, writer("fail", 1).planner);
        await expect(failed).rejects.toThrow(`failed after ${LATE * 2}`);

        const first = writer("first", Number.POSITIVE_INFINITY);
        const second = writer("second", Number.POSITIVE_INFINITY);
        const stop = new AbortController();
        setTimeout(() => stop.abort(new Error("the user stopped it")), LATE * 2);
        await expect(ask(first.planner, second.planner, { signal: stop.signal })).rejects.toThrow(
            "the user stopped it"
        );
        expect([first, second].every(({ calls }) => calls[0].signal.aborted)).toBe(true);
    });
});
