import type { OperationBudget } from "@genesiscz/utils/operation-budget";
import type { Condition, LiveStep } from "./live-contract";
import type { ComputerElement, ComputerState, ComputerUse } from "./session";

type ElementStep = Exclude<LiveStep, { op: "wait" | "click_ocr" }>;
type Route = "ax" | "window" | "checkbox" | "tab" | "adjust" | "standard";
type Context = { state: ComputerState; row: ComputerElement; computer: ComputerUse; budget: OperationBudget };
type Receipt = Awaited<ReturnType<ComputerUse["click"]>>;

interface NativeAction {
    route: Route;
    expect: Condition;
    send?: () => Promise<Receipt>;
}
type Adapters = {
    [K in ElementStep["op"]]: (step: Extract<ElementStep, { op: K }>, ctx: Context) => NativeAction;
};

function target({ state, row, budget }: Context) {
    return {
        app: state.app,
        element_ref: row.ref,
        window_id: state.window.id,
        signal: budget.signal,
        timeout_ms: budget.remaining(),
    };
}
function requireAction(row: ComputerElement, action: string) {
    if (!row.actions.some((a) => a.raw === action)) {
        throw new Error(`The observed ${row.role} does not expose ${action}`);
    }
}

function insideTabGroup(state: ComputerState, row: ComputerElement) {
    let depth = row.depth;
    for (let i = state.elements.indexOf(row) - 1; i >= 0 && depth > 0; i--) {
        const ancestor = state.elements[i];
        if (ancestor.depth >= depth) {
            continue;
        }
        if (ancestor.role === "AXTabGroup") {
            return true;
        }
        depth = ancestor.depth;
    }
    return false;
}

function binaryValue(row: ComputerElement, checked: boolean) {
    if (row.value === "0" || row.value === "1") {
        return checked ? "1" : "0";
    }
    if (row.value === 0 || row.value === 1) {
        return checked ? 1 : 0;
    }
    if (typeof row.value === "boolean") {
        return checked;
    }
    throw new Error("Cannot toggle an unreadable or mixed control");
}

// Stateful controls use perform on the observed snapshot. A concurrent value
// change must invalidate the operation rather than rebind a toggle by name.
function nativeAction(ctx: Context, route: Route, action: string, expect: Condition): NativeAction {
    requireAction(ctx.row, action);
    return { route, expect, send: () => ctx.computer.perform_secondary_action({ ...target(ctx), action }) };
}

const adapters: Adapters = {
    click(step, ctx) {
        const { row, state } = ctx;
        if (step.delivery) {
            requireAction(row, "AXPress");
        }
        if (step.delivery === "window") {
            if (
                row.role !== "AXButton" ||
                !row.identifier ||
                !row.bounds ||
                row.bounds.width <= 0 ||
                row.bounds.height <= 0 ||
                state.elements.some((element) => element.role === "AXWebArea")
            ) {
                throw new Error("Window delivery requires a visible, identified native button outside web content");
            }
            return {
                route: "window",
                expect: step.expect,
                send: () => ctx.computer.click({ ...target(ctx), physical: true, background: true }),
            };
        }
        return {
            route: row.actions.some((a) => a.raw === "AXPress") ? "ax" : "standard",
            expect: step.expect,
            send: () => ctx.computer.click({ ...target(ctx), background: true }),
        };
    },
    set_checked(step, ctx) {
        if (!["AXCheckBox", "AXSwitch"].includes(ctx.row.role)) {
            throw new Error("Expected a checkbox or switch");
        }
        const value = binaryValue(ctx.row, step.checked);
        const expect = { target: step.target, value };
        return ctx.row.value === value
            ? { route: "checkbox", expect }
            : nativeAction(ctx, "checkbox", "AXPress", expect);
    },
    select_tab(step, ctx) {
        const { row, state } = ctx;
        if (!["AXRadioButton", "AXTabButton"].includes(row.role) || !insideTabGroup(state, row)) {
            throw new Error("Expected a tab in an AXTabGroup");
        }
        const expect =
            row.selected === undefined
                ? { target: step.target, value: binaryValue(row, true) }
                : { target: step.target, selected: true };
        const selected = row.selected ?? row.value === expect.value;
        return selected ? { route: "tab", expect } : nativeAction(ctx, "tab", "AXPress", expect);
    },
    adjust(step, ctx) {
        if (
            !["AXSlider", "AXIncrementor"].includes(ctx.row.role) ||
            typeof ctx.row.value !== "string" ||
            ctx.row.truncated?.includes("value")
        ) {
            throw new Error("Expected a readable slider or stepper");
        }
        const expect = { target: step.target, value: step.value };
        if (ctx.row.value === step.value) {
            return { route: "adjust", expect };
        }
        return nativeAction(ctx, "adjust", step.direction === "increment" ? "AXIncrement" : "AXDecrement", expect);
    },
    focus: (step, ctx) => ({ route: "standard", expect: step.expect, send: () => ctx.computer.focus(target(ctx)) }),
    set: (step, ctx) => ({
        route: "standard",
        expect: step.expect,
        send: () => ctx.computer.set_value({ ...target(ctx), value: step.value }),
    }),
    paste: (step, ctx) => ({
        route: "standard",
        expect: step.expect,
        send: () => ctx.computer.paste({ ...target(ctx), text: step.text }),
    }),
    type: (step, ctx) => ({
        route: "standard",
        expect: step.expect,
        send: () => ctx.computer.type_text({ ...target(ctx), text: step.text }),
    }),
    key: (step, ctx) => ({
        route: "standard",
        expect: step.expect,
        send: () => ctx.computer.press_key({ ...target(ctx), key: step.key, activate: false }),
    }),
    scroll: (step, ctx) => ({
        route: "standard",
        expect: step.expect,
        send: () => ctx.computer.scroll({ ...target(ctx), direction: step.direction, seconds: 0 }),
    }),
};

export function nativeStep<K extends ElementStep["op"]>(op: K, step: Extract<ElementStep, { op: K }>, ctx: Context) {
    return adapters[op](step, ctx);
}
