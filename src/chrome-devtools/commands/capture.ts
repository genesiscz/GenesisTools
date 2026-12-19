/** snap: the whole page as one image, with its lazy content loaded first. */

import { imageFormatOf } from "@genesiscz/utils/image/stack";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import { cdpLikeOf } from "../lib/cdp-like-adapter.ts";
import { captureFullPage, type FullPageImage } from "../lib/full-page.ts";
import { artifactPath } from "../lib/platform.ts";
import { type SettleResult, settlePage } from "../lib/settle.ts";
import { attachTab, positiveNumber, suggest, withPage } from "./shared.ts";

interface SnapOptions {
    port?: string;
    match?: string;
    timeout: string;
    step?: string;
    maxHeight?: string;
    json?: boolean;
}

function plural(count: number, word: string): string {
    return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** The line under the path: size, segments, images that did not load, and why the image may be short. */
export function snapLine(image: FullPageImage, settle: SettleResult, timeoutMs: number): string {
    const parts = [
        `${image.width} x ${image.height} px`,
        plural(image.segments, "segment"),
        `${settle.notLoaded} of ${settle.images} images not loaded`,
    ];
    if (settle.timedOut) {
        parts.push(`the scroll pass stopped at its ${timeoutMs} ms timeout`);
    }

    if (image.cutAt !== undefined) {
        parts.push(`cut at ${image.cutAt} px by --max-height`);
    }

    return parts.join(", ");
}

export function registerCapture(program: Command): void {
    withPage(program.command("snap"))
        .description(
            "the whole page as ONE image: scrolls it from the top in steps so lazy images load, puts the scroll back, then captures every segment into one file. shot is what the tab shows now; snapshot is its controls and text, not a picture"
        )
        .argument(
            "[path]",
            "output image: .png, or .webp (quality 85) for a page at most 16,383 px high",
            artifactPath("snap.png")
        )
        .option(
            "--timeout <ms>",
            "the longest time for the scroll pass; when it passes, the image is taken as it is",
            "30000"
        )
        .option("--step <px>", "scroll step in CSS px (default: one screen)")
        .option("--max-height <px>", "end the image at this height in CSS px, for an endless feed")
        .option("--json", "print path, width, height, segments, images, notLoaded and timedOut as JSON")
        .addHelpText(
            "after",
            `
Examples:
  ${suggest(["snap", "/tmp/page.png", "--match", "example.com"])}
  ${suggest(["snap", "/tmp/feed.png", "--match", "example.com", "--max-height", "20000", "--timeout", "60000"])}

stdout is the path, then one line with the size, the segment count and the images that did not load.`
        )
        .action(async (path: string, opts: SnapOptions) => {
            if (imageFormatOf(path) === null) {
                out.log.error(`${path}: the output must end in .png or .webp; nothing was written`);
                process.exit(1);
            }

            const timeoutMs = positiveNumber(opts.timeout, 30_000, "--timeout");
            const stepPx = opts.step === undefined ? undefined : positiveNumber(opts.step, 0, "--step");
            const maxHeight =
                opts.maxHeight === undefined ? undefined : positiveNumber(opts.maxHeight, 0, "--max-height");
            const page = await attachTab(opts);
            try {
                const cdp = cdpLikeOf(page);
                const settle = await settlePage(cdp, { timeoutMs, stepPx });
                const image = await captureFullPage(cdp, path, { maxHeight });
                page.close();
                if (opts.json) {
                    out.result({
                        path: image.path,
                        width: image.width,
                        height: image.height,
                        segments: image.segments,
                        images: settle.images,
                        notLoaded: settle.notLoaded,
                        timedOut: settle.timedOut,
                        ...(image.cutAt !== undefined ? { cutAt: image.cutAt } : {}),
                    });
                } else {
                    out.println(image.path);
                    out.println(snapLine(image, settle, timeoutMs));
                }

                process.exit(0);
            } catch (error) {
                page.close();
                out.log.error(`no snap: ${error instanceof Error ? error.message : String(error)}`);
                process.exit(1);
            }
        });
}
