import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCanvas } from "@genesiscz/utils/image/canvas";
import { OperationBudget } from "@genesiscz/utils/operation-budget";
import { LiveBridge } from "./live-bridge";
import { readDrive, type StepPlan } from "./live-contract";
import { type Driver, driveWindow } from "./live-drive";
import type { VisionAdapter } from "./live-vision";
import type { ComputerElement, ComputerState } from "./session";
import { ComputerUse } from "./session";

type Reply = Awaited<ReturnType<VisionAdapter["next"]>>["command"];
interface Asked {
    codes: string[];
    prompt: string;
    pixels: string;
}

/** A window with one row of buttons. `press` says how the application reacts. Nothing native runs. */
function world(options: {
    buttons: string[];
    answer: (asked: Asked, turn: number) => Reply;
    press?: (label: string, app: { buttons: string[]; repaint: () => void }) => void;
    repaints?: number;
    timeoutMs?: number;
    /** The real picture of the window. Without it a picture is only its number. */
    draw?: () => Uint8Array;
    click?: (at: { x: number; y: number }, app: { repaint: () => void }) => void;
    frames?: boolean;
    /** The pixels differ at every look. The value says where the object is when the native side looks for it. */
    chase?: (look: string[], app: { repaint: () => void }) => { x: number; y: number } | undefined;
}) {
    const app = { buttons: options.buttons, repaint: () => void pixels++ };
    let pixels = 1;
    let observed = 0;
    let sequence = 0;
    let repaints = options.repaints ?? 0;
    const asked: Asked[] = [];
    const pressed: string[] = [];
    let closes = 0;
    const computer = new ComputerUse({ native: { run: async () => ({ ok: false }) } });
    function state(): ComputerState {
        const elements = app.buttons.map(
            (label, index): ComputerElement => ({
                ref: label,
                index,
                depth: 1,
                role: "AXButton",
                label,
                enabled: true,
                focused: false,
                visible: true,
                actions: [{ raw: "AXPress", name: "press" }],
                bounds: { x: 10, y: 10 + index * 20, width: 50, height: 10 },
            })
        );
        return {
            app: "Fixture",
            revision: String(pixels),
            pid: 1,
            window: { id: 1, title: "Fixture", x: 0, y: 0, width: 1000, height: 1000 },
            scope: "window",
            document: null,
            text: "",
            elements,
            page: { offset: 0, limit: 50, total: elements.length, nextOffset: null },
            screenshot: {
                url: "file:///fixture.png",
                width: 100,
                height: 100,
                coordinateSpace: "image",
                scaleX: 1,
                scaleY: 1,
            },
            observedAt: "2026-12-22T00:00:00.000Z",
        };
    }

    computer.read_image = async () => options.draw?.() ?? new TextEncoder().encode(String(pixels));
    computer.click = async (input) => {
        const label = "element_ref" in input ? String(input.element_ref) : "";
        pressed.push(label);
        options.press?.(label, app);
        if ("x" in input && input.x !== undefined && input.y !== undefined) {
            options.click?.({ x: input.x, y: input.y }, app);
        }
        return {
            ok: true,
            action: { native: "press", effect: "dispatched" },
            verification: { status: "unverified" },
            error: undefined,
            state: state(),
            refusal: undefined,
            clipboardRestore: undefined,
            recovery: undefined,
            note: undefined,
            effectNote: undefined,
            windowBoundsAfter: undefined,
        };
    };
    const bridge = new LiveBridge("Fixture", {
        async request({ input }) {
            const [op, value] = Array.isArray(input.args) ? input.args : [];
            if (op === "wake") {
                if (repaints > 0) {
                    repaints--;
                    pixels++;
                    return { ok: true, sequence: ++sequence };
                }
                await Bun.sleep(Math.min(5, Number(value)));
                return { ok: true, sequence };
            }
            if (op === "watch") {
                await Bun.sleep(1);
            }
            if (op === "chase" && Array.isArray(input.args)) {
                const place = options.chase?.(input.args, app);
                return place
                    ? { ok: true, dispatchState: "dispatched", ...place }
                    : { ok: false, dispatchState: "not_started", refusal: "tap_changed", error: "the object is gone" };
            }
            if (options.chase) {
                pixels++;
                return { ok: true, current: false, changed: "pixels" };
            }
            return { ok: true, current: observed === pixels };
        },
        close() {},
    });
    const driver: Driver = {
        computer,
        bridge,
        budget: new OperationBudget({ timeoutMs: options.timeoutMs ?? 2000 }),
        model: {
            async next({ codes, prompt, frame }) {
                const question = { codes, prompt, pixels: new TextDecoder().decode(frame.bytes) };
                asked.push(question);
                return { command: options.answer(question, asked.length) };
            },
            close: () => void closes++,
        },
        read: async () => {
            observed = pixels;
            return state();
        },
        accept: (next) => next,
        satisfied: (next) => next.elements.some((row) => row.label === "Finished"),
        startFrames: async () => options.frames ?? true,
        patience: { waitMs: 30, actionMs: 60 },
    };
    return { driver, asked, pressed, app, closes: () => closes };
}

