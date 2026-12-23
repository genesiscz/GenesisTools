import { SafeJSON } from "@genesiscz/utils/json";
import type { OperationBudget } from "@genesiscz/utils/operation-budget";
import type { Drive } from "./live-contract";
import { relevant, stems } from "./live-page";
import { hideText, openRegions, openRows, secretField } from "./live-privacy";
import { asksToRepeat, goalFinishText, goalFirstClick, goalLiterals, isQuestion, riskyText } from "./live-risk";
import { chaseArguments, describePatch, type Landmark, landmarks, type Tracking, trackWindow } from "./live-tracking";
import type { ComputerElement, ComputerState, ComputerUse } from "./session";

/** Actions that one prompt offers. A model reads a short list better and faster. */
const TARGET_LIMIT = 64;

type Target =
    | { op: "press"; row: ComputerElement }
    | { op: "set"; row: ComputerElement; value: string }
    | { op: "scroll"; row: ComputerElement; direction: "up" | "down" }
    | ({ op: "point"; x: number; y: number } & Partial<Landmark>);

export type Grounded = Target & { description: string };
type Decision = Grounded | { op: "wait" | "done" | "stop" } | { op: "answer"; answer: string };

const nameOf = (row: ComputerElement) => hideText(row.label || row.identifier || row.role).slice(0, 120);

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

/** Boxes around other controls. Their title, in any script, says nothing about what a click inside them does. */
const containers = new Set(["AXApplication", "AXWindow", "AXWebArea", "AXScrollArea", "AXSplitGroup", "AXToolbar"]);

function guarded(row: ComputerElement) {
    if (!row.enabled) {
        return true;
    }

    if (containers.has(row.role) && !row.actions.some((a) => a.raw === "AXPress")) {
        return false;
    }

    return row.truncated?.includes("label") || riskyText([row.label, row.identifier].join(" "));
}

export function assertPoint(state: ComputerState, x: number, y: number) {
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
    return plan.until || plan.check || !plan.max_actions ? undefined : goalFinishText(plan.goal);
}

export interface GroundingHints {
    tracker?: Tracking;
    /** Why the model is asked again about a window that did not change. */
    note?: string;
    /** The previous answer was WAIT and nothing moved, so WAIT is no answer now. */
    withoutWait?: boolean;
    /** Actions already sent on exactly this picture. They are not offered twice. */
    tried?: ReadonlySet<string>;
}

/** The question in plain words. A small model picks a named action well and a code such as A1 almost at random. */
export interface SpokenQuestion {
    prompt: string;
    /** What the model may answer, and the code that it means. */
    answers: Record<string, string>;
}

const withoutPlace = (text: string) =>
    text.replace(/\s+/g, " ").replace(/,? at \d{1,3} \d{1,3}(?=$| \(selected\)$)/, "");

function speak(
    { goal }: Drive,
    {
        targets,
        codes,
        history,
        visible,
        note,
    }: Record<"codes" | "history" | "visible", string[]> & {
        targets: Map<string, Grounded>;
        note?: string;
    }
): SpokenQuestion {
    const short = Map.groupBy(targets, ([, { description }]) => withoutPlace(description));
    // The place tells two equal names apart. Alone it only makes the sentence longer.
    const taken = new Set<string>();
    const named = Array.from(targets, ([code, { description }]) => {
        const text = withoutPlace(description);
        const plain = short.get(text)?.length === 1 ? text : description;
        // Two controls can lie on each other. Each still needs its own words, or one code is lost.
        let name = plain;
        for (let n = 2; taken.has(name); n++) {
            name = `${plain} (${n})`;
        }
        taken.add(name);
        return [name, code];
    });
    return {
        prompt: [
            `Goal: ${goal}`,
            `Done so far: ${history.slice(-6).map(withoutPlace).join("; ") || "nothing"}`,
            visible.length ? `Text in the window: ${visible.map((text) => SafeJSON.stringify(text)).join(", ")}` : [],
            note ?? [],
            "Actions:",
            ...named.map(([text]) => `- ${text}`),
        ]
            .flat()
            .join("\n"),
        answers: Object.fromEntries([
            ...named,
            ...codes.filter((code) => !targets.has(code)).map((code) => [code, code]),
        ]),
    };
}

const parted = /[,;]|\.(?=\s|$)|(?<!\p{L})(?:and|then|pak|potom|und|dann)(?!\p{L})/iu;
/** "a" is "and" only in Czech. In English it is an article, and "Click a circle" is one part. */
const czechParts = /[,;]|\.(?=\s|$)|(?<!\p{L})(?:and|then|a|pak|potom|und|dann)(?!\p{L})/iu;
const czech = /[ěščřžůťďň]|(?<!\p{L})(?:klikni|klepni|klikej|klepej|stiskni)(?!\p{L})/iu;

/**
 * True when every part of the goal had its action and the goal does not name this one. A small model never says
 * that it is finished: after "Click the circle" it clicks the square.
 */
