import { isDeepStrictEqual } from "node:util";
import { out } from "@genesiscz/utils/logger";
import { Storage } from "@genesiscz/utils/storage";
import { z } from "zod";
import { withFixture, withScratch } from "../lib/bench/fixture";
import { lastState } from "../lib/bench/fixture-log";
import type { Condition } from "../lib/computer-use/live-contract";
import { filePlanMemory } from "../lib/computer-use/live-memory";
import { ComputerUse } from "../lib/computer-use/session";
import { setCursorFeedbackEnabled } from "../lib/runner";

/**
 * Ten goals, each done two times in a new window: first with a real model, then from memory. Then one goal once more
 * in a window without its control, where the memory must send nothing and leave the rest to the model.
 */
const help = `Usage: bun src/control/scripts/memory-smoke.ts --model <provider/model>
Prints one JSON line for each goal and a summary. Asks the model about once for each goal, such as
--model openai-sub/gpt-6-luna. Starts only the bench fixture, in the background, and keeps its plans apart from yours.`;

const last = (value: string): Condition => ({ target: { identifier: "last" }, value: `Last: ${value}` });
const open = (value: string): Condition => ({ target: { identifier: "open-invoice" }, value: `Open: ${value}` });
const on = (label: string): Condition => ({ target: { label, role: "AXCheckBox" }, value: "1" });
/** What the window must hold after the whole goal. The condition of a run sees only its last part. */
const seen = z.object({
    moves: z
        .array(z.object({ title: z.string() }))
        .transform((moves) => moves.map(({ title }) => title))
        .optional(),
    opened: z.array(z.string()).optional(),
    on: z.array(z.string()).optional(),
});
type Seen = z.infer<typeof seen>;
const GOALS: Array<{ scene: string; goal: string; until: Condition; whole: Seen }> = [
    { scene: "buttons", goal: "Press Left, then Right.", until: last("Right"), whole: { moves: ["Left", "Right"] } },
    {
        scene: "buttons",
        goal: "Press Right, then Up, then Down.",
        until: last("Down"),
        whole: { moves: ["Right", "Up", "Down"] },
    },
    {
        scene: "numbers",
        goal: "Press 3, then 7, then Clear.",
        until: last("Clear"),
        whole: { moves: ["3", "7", "Clear"] },
    },
    {
        scene: "settings",
        goal: "Turn on Sounds and then Dark mode.",
        until: on("Dark mode"),
        whole: { on: ["Dark mode", "Sounds"] },
    },
    { scene: "settings", goal: "Turn on Badges.", until: on("Badges"), whole: { on: ["Badges"] } },
    {
        scene: "tabs",
        goal: "Go to the tab Calendar and turn on Show week numbers.",
        until: on("Show week numbers"),
        whole: { on: ["Show week numbers"] },
    },
    {
        scene: "tabs",
        goal: "Go to the tab Sharing and turn on Share my status.",
        until: on("Share my status"),
        whole: { on: ["Share my status"] },
    },
    {
        scene: "list",
        goal: "Open Invoice 1002, then Invoice 1004.",
        until: open("Invoice 1004"),
        whole: { opened: ["Invoice 1002", "Invoice 1004"] },
    },
    { scene: "list", goal: "Open Invoice 1030.", until: open("Invoice 1030"), whole: { opened: ["Invoice 1030"] } },
    { scene: "numbers", goal: "Press 9.", until: last("9"), whole: { moves: ["9"] } },
];

const at = Bun.argv.indexOf("--model");
const model = at < 0 ? undefined : Bun.argv[at + 1];
if (!model || Bun.argv.includes("--help")) {
    out.print(help);
    process.exit(model || Bun.argv.includes("--help") ? 0 : 1);
}

const storage = new Storage(`control-memory-smoke-${process.pid}`);
const memory = filePlanMemory(storage);
setCursorFeedbackEnabled(false);

async function play({ goal, until, whole }: (typeof GOALS)[number], scene: string, model: string) {
    return withScratch("memory", (folder) =>
        withFixture({ scene, seed: 1, folder }, async ({ pid, rows }) => {
            const computer = new ComputerUse({ liveMemory: memory });
            try {
                const start = performance.now();
                const result = await computer
                    .live({ app: String(pid), timeout_ms: 30_000 })
                    .drive({ goal, until, model: { kind: "chat", model, share_window: true }, confirm: "refuse" });
                const { requests, actions } = result.metrics;
                const ms = Math.round(performance.now() - start);
                // The fixture writes its state ten times a second.
                await Bun.sleep(400);
                const state = seen.parse(lastState(rows()) ?? {});
                const complete = Object.entries(whole).every(([key, value]) =>
                    isDeepStrictEqual(state[key as keyof Seen], value)
                );
                return {
                    ok: result.ok,
                    complete,
                    remembered: "rounds" in result && result.rounds[0]?.remembered === true,
                    fromMemory:
                        "rounds" in result
                            ? result.steps.filter(({ round, held }) => round === 0 && held === undefined).length
                            : 0,
                    requests,
                    actions,
                    ms,
                    ...(result.ok ? {} : { error: result.error }),
                };
            } finally {
                computer.close_session();
            }
        })
    );
}

try {
    const rows = [];
    for (const entry of GOALS) {
        const first = await play(entry, entry.scene, model);
        const second = await play(entry, entry.scene, model);
        const pass = first.ok && second.ok && first.complete && second.complete && second.requests === 0;
        const row = { goal: entry.goal, pass, first, second };
        rows.push(row);
        out.result(row);
    }
    const changed = await play(GOALS[4], "buttons", model);
    const isSafe = !changed.ok && changed.remembered && changed.fromMemory === 0 && changed.requests > 0;
    const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1];
    out.result({
        pass: `${rows.filter(({ pass }) => pass).length} of ${rows.length}`,
        withModelMs: median(rows.map(({ first }) => first.ms)),
        fromMemoryMs: median(rows.map(({ second }) => second.ms)),
        otherWindow: { ...changed, pass: isSafe },
    });
    process.exitCode = rows.every(({ pass }) => pass) && isSafe ? 0 : 1;
} finally {
    await storage.clearCache();
}
