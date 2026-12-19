import { SafeJSON } from "@genesiscz/utils/json";
import type { OperationBudget } from "@genesiscz/utils/operation-budget";
import type { Drive } from "./live-contract";
import { landmarks, type Patch, type Tracking, trackWindow } from "./live-tracking";
import type { ComputerElement, ComputerState, ComputerUse } from "./session";

type Target =
    | { op: "press"; row: ComputerElement }
    | { op: "set"; row: ComputerElement; value: string }
    | { op: "scroll"; row: ComputerElement; direction: "up" | "down" }
    | { op: "point"; x: number; y: number; patch?: Patch };

export type Grounded = Target & { description: string };
type Decision = Grounded | { op: "wait" | "done" | "stop" } | { op: "answer"; answer: string };

// A backstop for common high-impact controls. Titles are not a security boundary.
// Only use autonomous input on windows whose contents and actions you trust.
const sensitive =
    /\b(send|submit|publish|post|buy|order|pay|purchase|delete|erase|remove|confirm|authorize|allow|install|quit|close|password|passcode|sign in|log in)\b/i;
const nameOf = (row: ComputerElement) => (row.label || row.identifier || row.role).slice(0, 120);

function position(x: number, y: number) {
    return [Math.floor(x * 1000), Math.floor(y * 1000)].join(" ");
}

function center(row: ComputerElement, { window }: ComputerState) {
    const b = row.bounds;
    if (!b || b.width <= 0 || b.height <= 0) {
        return undefined;
    }
    const x = (b.x + b.width / 2 - window.x) / window.width;
    const y = (b.y + b.height / 2 - window.y) / window.height;
    return x >= 0 && x < 1 && y >= 0 && y < 1 ? { x, y } : undefined;
}

function guarded(row: ComputerElement) {
    return !row.enabled || row.truncated?.includes("label") || sensitive.test([row.label, row.identifier].join(" "));
}

function assertPoint(state: ComputerState, x: number, y: number) {
    if (!(x >= 0 && x < 1 && y >= 0 && y < 1)) {
        throw new Error("Point outside the current window");
    }
    const px = state.window.x + x * state.window.width;
    const py = state.window.y + y * state.window.height;
    if (
        state.elements.some((row) => {
            const b = row.bounds;
            return (
                row.visible !== false &&
                b &&
                guarded(row) &&
                px >= b.x &&
                px < b.x + b.width &&
                py >= b.y &&
                py < b.y + b.height
            );
        })
    ) {
        throw new Error("Point overlaps a restricted or disabled control");
    }
}

export function statusText(state: ComputerState) {
    return state.elements.flatMap((row) => {
        if (row.role !== "AXStaticText" || row.visible === false || !center(row, state) || row.truncated?.length) {
            return [];
        }
        const text = typeof row.value === "string" ? row.value : row.label;
        return text ? [text] : [];
    });
}

export function finishText(plan: Drive) {
    if (plan.until || !plan.max_actions) {
        return undefined;
    }
    const match =
        /(?:^|[.!?]\s+)(?:finish|stop) when (?:"([^"\r\n]{1,120})"|([\p{L}\d][\p{L}\d -]{0,79})) (?:appears|is visible)\.?$/iu.exec(
            plan.goal
        );
    return match?.[1] ?? match?.[2];
}