const until = { target: { label: "Finished" } };
const plan = readDrive({ goal: "Finish the wizard", until, allow_points: false }) as StepPlan;

test("a wrong WAIT on a still window asks again, without WAIT and with the reason", async () => {
    const w = world({
        buttons: ["Next"],
        answer: (asked) => (asked.codes.includes("WAIT") ? "WAIT" : "A1"),
        press: (_, app) => {
            app.buttons = ["Finished"];
            app.repaint();
        },
    });
    const result = await driveWindow(plan, w.driver);
    expect(result).toMatchObject({ ok: true, status: "verified" });
    expect(w.asked.map((a) => a.codes.includes("WAIT"))).toEqual([true, false]);
    expect(w.asked[1].prompt).toContain("It is not loading");
    expect(w.pressed).toEqual(["Next"]);
});

test("a slow app gets the whole time budget, and the same button is never pressed twice for it", async () => {
    const w = world({
        buttons: ["Next", "Help"],
        answer: (asked) => {
            const next = /"(A\d+)":"Click Next/.exec(asked.prompt)?.[1];
            return next ?? (asked.codes.includes("WAIT") ? "WAIT" : "STOP");
        },
        press: (_, app) => {
            setTimeout(() => {
                app.buttons = ["Finished"];
                app.repaint();
            }, 400);
        },
    });
    const result = await driveWindow(plan, w.driver);
    expect(result).toMatchObject({ ok: true, status: "verified", completed: 1 });
    expect(w.pressed).toEqual(["Next"]);
    expect(w.asked.length).toBeGreaterThan(1);
    expect(w.asked.at(-1)?.prompt).not.toMatch(/"A\d+":"Click Next/);
});

test("a window with nothing to press yet is watched until something comes, when the caller said what ends it", async () => {
    const appears = () => {
        const w = world({
            buttons: [],
            answer: (asked) => (asked.prompt.includes('"A1"') ? "A1" : "STOP"),
            press: (_, app) => {
                app.buttons = ["Finished"];
                app.repaint();
            },
        });
        setTimeout(() => {
            w.app.buttons = ["Next"];
            w.app.repaint();
        }, 100);
        return w;
    };
    const w = appears();
    expect(await driveWindow(plan, w.driver)).toMatchObject({ ok: true, status: "verified", completed: 1 });
    expect(w.pressed).toEqual(["Next"]);
    const open = readDrive({ goal: "Finish the wizard", allow_points: false }) as StepPlan;
    expect(await driveWindow(open, appears().driver)).toMatchObject({
        ok: false,
        error: expect.stringContaining("no step"),
    });
});

test("a check outside the window is asked again while the window stays as it is", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-drive-check-"));
    const saved = join(dir, "saved");
    const w = world({ buttons: [], answer: () => "STOP", timeoutMs: 3000 });
    setTimeout(() => writeFileSync(saved, "yes"), 100);
    const checked = readDrive({
        goal: "Save it",
        until: { kind: "file", path: saved },
        allow_points: false,
    }) as StepPlan;
    try {
        expect(await driveWindow(checked, w.driver)).toMatchObject({ ok: true, verifiedBy: "check" });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("the model studies the picture after a repaint, not the one that is already old", async () => {
    const w = world({
        buttons: ["Next"],
        repaints: 3,
        answer: () => "A1",
        press: (_, app) => {
            app.buttons = ["Finished"];
            app.repaint();
        },
    });
    const result = await driveWindow(plan, w.driver);
    expect(result).toMatchObject({ ok: true, metrics: { requests: 1 } });
    expect(w.asked.map((a) => a.pixels)).toEqual(["4"]);
    expect(result.trace.filter((t) => t.stale)).toEqual([]);
    expect(w.closes()).toBe(1);
});

test("a window without a frame stream is worked in all the same", async () => {
    const w = world({
        buttons: ["Next"],
        frames: false,
        answer: () => "A1",
        press: (_, app) => {
            setTimeout(() => {
                app.buttons = ["Finished"];
                app.repaint();
            }, 20);
        },
    });
    expect(await driveWindow(plan, w.driver)).toMatchObject({ ok: true, status: "verified", completed: 1 });
    expect(w.pressed).toEqual(["Next"]);
});

test("a dot that goes away and comes back elsewhere is found once by the model and then by its look", async () => {
    const { createCanvas } = await loadCanvas();
    const places = [
        [30, 30],
        [70.4, 60.6],
        [25.5, 75.3],
        [60, 20],
    ];
    let hits = 0;
    let shown = true;
    const w = world({
        buttons: [],
        answer: () => "A1",
        draw: () => {
            const canvas = createCanvas(100, 100);
            const context = canvas.getContext("2d");
            context.fillStyle = "white";
            context.fillRect(0, 0, 100, 100);
            if (shown) {
                context.fillStyle = "purple";
                context.beginPath();
                context.arc(places[hits][0], places[hits][1], 8, 0, Math.PI * 2);
                context.fill();
            }
            return canvas.toBuffer("image/png");
        },
        click: (at, app) => {
            if (Math.hypot(at.x - places[hits][0], at.y - places[hits][1]) > 8) {
                return;
            }
            hits++;
            shown = false;
            app.repaint();
            setTimeout(() => {
                shown = hits < places.length;
                if (!shown) {
                    w.app.buttons = ["Finished"];
                }
                app.repaint();
            }, 40);
        },
    });
    const dots = readDrive({ goal: "Keep clicking the dot", until, allow_points: true }) as StepPlan;
    const result = await driveWindow(dots, w.driver);
    expect(result).toMatchObject({ ok: true, status: "verified", completed: 4 });
    expect(w.asked.length).toBe(1);
});

test("an object that never stands still is followed by its look, and the model finds it only once", async () => {
    const { createCanvas } = await loadCanvas();
    const looks: string[][] = [];
    const missed = new Set([2]);
    let hits = 0;
    let at = 20;
    const w = world({
        buttons: [],
        answer: () => "A1",
        draw: () => {
            const canvas = createCanvas(100, 100);
            const context = canvas.getContext("2d");
            context.fillStyle = "white";
            context.fillRect(0, 0, 100, 100);
            at = at > 70 ? 20 : at + 9;
            context.fillStyle = "purple";
            context.beginPath();
            context.arc(at, 50, 8, 0, Math.PI * 2);
            context.fill();
            return canvas.toBuffer("image/png");
        },
        chase: (look) => {
            looks.push(look);
            if (missed.has(looks.length)) {
                return undefined;
            }
            hits++;
            if (hits === 3) {
                w.app.buttons = ["Finished"];
            }
            return { x: at / 100, y: 0.5 };
        },
        timeoutMs: 6000,
    });
    const dots = readDrive({ goal: "Keep clicking the dot", until, allow_points: true }) as StepPlan;
    expect(await driveWindow(dots, w.driver)).toMatchObject({ ok: true, status: "verified", completed: 3 });
    expect(w.asked.length).toBe(1);
    // The place comes from the native side, so no click goes to a place of an old picture.
    expect(w.pressed).toEqual([]);
    expect(looks[0]).toEqual([
        "chase",
        "300",
        "--color",
        expect.stringMatching(/^1[23]\d,\d+,1[23]\d$/),
        "--size",
        "0.16,0.16",
    ]);
});
