import { describe, expect, test } from "bun:test";
import type { PlannerModel } from "./live-contract";
import type { LivePlanner, PlanRequest } from "./live-planner";
import { PlannerKeeper } from "./live-planner-kept";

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
