import assert from "node:assert/strict";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { withFixture, withScratch } from "../lib/bench/fixture";
import type { QueueResult } from "../lib/computer-use/live";
import type { LivePlanner } from "../lib/computer-use/live-planner";
import { ComputerUse } from "../lib/computer-use/session";
import { setCursorFeedbackEnabled } from "../lib/runner";

/**
 * The hands of the live queue on the real native side, without a model: a script takes its place and writes at the
 * pace of one. Starts only the bench fixture, in the background.
 */
const CASES = [
    "presses",
    "strict",
    "form",
    "confirm",
    "wrong-name",
    "menu",
    "dialog",
    "late-window",
    "drag",
    "when",
    "show",
    "copy",
] as const;
const help = `Usage: bun src/control/scripts/queue-smoke.ts [--only <case>] [--runs <n>]
Cases: ${CASES.join(", ")}.
Prints one JSON line for each run. Uses no model and no account.`;
const LINE_MS = 30;

function scripted(replies: string[][]): LivePlanner {
    let turn = 0;
    return {
        async plan({ onText, signal, prompt }) {
            const start = performance.now();
            for (const line of replies[turn++] ?? ['stop "the script is over"']) {
                await Bun.sleep(LINE_MS);
                signal.throwIfAborted();
                onText(`${line}\n`);
            }

            return { firstTextMs: LINE_MS, totalMs: performance.now() - start, sentBytes: prompt.length };
        },
        close() {},
    };
}

const digits = Array.from({ length: 9 }, (_, i) => String(i + 1));
const presses = [...digits, "Clear"].map((name) => `click "${name}"`);

interface Case {
    scene: string;
    goal: string;
    replies: string[][];
    strict?: boolean;
    picture?: "always";
    check(result: QueueResult, state: unknown): void;
}
const pressed = (state: unknown) => SafeJSON.stringify(state).match(/"title":"[^"]+"/g)?.length ?? 0;
/** The step ran, and the fixture says that it worked. */
function passes(wanted: Record<string, unknown>): Case["check"] {
    return (result, state) => {
        assert.equal(result.ok, true, result.ok ? "" : result.error);
        assert.equal(result.metrics.requests, 1);
        assert.partialDeepStrictEqual(state, { state: wanted });
    };
}
const cases: Record<(typeof CASES)[number], Case> = {
    presses: {
        scene: "numbers",
        goal: "Press 1 to 9 and then Clear",
        replies: [[...presses, "done"]],
        check(result, state) {
            assert.equal(result.ok, true, result.ok ? "" : result.error);
            assert.equal(pressed(state), 10);
            assert.equal(result.metrics.requests, 1);
        },
    },
    strict: {
        scene: "numbers",
        goal: "Press 1 to 9 and then Clear",
        replies: [[...presses, "done"]],
        strict: true,
        check(result, state) {
            assert.equal(result.ok, true, result.ok ? "" : result.error);
            assert.equal(pressed(state), 10);
        },
    },
    form: {
        scene: "draft",
        goal: 'Write "anna@example.com" in To, "Friday lunch" in Subject and "Is 12:30 fine?" in Message',
        replies: [
            [
                'type "anna@example.com" in "To"',
                'type "Friday lunch" in "Subject"',
                'type "Is 12:30 fine?" in "Message"',
                'expect "Friday lunch"',
                "done",
            ],
        ],
        check(result, state) {
            assert.equal(result.ok, true, result.ok ? "" : result.error);
            for (const text of ["anna@example.com", "Friday lunch", "Is 12:30 fine?"]) {
                assert.ok(SafeJSON.stringify(state).includes(text), `missing ${text}`);
            }
        },
    },
    confirm: {
        scene: "draft",
        goal: "Send the mail",
        replies: [['click "Send"']],
        check(result, state) {
            assert.ok(!result.ok && "needs" in result && result.needs === 'Click "Send"');
            assert.ok(!SafeJSON.stringify(state).includes('"sent":true'));
        },
    },
    "wrong-name": {
        scene: "numbers",
        goal: "Press the button",
        replies: [['click "10"', 'click "1"'], ['click "10"']],
        check(result, state) {
            assert.equal(result.ok, false);
            assert.equal(result.metrics.actions, 0);
            assert.equal(pressed(state), 0);
        },
    },
    menu: {
        scene: "menu",
        goal: "Choose Duplicate in the Item menu",
        replies: [['menu "Item > Duplicate"', "done"]],
        check: passes({ chosen: ["Duplicate"] }),
    },
    dialog: {
        scene: "dialog",
        goal: "Make a new version and keep both",
        replies: [['click "New version"', 'click "Keep both"', "done"]],
        check: passes({ opened: 1, choice: "Keep both" }),
    },
    "late-window": {
        scene: "late-window",
        goal: "Open the report and mark it as read",
        replies: [['click "Open report"', 'window "Report"', 'click "Mark as read"', "done"]],
        check: passes({ opens: 1, read: 1 }),
    },
    drag: {
        scene: "drag",
        goal: "Drag the blue box into the gray tray",
        // The box and the tray are only pictures, so the script does what a model does after `look`.
        replies: [["drag point 164 540 to point 845 540", "done"]],
        picture: "always",
        check: passes({ inTray: true }),
    },
    when: {
        scene: "export",
        goal: "Export and show it in the list the moment it is ready",
        replies: [['click "Export"', 'when "Exported" click "Show in list"', "done"]],
        check(result, state) {
            passes({ exports: 1, shown: 1 })(result, state);
            assert.ok((result.steps[1].reactMs ?? 1000) < 300, `reacted in ${result.steps[1].reactMs} ms`);
        },
    },
    show: {
        scene: "settings",
        goal: "Where is dark mode?",
        replies: [['show "Dark mode"', 'answer "It is this switch"']],
        check(result, state) {
            passes({ on: [] })(result, state);
            assert.equal(result.metrics.actions, 0);
            assert.equal(result.shown?.[0]?.name, "Dark mode");
        },
    },
    copy: {
        scene: "draft",
        goal: 'Set the subject to "Friday lunch" and use the same text as the message',
        replies: [['type "Friday lunch" in "Subject"', 'copy "Subject"', 'paste in "Message"', "done"]],
        check: passes({ subject: "Friday lunch", body: "Friday lunch" }),
    },
};

