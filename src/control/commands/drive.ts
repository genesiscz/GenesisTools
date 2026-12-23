import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { ui } from "@genesiscz/utils/cli/ui";
import { out } from "@genesiscz/utils/logger";
import { type Command, InvalidArgumentError } from "commander";
import type { DriveResult } from "../lib/bench/executors/live-drive";
import type { DriveModel } from "../lib/computer-use/live-contract";

interface DriveFlags {
    app: string;
    window?: number;
    model: string;
    warm?: boolean;
    shareWindow?: boolean;
    apps?: string[];
    picture: "auto" | "always" | "never";
    confirm: "ask" | "refuse";
    compose?: boolean;
    instant: boolean;
    timeout: number;
    dryRun?: boolean;
    savePicture?: string;
    guide?: string;
    json?: boolean;
}

export function wholeNumber(value: string) {
    const number = Number(value);
    if (!Number.isInteger(number) || number < 1) {
        throw new InvalidArgumentError("a whole number above 0");
    }

    return number;
}

export const CONFIRMS = ["ask", "refuse"] as const;
const PICTURES = ["auto", "always", "never"] as const;

export function modelFor({
    model,
    warm,
    shareWindow,
    compose,
}: Pick<DriveFlags, "model" | "warm" | "shareWindow" | "compose">): DriveModel {
    if (model === "apple") {
        // Only a list of steps can carry text of its own, so the flag would do nothing and say nothing.
        if (compose) {
            throw new Error("--compose needs a model that writes a list of steps. apple types only what you say.");
        }

        return { kind: "apple" };
    }
    if (!shareWindow) {
        throw new Error(
            `${model} runs on another computer and reads the names and texts of this window, and sometimes a picture. Add --share-window to allow it, or --dry-run to see what it would get.`
        );
    }

    return { kind: warm ? "session" : "chat", model, share_window: true };
}

function describe(result: DriveResult) {
    if (result.pace === "step") {
        return result.trace.flatMap(({ op, target, elapsedMs }) =>
            op ? [`${op}${target ? ` ${target}` : ""}, ${Math.round(elapsedMs ?? 0)} ms`] : []
        );
    }
    if (result.pace === "instant") {
        return result.steps.map(({ step, endMs }) => `${step.op}, without a model, ${Math.round(endMs)} ms`);
    }

    return result.steps.map((step) => {
        const time = `${Math.round(step.startMs)} to ${Math.round(step.endMs)} ms`;
        return step.held ? `${step.line}: not done, ${step.held}` : `${step.line}: ${time}`;
    });
}

async function preview(goal: string, flags: DriveFlags) {
    const { ComputerUse } = await import("../lib/computer-use/session");
    const computer = new ComputerUse();
    try {
        const live = computer.live({ app: flags.app, window_id: flags.window, timeout_ms: flags.timeout * 1000 });
        const seen = await live.preview(goal, { picture: flags.savePicture !== undefined, apps: flags.apps });
        const path = seen.picture && flags.savePicture ? resolve(flags.savePicture) : undefined;
        if (path && seen.picture) {
            writeFileSync(path, seen.picture);
        }
        if (flags.json) {
            out.result({ ...seen, picture: path });
            return;
        }
        out.println(seen.prompt);
        ui.info(`${seen.prompt.length} characters. Nothing was sent, and nothing was pressed.`);
        if (path) {
            ui.info(`Picture with ${seen.hidden} places blacked out: ${path}`);
        }
        if (seen.refused) {
            ui.warn(seen.refused);
        }
    } finally {
        computer.close_session();
    }
}

