import { expect, test } from "bun:test";
import { OperationBudget } from "./operation-budget";

test("the deadline ends the operation", async () => {
    const budget = new OperationBudget({ timeoutMs: 20 });
    await new Promise((resolve) => budget.signal.addEventListener("abort", resolve, { once: true }));
    expect(budget.signal.reason).toMatchObject({ name: "TimeoutError" });
    expect(() => budget.remaining()).toThrow("timed out");
});

test("time on hold does not count, and the deadline comes back afterwards", async () => {
    const budget = new OperationBudget({ timeoutMs: 60 });
    const wait = budget.hold();
    expect(() => budget.hold()).toThrow("already on hold");
    const before = budget.remaining();
    await Bun.sleep(100);
    expect(budget.signal.aborted).toBe(false);
    expect(budget.remaining()).toBe(before);
    wait.release();
    wait.release();
    expect(budget.remaining()).toBeLessThanOrEqual(60);
    expect(budget.snapshot().heldMs).toBeGreaterThanOrEqual(90);
    await new Promise((resolve) => budget.signal.addEventListener("abort", resolve, { once: true }));
    expect(() => budget.take("action")).toThrow();
});

test("the caller's signal still ends an operation on hold", () => {
    const caller = new AbortController();
    const budget = new OperationBudget({ timeoutMs: 1000, signal: caller.signal });
    budget.hold();
    caller.abort(new Error("stopped by the caller"));
    expect(budget.signal.aborted).toBe(true);
    expect(() => budget.remaining()).toThrow("stopped by the caller");
});

test("a release handle used again does not end a later hold", () => {
    const budget = new OperationBudget({ timeoutMs: 1000 });
    const first = budget.hold();
    first.release();
    const second = budget.hold();
    first.release();
    expect(() => budget.hold()).toThrow("already on hold");
    second.release();
});
