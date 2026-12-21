import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { ui } from "@genesiscz/utils/cli/ui";
import { formatBytes } from "@genesiscz/utils/format";
import { cwebpInstalled } from "@genesiscz/utils/image/webp";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import type { Command } from "commander";
import { compressFrames, type FrameCompressPlanSummary, type FrameCompressResult } from "../lib/frame-compress";
import { fail, TOOL, unknownMeetingText } from "../lib/shared";

const { log } = logger.scoped("meetings-frames-cmd");

interface CompressOptions {
    all?: boolean;
    due?: boolean;
    dryRun?: boolean;
    jobs?: string;
    background?: boolean;
    json?: boolean;
}

function planLine(plan: FrameCompressPlanSummary): string {
    const frames = `${plan.frames} ${plan.frames === 1 ? "frame" : "frames"}, ${formatBytes(plan.bytes)}`;
    return plan.skip ? `${plan.meetingId}: waits (${plan.skip}), ${frames}` : `${plan.meetingId}: ${frames}`;
}

function resultLine(result: FrameCompressResult): string {
    const parts = [
        `${result.frames} frames`,
        `${formatBytes(result.bytesBefore)} to ${formatBytes(result.bytesAfter)}`,
    ];

    if (result.cloned > 0) {
        parts.push(`${result.cloned} shared with a copy`);
    }

    if (result.copied > 0) {
        parts.push(`${result.copied} copied from an identical frame`);
    }

    if (result.dropped > 0) {
        parts.push(`${result.dropped} took the picture of an earlier frame of a small change`);
    }

    if (result.over > 0) {
        parts.push(`${result.over} over the ceiling at the lowest quality`);
    }

    if (result.failed.length > 0) {
        parts.push(`${result.failed.length} not encoded`);
    }

    return `${result.meetingId}: ${parts.join(", ")}`;
}

async function compress(refs: string[], opts: CompressOptions): Promise<void> {
    const store = new MeetingStore();
    const jobs = opts.jobs === undefined ? undefined : Number(opts.jobs);

    if (jobs !== undefined && (!Number.isInteger(jobs) || jobs < 1 || jobs > 32)) {
        fail(`--jobs ${opts.jobs} is no count of cwebp runs: give 1 to 32.`);
        return;
    }

    if (refs.length === 0 && !opts.all && !opts.due) {
        fail(
            `Name the meetings, or pass --due (the meetings that are ready) or --all: ${TOOL} frames compress --due --dry-run`
        );
        return;
    }

    if (opts.all && opts.due) {
        fail("--all takes every meeting whatever its age and --due only the old enough ones: pass one of them.");
        return;
    }

    const meetings: string[] = [];

    for (const ref of refs) {
        const record = store.resolve(ref);

        if (!record) {
            fail(unknownMeetingText(store, ref));
            return;
        }

        meetings.push(record.id);
    }

    if (!opts.dryRun && !cwebpInstalled()) {
        fail("cwebp is not installed, so no frame can be encoded as WebP. Install it with: brew install webp");
        return;
    }

    try {
        const config = await new MeetingsConfigStore().read();
        const result = await withInterrupt((signal) =>
            compressFrames({
                store,
                settings: config.global.capture.frameCompression,
                ...(meetings.length > 0 ? { meetings } : {}),
                due: opts.due ?? false,
                dryRun: opts.dryRun ?? false,
                background: opts.background ?? false,
                ...(jobs !== undefined ? { jobs } : {}),
                signal,
                onMeeting: (one) => {
                    if (!opts.json && !one.skip) {
                        ui.ok(resultLine(one));
                    }
                },
            })
        );

        if (result.meetings.some((one) => one.failed.length > 0)) {
            process.exitCode = 1;
        }

        if (opts.json) {
            out.result(SafeJSON.stringify(result, null, 2));
            return;
        }

        if (result.busy !== undefined) {
            ui.warn(`Another frame pass runs on this store (pid ${result.busy}).`);
            return;
        }

        if (result.dryRun) {
            const ready = result.plans.filter((plan) => !plan.skip);

            // A meeting the reader named says why it waits, also with no frames.
            for (const plan of result.plans.filter((one) => one.frames > 0 || meetings.length > 0)) {
                ui.info(planLine(plan));
            }

            ui.ok(
                `${ready.length} of ${result.plans.length} meetings are ready: ${ready.reduce((sum, plan) => sum + plan.frames, 0)} frames, ${formatBytes(ready.reduce((sum, plan) => sum + plan.bytes, 0))}. Nothing was written.`
            );
            return;
        }

        const done = result.meetings.filter((one) => !one.skip);
        const waiting = result.meetings.filter((one) => one.skip && (one.skip !== "no-frames" || meetings.length > 0));
        ui.ok(
            `${done.reduce((sum, one) => sum + one.frames, 0)} frames of ${done.length} meetings are WebP: ${formatBytes(done.reduce((sum, one) => sum + one.bytesBefore, 0))} to ${formatBytes(done.reduce((sum, one) => sum + one.bytesAfter, 0))}`
        );

        for (const one of waiting) {
            ui.dim(`${one.meetingId}: waits (${one.skip})`);
        }

        if (result.meetings.some((one) => one.failed.length > 0)) {
            ui.warn("Some frames were not encoded and stay as they are; the log names each one.");
        }
    } catch (err) {
        log.error({ err }, "the frame pass failed");
        fail(err);
    }
}

export function registerFramesCommand(program: Command): void {
    const frames = program.command("frames").description("The kept screen frames of meetings");
    frames
        .command("compress")
        .argument("[meetings...]", "meeting ids, unique prefixes, last, or wisprflow:<id>")
        .description(
            "Encode the JPEG frames of meetings whose OCR is done as WebP aiming at capture.frameCompression.maxKb, at their own size in pixels, and remove the originals (the watcher does this by itself)"
        )
        .option("--due", "every meeting that is ready and whose capture is capture.frameCompression.afterMinutes old")
        .option("--all", "every meeting that is ready, whatever its age")
        .option("--dry-run", "list what would be encoded; write nothing")
        .option("--jobs <n>", "cwebp runs at once (default 4)")
        .option("--background", "run cwebp in background priority")
        .option("--json", "print JSON")
        .action(compress);
}
