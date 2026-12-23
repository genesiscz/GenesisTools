import type { Change, Drive } from "./live-contract";
import { CHANGED_SINCE, Halt, Hands, type HandsDriver, type StepReceipt, switchedOn } from "./live-hands";
import { findControl } from "./live-page";

export interface UndoRow {
    change: Change;
    /**
     * `back`: the old state is there again, checked. `kept`: nothing was sent. `unknown`: input was or may have been
     * sent, and the old state is not confirmed. `reason` says why for the last two.
     */
    state: "back" | "kept" | "unknown";
    reason?: string;
}

const plan: Drive = {
    goal: "Take back the last changes",
    model: { kind: "session", model: "none", share_window: true },
    allow_command: false,
    max_actions: 50,
    allow_points: false,
    strict: true,
    compose: true,
    confirm: "ask",
    takeover: "resume",
    picture: "never",
    apps: [],
    earlier: [],
    instant: false,
};

/**
 * Runs the changes of a drive backwards. A change goes back only while the window still shows what the drive left
 * there: a value that somebody changed since then belongs to that person.
 */
export async function undoChanges(changes: Change[], driver: HandsDriver) {
    const hands = new Hands(plan, { ...driver, satisfied: () => false });
    const rows: UndoRow[] = [];
    let error: string | undefined;
    await hands.observe();

    const wasSent = ({ effect }: StepReceipt) => effect === "dispatched" || effect === "unknown";

    async function back(change: Change, receipt: StepReceipt): Promise<Omit<UndoRow, "change">> {
        if (change.kind === "other") {
            return { state: "kept", reason: "This step has no safe opposite." };
        }
        if (change.where) {
            return {
                state: "kept",
                reason: `This was in another window: ${change.where}. Undo works in the first one.`,
            };
        }
        const target = { name: change.name, nth: change.nth };
        const look = async () => {
            const found = findControl(await hands.observe(), target, {
                fits: (control) => (change.kind === "text" ? control.editable : switchedOn(control) !== undefined),
            });
            if (!("control" in found)) {
                return { problem: found.problem };
            }
            return { value: change.kind === "text" ? hands.whole(found.control) : switchedOn(found.control) };
        };
        const now = await look();
        if ("problem" in now) {
            return { state: "kept", reason: now.problem };
        }
        if (now.value === change.before) {
            return { state: "back", reason: "It was already back." };
        }
        if (change.kind === "text" && now.value !== change.after) {
            return { state: "kept", reason: CHANGED_SINCE };
        }

        hands.show();
        await hands.run(
            change.kind === "text" ? { op: "type", text: change.before, target } : { op: "click", target },
            receipt,
            change.kind === "text" ? { text: change.after } : { was: !change.before }
        );
        const after = await look();
        if ("value" in after && after.value === change.before) {
            return { state: "back" };
        }

        return { state: wasSent(receipt) ? "unknown" : "kept", reason: "The control did not take the old state." };
    }

    for (const change of changes.toReversed()) {
        const receipt: StepReceipt = { effect: "none" };
        try {
            rows.push({ change, ...(await back(change, receipt)) });
        } catch (problem) {
            const reason = problem instanceof Error ? problem.message : "Undo failed";
            rows.push({ change, state: wasSent(receipt) ? "unknown" : "kept", reason });
            if (!(problem instanceof Halt && problem.kind === "hold")) {
                error = reason;
                break;
            }
        }
    }

    // A run that broke off names every change it did not reach.
    for (const change of changes.toReversed().slice(rows.length)) {
        rows.push({ change, state: "kept", reason: "The undo stopped before this change." });
    }

    return {
        ok: rows.every((row) => row.state === "back"),
        ...(error ? { error } : {}),
        rows,
        state: hands.page.state,
        metrics: driver.budget.snapshot(),
    };
}