async function drive(goal: string, flags: DriveFlags) {
    if (flags.dryRun) {
        return preview(goal, flags);
    }
    const model = modelFor(flags);
    const [{ ComputerUse }, { nativeStatus }, { filePlanMemory }] = await Promise.all([
        import("../lib/computer-use/session"),
        import("../lib/computer-use/live-status"),
        import("../lib/computer-use/live-memory"),
    ]);
    const computer = new ComputerUse({ liveStatus: nativeStatus, liveMemory: filePlanMemory() });
    try {
        const live = computer.live({ app: flags.app, window_id: flags.window, timeout_ms: flags.timeout * 1000 });
        const queue = { picture: flags.picture, compose: flags.compose, apps: flags.apps };
        const guide = flags.guide === undefined ? undefined : resolve(flags.guide);
        const result = await withInterrupt(
            (signal) =>
                live.drive(
                    {
                        goal,
                        model,
                        guide,
                        instant: flags.instant,
                        confirm: flags.confirm,
                        // A plain command enters an app of --apps also without a model that writes a list.
                        ...(model.kind === "apple" ? { apps: flags.apps } : queue),
                    },
                    signal
                ),
            { handleTermination: true }
        );
        process.exitCode = result.ok ? 0 : 1;
        if (flags.json) {
            const { state, ...rest } = { state: undefined, ...result };
            out.result({ ...rest, window: state?.window.title });
            return;
        }
        for (const line of describe(result)) {
            ui.dim(line);
        }
        if (!result.ok) {
            ui.err(result.error);
            if ("needs" in result && result.needs) {
                ui.info(`It waits for a yes: ${result.needs}`);
            }
            return;
        }
        if ("answer" in result && result.answer) {
            out.println(result.answer);
        }
        if ("guide" in result && result.guide) {
            if ("error" in result.guide) {
                ui.warn(`The guide was not written: ${result.guide.error}`);
            } else {
                ui.info(`Guide: ${result.guide.file}`);
            }
        }
        const proof = result.status === "verified" ? "checked" : "reported, not checked";
        ui.ok(`Done (${proof}): ${result.metrics.actions} actions, ${result.metrics.requests} model calls.`);
    } finally {
        computer.close_session();
    }
}

export function registerDriveCommand(program: Command): void {
    program
        .command("drive")
        .description(
            "Do a task in one app from a sentence, in the background. One plain command (scroll down, next tab, click Save, a menu item, in English or Czech) needs no model. A step whose label reads as risky asks on screen first."
        )
        .argument("<goal>", 'what to do, as in: "Export the sheet as Q4"')
        .requiredOption("--app <name>", "app name, bundle id or process id")
        .option("--window <id>", "window id, when the app has several (a wrong one prints the list)", wholeNumber)
        .option("--model <id>", "apple (on this Mac), or provider/model, such as openai-sub/gpt-6-luna", "apple")
        .option("--share-window", "allow a model outside this Mac to read this window")
        .option("--warm", "keep one conversation for the whole run (ChatGPT subscriptions)")
        .option("--apps <names>", "other apps the run may go to, separated by commas", (value) =>
            value
                .split(",")
                .map((app) => app.trim())
                .filter(Boolean)
        )
        .option(
            "--picture [when]",
            "when the model gets a picture and not only names and texts: auto, always or never (default: auto)"
        )
        .option("--confirm [how]", "before a step whose label reads as risky: ask or refuse (default: ask)")
        .option("--compose", "allow typed text that is not in the goal")
        .option(
            "--guide <folder>",
            "write the steps with marked pictures as guide.md into a new folder (not for apple)"
        )
        .option("--no-instant", "ask the model also for a plain command, and for a goal that it did before")
        .option("--timeout <seconds>", "end the run after this time", wholeNumber, 60)
        .option("--dry-run", "print what a model would get, and do nothing")
        .option("--save-picture <file>", "with --dry-run: save the picture with its secrets blacked out")
        .option("--json", "print the whole result")
        .action(async (goal: string, flags: DriveFlags) => {
            const command = { tool: "tools control", subcommand: ["drive"] };
            const picture = await pickEnumFlag({
                ...command,
                flag: "--picture",
                given: flags.picture,
                values: PICTURES,
                fallback: "auto",
            });
            if (picture === null) {
                return;
            }

            const confirm = await pickEnumFlag({
                ...command,
                flag: "--confirm",
                given: flags.confirm,
                values: CONFIRMS,
                fallback: "ask",
            });
            if (confirm === null) {
                return;
            }

            if (flags.savePicture && !flags.dryRun) {
                throw new Error("--save-picture works with --dry-run.");
            }
            await drive(goal, { ...flags, picture, confirm });
        });
}
