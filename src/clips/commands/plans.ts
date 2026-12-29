import { suggestEnumFlag } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import type { Command } from "commander";
import { CLIP_PLATFORMS } from "../lib/channels";
import { LIVE_POSTING } from "../lib/publishers/deps";
import { postDue } from "../lib/publishers/hand-over";
import { changePlan } from "../lib/publishers/plan-run";
import { listPosts, type PostRecord } from "../lib/publishers/post-record";
import { clipsServiceDir, launchClipsService } from "../lib/service/service";
import { refuseWithoutPerson } from "./post";
import { allLines, parseTime, recordLines } from "./post-lines";

const PLAN_STATES: ReadonlyArray<PostRecord["state"]> = ["planned", "late", "scheduled"];

async function change(clipId: string, platform: string, at: string | null): Promise<PostRecord | null> {
    const known = CLIP_PLATFORMS.find((item) => item === platform);

    if (!known) {
        out.log.error(suggestEnumFlag("tools clips", "--platform", [...CLIP_PLATFORMS]));
        process.exitCode = 1;
        return null;
    }

    if (refuseWithoutPerson(at === null ? "Cancelling a planned post" : "Moving a planned post")) {
        return null;
    }

    const sure = await p.confirm({
        message:
            at === null
                ? `Cancel the planned post of ${clipId} on ${known}?`
                : `Move the post of ${clipId} on ${known} to ${new Date(at).toLocaleString("en-GB")}?`,
        initialValue: false,
    });

    if (!sure) {
        return null;
    }

    return withInterrupt((signal) => changePlan(LIVE_POSTING, { clipId, platform: known, at, signal }), {
        handleTermination: true,
    });
}

export function registerPlanCommands(program: Command): void {
    const show = async (record: PostRecord | null) => {
        if (record) {
            out.println((await recordLines(record)).join("\n"));
        }
    };
    const plans = program
        .command("plans")
        .description("the posts that wait for their time (reads saved data only)")
        .option("--json", "print as JSON")
        .action(async (flags: { json?: boolean }) => {
            const waiting = listPosts().filter((post) => PLAN_STATES.includes(post.state));

            if (flags.json || isQuietOutput("text")) {
                out.result(waiting);
                return;
            }

            out.println(waiting.length > 0 ? (await allLines(waiting)).join("\n") : "Nothing is planned");
        });

    plans
        .command("cancel <clip>")
        .description("take a planned post out before it goes out")
        .requiredOption("--platform <platform>", "the site")
        .action(async (clipId: string, flags: { platform: string }) => {
            await show(await change(clipId, flags.platform, null));
        });

    plans
        .command("move <clip>")
        .description("a new time for a post that the site keeps (YouTube); else run post again with --at")
        .requiredOption("--platform <platform>", "the site")
        .requiredOption("--at <time>", 'as "2026-12-29 18:00"')
        .action(async (clipId: string, flags: { platform: string; at: string }) => {
            await show(await change(clipId, flags.platform, parseTime(flags.at)));
        });

    program
        .command("post-due", { hidden: true })
        .description(`post what a person approved and whose time came (${toolCommand("daemon")} runs it)`)
        .action(async () => {
            const service = {
                dir: clipsServiceDir(),
                start: async () => (await launchClipsService()).status !== "failed",
            };
            const touched = await withInterrupt((signal) => postDue(LIVE_POSTING, service, signal), {
                handleTermination: true,
            });
            for (const record of touched) {
                await show(record);
            }

            if (touched.some((record) => ["late", "failed", "unknown"].includes(record.state))) {
                // tools daemon tells the person about a failed run.
                process.exitCode = 1;
            }
        });
}