function option(name: string) {
    const at = Bun.argv.indexOf(name);
    return at < 0 ? undefined : Bun.argv[at + 1];
}

if (Bun.argv.includes("--help")) {
    out.print(help);
    process.exit(0);
}

const only = option("--only");
const runs = Number(option("--runs") ?? 1);
if (only && !CASES.some((name) => name === only)) {
    throw new Error(`Unknown case ${only}.\n${help}`);
}

setCursorFeedbackEnabled(false);
let failed = 0;
for (const [name, { scene, goal, replies, strict, picture = "never", check }] of Object.entries(cases)) {
    if (only && only !== name) {
        continue;
    }
    for (let run = 1; run <= runs; run++) {
        const row = await withScratch(name, (folder) =>
            withFixture({ scene, seed: run, folder }, async ({ pid, rows }) => {
                const computer = new ComputerUse({ livePlanner: async () => scripted(replies) });
                try {
                    const live = computer.live({ app: String(pid), timeout_ms: 20_000 });
                    const result = await live.drive({
                        goal,
                        model: { kind: "session", model: "script", share_window: true },
                        picture,
                        confirm: "refuse",
                        strict,
                    });
                    assert.equal(result.pace, "queue");
                    // The fixture writes its state ten times a second.
                    await Bun.sleep(400);
                    const state = rows().findLast((entry) => entry.kind === "state");
                    let error: string | undefined;
                    try {
                        check(result as QueueResult, state);
                    } catch (problem) {
                        failed++;
                        error = problem instanceof Error ? problem.message : String(problem);
                    }
                    const { steps, rounds } = result as QueueResult;
                    const first = steps[0]?.startMs ?? 0;
                    return {
                        case: name,
                        run,
                        pass: error === undefined,
                        error,
                        stepsMs: Math.round((steps.at(-1)?.endMs ?? 0) - first),
                        firstStepBeforeReplyEnds: first < (rounds[0]?.endMs ?? 0),
                        steps: steps.map((step) => ({
                            line: step.line,
                            via: step.via,
                            findMs: Math.round(step.findMs ?? 0),
                            sendMs: Math.round(step.sendMs ?? 0),
                            ...(step.reactMs === undefined ? {} : { reactMs: Math.round(step.reactMs) }),
                            totalMs: Math.round(step.endMs - step.startMs),
                            held: step.held,
                        })),
                        timings: live.timings.map((timing) => `${timing.command} ${Math.round(timing.ms)}`),
                    };
                } finally {
                    computer.close_session();
                }
            })
        );
        out.result(row);
    }
}

process.exitCode = failed ? 1 : 0;
