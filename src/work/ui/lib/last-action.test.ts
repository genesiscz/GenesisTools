import { describe, expect, test } from "bun:test";
import type { WorkCallRecord } from "@app/work/ui/lib/api";
import { lastActionOf } from "@app/work/ui/lib/last-action";

function call(over: Partial<WorkCallRecord>): WorkCallRecord {
    return { method: "finish", refs: ["w_a1b2c3d4"], ms: 61.4, ok: true, write: true, request: "", ...over };
}

describe("the status bar's last action", () => {
    test("a finished call names the verb, the whole ref and the time", () => {
        expect(lastActionOf(call({}))).toEqual({ ok: true, text: "Finished w_a1b2c3d4 · 61 ms" });
        expect(lastActionOf(call({ refs: ["w_a", "w_b"], ms: 1234 }))?.text).toBe("Finished 2 items · 1.2 s");
    });

    test("a refused call names what was not saved and keeps the store's reason", () => {
        const reason = "No item w_nothing. Use an id (w_…, h_…) or <handoff>:<slot>.";
        expect(lastActionOf(call({ method: "claim", ok: false, reason }))).toEqual({
            ok: false,
            text: "Not saved: claim w_a1b2c3d4",
            reason,
        });
    });

    test("a call that saves nothing says what did not happen", () => {
        const text = (method: string, ok: boolean) => lastActionOf(call({ method, ok }))?.text;
        expect(text("startAgent", false)).toBe("Not started: an agent on w_a1b2c3d4");
        expect(text("startAgent", true)).toBe("Started an agent on w_a1b2c3d4 · 61 ms");
        expect(text("reply", false)).toBe("Not sent: the answer of w_a1b2c3d4");
        expect(text("reminderWrite", true)).toBe("Wrote a reminder about w_a1b2c3d4 · 61 ms");
        expect(text("reopen", false)).toBe("Not saved: reopen w_a1b2c3d4");
    });

    test('a lost write does not say "Not saved" twice', () => {
        const reason = "Not saved: the dashboard server cannot be reached.";
        expect(lastActionOf(call({ ok: false, reason }))?.reason).toBe("The dashboard server cannot be reached.");
    });

    test("a read, a dry run and a settings save are no action", () => {
        expect(lastActionOf(call({ method: "show", write: false }))).toBeUndefined();
        expect(lastActionOf(call({ method: "uiSet", refs: [] }))).toBeUndefined();
    });
});
