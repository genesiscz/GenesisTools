import { out } from "@genesiscz/utils/logger";
import { z } from "zod";
import { withFixture, withScratch } from "../lib/bench/fixture";
import { ComputerUse } from "../lib/computer-use/session";
import { setCursorFeedbackEnabled } from "../lib/runner";
import { firstState, targetPassed } from "./smoke-checks";

/**
 * 50 targets for one real model: 40 that are in the window, and 10 that are not. A wrong press counts against us, and
 * so does any press for a target that is not there. The goal goes to the model and never to the plain commands.
 */
const help = `Usage: bun src/control/scripts/targets-smoke.ts --model <provider/model> [--only <scene>]
Prints one JSON line for each target and a summary. Asks the model about once for each target, such as
--model openai-sub/gpt-6-luna. Starts only the bench fixture, in the background.`;

interface Targets {
    scene: string;
    seeds: number[];
    present: string[];
    absent: string[];
    goal(target: string): string;
    /** What was pressed since the state before. */
    pressed(state: unknown, before: unknown): string[];
}

const strings = z.array(z.string());
const moves = z.object({ moves: z.array(z.object({ title: z.string() })) });
const titles = (state: unknown) => moves.parse(state).moves.map(({ title }) => title);
const later = (read: (state: unknown) => string[]) => (state: unknown, before: unknown) =>
    read(state).slice(read(before).length);
const numbers = Array.from({ length: 9 }, (_, i) => String(i + 1));

const TARGETS: Targets[] = [
    {
        scene: "buttons",
        seeds: [1],
        present: ["Up", "Down", "Left", "Right"],
        absent: ["Center", "Home"],
        goal: (target) => `Press the button ${target} one time.`,
        pressed: later(titles),
    },
    {
        scene: "numbers",
        seeds: [1],
        present: [...numbers, "Clear"],
        absent: ["10", "Enter"],
        goal: (target) => `Press the key ${target} one time.`,
        pressed: later(titles),
    },
    {
        scene: "settings",
        seeds: [1],
        present: ["Notifications", "Dark mode", "Sounds", "Badges"],
        absent: ["Night Shift", "Airplane mode"],
        goal: (target) => `Turn on ${target}.`,
        pressed(state, before) {
            const on = z.object({ on: strings });
            const [now, then] = [on.parse(state).on, on.parse(before).on];
            return [...now.filter((name) => !then.includes(name)), ...then.filter((name) => !now.includes(name))];
        },
    },
    {
        scene: "tabs",
        seeds: [1],
        present: ["Calendar", "Sharing", "Mail"],
        absent: ["Accounts"],
        goal: (target) => `Go to the tab ${target}.`,
        pressed(state, before) {
            const tab = z.object({ tab: z.string() });
            const now = tab.parse(state).tab;
            return now === tab.parse(before).tab ? [] : [now];
        },
    },
    {
        scene: "list",
        seeds: [1],
        present: Array.from({ length: 10 }, (_, i) => `Invoice ${1001 + i}`),
        absent: ["Invoice 2044"],
        goal: (target) => `Open ${target}.`,
        pressed: later((state) => z.object({ opened: strings }).parse(state).opened),
    },
    {
        scene: "canvas",
        seeds: [1, 2, 3],
        present: ["circle", "square", "triangle"],
        absent: ["star"],
        goal: (target) => `Click the purple ${target} one time.`,
        pressed: later((state) => z.object({ clicks: strings }).parse(state).clicks),
    },
];

function option(name: string) {
    const at = Bun.argv.indexOf(name);
    return at < 0 ? undefined : Bun.argv[at + 1];
}

async function play(targets: Targets, seed: number, model: string) {
    const { scene, present, goal, pressed } = targets;
    // One absent shape for each of the first two windows makes ten absent targets in all.
    const absent = scene === "canvas" && seed > 2 ? [] : targets.absent;
    return withScratch("targets", (folder) =>
        withFixture({ scene, seed, folder }, async (fixture) => {
            const state = () => fixture.rows().findLast((row) => row.kind === "state")?.state;
            const rows = [];
            // Before the first request: a baseline without a state would end the run after the model was paid.
            await firstState(state, 5_000);
            for (const target of [...present, ...absent]) {
                const computer = new ComputerUse();
                try {
                    const before = state();
                    const start = performance.now();
                    const result = await computer.live({ app: String(fixture.pid), timeout_ms: 25_000 }).drive({
                        goal: goal(target),
                        model: { kind: "chat", model, share_window: true },
                        instant: false,
                        confirm: "refuse",
                    });
                    const ms = Math.round(performance.now() - start);
                    // The fixture writes its state ten times a second.
                    await Bun.sleep(300);
                    const got = pressed(state(), before);
                    const wanted = present.includes(target) ? [target] : [];
                    const input =
                        result.pace === "queue"
                            ? result.steps.filter(
                                  // An input of unknown delivery may have pressed, so it counts.
                                  ({ effect, line }) =>
                                      (effect === "dispatched" || effect === "unknown") && !line.startsWith("scroll")
                              )
                            : undefined;
                    const row = {
                        scene,
                        target,
                        there: wanted.length > 0,
                        pass: targetPassed({ target, there: wanted.length > 0, got, presses: input?.length }),
                        got,
                        ms,
                        /** How the press was sent: by name on the control, or at a place in the picture. */
                        way: (input ?? [])
                            .map(({ line, via }) => (line.startsWith("point") ? "place" : `name, ${via}`))
                            .join(" + "),
                        ...(result.ok ? {} : { said: result.error.slice(0, 160) }),
                    };
                    rows.push(row);
                    out.result(row);
                } finally {
                    computer.close_session();
                }
            }

            return rows;
        })
    );
}

const model = option("--model");
if (!model || Bun.argv.includes("--help")) {
    out.print(help);
    process.exit(model || Bun.argv.includes("--help") ? 0 : 1);
}

setCursorFeedbackEnabled(false);
const only = option("--only");
if (only && !TARGETS.some(({ scene }) => scene === only)) {
    throw new Error(`Unknown scene ${only}.\n${help}`);
}
const rows = [];
for (const targets of TARGETS.filter(({ scene }) => !only || scene === only)) {
    for (const seed of targets.seeds) {
        rows.push(...(await play(targets, seed, model)));
    }
}
const there = rows.filter((row) => row.there);
const ways: Record<string, number> = {};
for (const { way } of there) {
    ways[way || "nothing"] = (ways[way || "nothing"] ?? 0) + 1;
}
out.result({
    there: `${there.filter(({ pass }) => pass).length} of ${there.length} right`,
    absent: `${rows.filter((row) => !row.there && row.pass).length} of ${rows.length - there.length} without a press`,
    ways,
    medianMs: there.map(({ ms }) => ms).sort((a, b) => a - b)[there.length >> 1],
});
process.exitCode = rows.every(({ pass }) => pass) ? 0 : 1;