export function isPastGoal(goal: string, history: string[], description: string) {
    if (asksToRepeat(goal)) {
        return false;
    }
    const literals = goal.match(/["„“”][^"„“”]*["“”]/gu)?.length ?? 0;
    const parts = goal
        .replace(/["„“”][^"„“”]*["“”]/gu, "x")
        // A dot inside a name such as report.pdf ends nothing.
        .split(czech.test(goal) ? czechParts : parted)
        .filter((part) => /[\p{L}\d]/u.test(part)).length;
    if (history.length < Math.max(parts, literals)) {
        return false;
    }
    const wanted = stems(goal);
    const name = withoutPlace(description).replace(/^(?:Click text|Clicked|Click|Set|Scroll) /, "");
    return !stems(name).some((word) => wanted.some((stem) => stem.startsWith(word) || word.startsWith(stem)));
}

export async function groundWindow(
    state: ComputerState,
    bytes: Uint8Array,
    plan: Drive,
    history: string[],
    { tracker, note, withoutWait = false, tried }: GroundingHints = {}
) {
    if (plan.max_actions === 0 || isQuestion(plan.goal)) {
        return {
            prompt: plan.goal,
            codes: ["ANSWER"],
            offered: 0,
            spoken: undefined,
            exact: undefined,
            tracked: undefined,
            track: () => undefined,
            chase: () => undefined,
            movable: false,
            decode(text: string): Decision {
                const answer = /^ANSWER ([^\r\n]{1,1500})$/.exec(text.trim());
                if (!answer) {
                    throw new Error("Read-only visual questions cannot dispatch commands");
                }
                return { op: "answer", answer: answer[1] };
            },
        };
    }
    const found: Grounded[] = [];
    const literals = goalLiterals(plan.goal);
    function add(target: Grounded) {
        if (!tried?.has(target.description)) {
            found.push(target);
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
        // A person fills a password or a PIN field, never a model.
        if (["AXTextField", "AXTextArea", "AXComboBox"].includes(row.role) && !secretField(row)) {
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
        for (const region of openRegions(state)) {
            // Two dots are what the reader makes of two circles. A name has a letter or a digit.
            if (
                region.element_ref ||
                riskyText(region.text) ||
                region.confidence < 0.7 ||
                !/[\p{L}\p{N}]/u.test(region.text)
            ) {
                continue;
            }
            const { x, y, width, height } = region.source;
            add({
                op: "point",
                x: (x + width / 2) / state.screenshot.width,
                y: (y + height / 2) / state.screenshot.height,
                description: `Click text ${hideText(region.text).slice(0, 100)}`,
            });
        }
        if (!found.length) {
            const objects = await landmarks(bytes, state.screenshot);
            for (const { x, y, patch, size } of objects) {
                const horizontal = x < 1 / 3 ? "left" : x < 2 / 3 ? "center" : "right";
                const vertical = y < 1 / 3 ? "top" : y < 2 / 3 ? "middle" : "bottom";
                add({
                    op: "point",
                    x,
                    y,
                    patch,
                    size,
                    description: `Click ${describePatch(patch)}, ${vertical} ${horizontal}, at ${position(x, y)}`,
                });
            }
        }
    }
    const targets = new Map(
        relevant(found, plan.goal, TARGET_LIMIT, ({ description }) => description).map((target, index) => [
            `A${index + 1}`,
            target,
        ])
    );
    const visible = statusText({ ...state, elements: openRows(state.elements) })
        .slice(0, 20)
        .map((text) => hideText(text).slice(0, 100));
    const prompt = SafeJSON.stringify({
        goal: plan.goal,
        previous: history.slice(-6),
        visibleText: visible,
        actions: Object.fromEntries(Array.from(targets, ([id, t]) => [id, t.description])),
        pointing: plan.allow_points,
        ...(note ? { note } : {}),
    });
    function decode(text: string): Decision {
        const command = text.trim();
        if (command === "WAIT" && !withoutWait) {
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
    /** How to follow the object of this answer, when it moved while the answer was on its way. */
    function chase(answer: string | Grounded) {
        const target = typeof answer === "string" ? targets.get(answer.trim()) : answer;
        if (target?.op !== "point" || !target.patch || !target.size) {
            return undefined;
        }
        const look = chaseArguments({ patch: target.patch, size: target.size });
        return look && { target, look };
    }
    const codes = [...targets.keys(), "DONE", ...(withoutWait ? [] : ["WAIT"]), "STOP"];
    if (plan.allow_points) {
        codes.push("POINT");
    }
    const spoken = speak(plan, { targets, codes, history, visible, note });
    // An explicit first command with a unique, visible button needs no
    // visual interpretation. Later actions still depend on the resulting UI.
    const literal = history.length || !plan.max_actions ? undefined : goalFirstClick(plan.goal);
    const matches = literal
        ? state.elements.filter(
              (row) =>
                  row.visible !== false && row.role === "AXButton" && row.label.toLowerCase() === literal.toLowerCase()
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
    /** Every target is an object without a name, so a change of the pixels alone can be one that moves. */
    const movable = targets.size > 0 && Array.from(targets.values()).every((t) => t.op === "point" && t.patch);
    return { prompt, decode, chase, movable, codes, offered: targets.size, spoken, exact, tracked, track };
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