export async function groundWindow(
    state: ComputerState,
    bytes: Uint8Array,
    plan: Drive,
    history: string[],
    tracker?: Tracking
) {
    if (
        plan.max_actions === 0 ||
        /^(what|which|where|why|who|how many|how much|is|are|does)\b/i.test(plan.goal) ||
        plan.goal.endsWith("?")
    ) {
        return {
            prompt: plan.goal,
            codes: ["ANSWER"],
            exact: undefined,
            tracked: undefined,
            track: () => undefined,
            decode(text: string): Decision {
                const answer = /^ANSWER ([^\r\n]{1,1500})$/.exec(text.trim());
                if (!answer) {
                    throw new Error("Read-only visual questions cannot dispatch commands");
                }
                return { op: "answer", answer: answer[1] };
            },
        };
    }
    const targets = new Map<string, Grounded>();
    const literals = Array.from(plan.goal.matchAll(/"([^"\r\n]{1,256})"/g), (match) => match[1]).slice(0, 4);
    function add(target: Grounded) {
        if (targets.size < 64) {
            targets.set(`A${targets.size + 1}`, target);
        }
    }

    for (const row of state.elements) {
        const point = center(row, state);
        if (!point || row.visible === false || guarded(row)) {
            continue;
        }
        const label = `${nameOf(row)} at ${position(point.x, point.y)}`;
        if (row.actions.some((a) => a.raw === "AXPress")) {
            add({ op: "press", row, description: `Click ${label}${row.selected ? " (selected)" : ""}` });
        }
        if (["AXTextField", "AXTextArea", "AXComboBox"].includes(row.role)) {
            for (const value of literals) {
                if (value !== row.value) {
                    add({ op: "set", row, value, description: `Set ${label} to ${SafeJSON.stringify(value)}` });
                }
            }
        }
        if (row.role === "AXScrollArea") {
            for (const direction of ["up", "down"] as const) {
                add({ op: "scroll", row, direction, description: `Scroll ${label} ${direction}` });
            }
        }
    }

    if (plan.allow_points && state.screenshot) {
        for (const region of state.visual?.regions ?? []) {
            if (region.element_ref || sensitive.test(region.text) || region.confidence < 0.7) {
                continue;
            }
            const { x, y, width, height } = region.source;
            add({
                op: "point",
                x: (x + width / 2) / state.screenshot.width,
                y: (y + height / 2) / state.screenshot.height,
                description: `Click text ${region.text.slice(0, 100)}`,
            });
        }
        if (!targets.size) {
            const objects = await landmarks(bytes, state.screenshot);
            for (const { x, y, patch } of objects) {
                const horizontal = x < 1 / 3 ? "left" : x < 2 / 3 ? "center" : "right";
                const vertical = y < 1 / 3 ? "top" : y < 2 / 3 ? "middle" : "bottom";
                add({
                    op: "point",
                    x,
                    y,
                    patch,
                    description: `Click ${vertical} ${horizontal} object at ${position(x, y)}`,
                });
            }
        }
    }
    const prompt = SafeJSON.stringify({
        goal: plan.goal,
        previous: history.slice(-6),
        visibleText: statusText(state)
            .slice(0, 20)
            .map((text) => text.slice(0, 100)),
        actions: Object.fromEntries(Array.from(targets, ([id, t]) => [id, t.description])),
        pointing: plan.allow_points,
    });
    function decode(text: string): Decision {
        const command = text.trim();
        if (command === "WAIT") {
            return { op: "wait" };
        }
        if (command === "STOP") {
            return { op: "stop" };
        }
        if (command === "DONE") {
            return { op: "done" };
        }
        if (/^ANSWER [^\r\n]{1,1500}$/.test(command)) {
            return { op: "answer", answer: command.slice(7) };
        }
        let target = targets.get(command);
        const point = /^POINT (\d{1,3}) (\d{1,3})$/.exec(command);
        if (plan.allow_points && point) {
            target = {
                op: "point",
                x: Number(point[1]) / 1000,
                y: Number(point[2]) / 1000,
                description: `Clicked ${point[1]} ${point[2]}`,
            };
        }
        if (!target) {
            throw new Error("Invalid visual command. No action admitted.");
        }
        if (target.op === "point") {
            assertPoint(state, target.x, target.y);
        }
        return target;
    }
    const codes = [...targets.keys(), "DONE", "WAIT", "STOP"];
    if (plan.allow_points) {
        codes.push("POINT");
    }
    // An explicit first command with a unique, visible button needs no
    // visual interpretation. Later actions still depend on the resulting UI.
    const literal =
        !history.length && plan.max_actions > 0
            ? /^(?:click|press|tap) ([\p{L}\d -]{1,80}?)(?:,? then (?:click|press|tap|keep clicking|keep tapping|repeatedly click) [\p{L}\d -]{1,80})?\.?$/iu.exec(
                  plan.goal
              )
            : null;
    const matches = literal
        ? state.elements.filter(
              (row) =>
                  row.visible !== false &&
                  row.role === "AXButton" &&
                  row.label.toLowerCase() === literal[1].toLowerCase()
          )
        : [];
    const exact =
        matches.length === 1
            ? Array.from(targets.values()).find((t) => t.op === "press" && t.row === matches[0])
            : undefined;
    const { tracked, track } = trackWindow(state, plan, targets, tracker);
    if (tracked?.op === "point") {
        assertPoint(state, tracked.x, tracked.y);
    }
    return { prompt, decode, codes, exact, tracked, track };
}

export function dispatchVisual(target: Grounded, state: ComputerState, computer: ComputerUse, budget: OperationBudget) {
    const common = {
        app: state.app,
        window_id: state.window.id,
        revision: state.revision,
        signal: budget.signal,
        timeout_ms: budget.remaining(),
    };
    switch (target.op) {
        case "press":
            return computer.click({ ...common, element_ref: target.row.ref, background: true });
        case "set":
            return computer.set_value({ ...common, element_ref: target.row.ref, value: target.value });
        case "scroll":
            return computer.scroll({ ...common, element_ref: target.row.ref, direction: target.direction, seconds: 0 });
        case "point": {
            if (!state.screenshot) {
                throw new Error("Visual click requires a screenshot");
            }
            return computer.click({
                ...common,
                x: target.x * state.screenshot.width,
                y: target.y * state.screenshot.height,
                coordinate_space: "image",
                background: true,
            });
        }
    }
}
