/** snap: the whole page as one image, with its lazy content loaded first. archive: pages saved as folders. */

import { resolve } from "node:path";
import { imageFormatOf } from "@genesiscz/utils/image/stack";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import { type ArchiveRow, archiveUrls } from "../lib/archive.ts";
import { cdpLikeOf } from "../lib/cdp-like-adapter.ts";
import { captureFullPage, type FullPageImage } from "../lib/full-page.ts";
import { artifactPath } from "../lib/platform.ts";
import { type SettleResult, settlePage } from "../lib/settle.ts";
import { attachTab, positiveNumber, resolvePort, suggest, withPage, withPort } from "./shared.ts";

interface SnapOptions {
    port?: string;
    match?: string;
    timeout: string;
    step?: string;
    maxHeight?: string;
    json?: boolean;
}

interface ArchiveOptions {
    port?: string;
    out: string;
    image: boolean;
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

/** The line under a saved page's folder: size, segments, HTTP status and the notes. */
export function archiveLine(row: Extract<ArchiveRow, { ok: true }>): string {
    const { meta } = row;
    const parts = [
        meta.segments > 0 ? `${meta.width} x ${meta.height} px, ${plural(meta.segments, "segment")}` : "no image",
        meta.status === null ? "HTTP status not seen" : `HTTP ${meta.status}`,
        ...meta.notes,
    ];
    return parts.join(", ");
}

export function registerCapture(program: Command): void {
    withPage(program.command("snap"))
        .description(
            "the whole page as ONE image: scrolls it from the top in steps so lazy images load, puts the scroll back, then captures every segment into one file. shot is what the tab shows now; snapshot is its controls and text, not a picture"
        )
        .argument(
            "[path]",
            "output image: .png, or .webp (quality 85) for a page at most 16,383 px wide and high",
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
  ${suggest(["snap", artifactPath("page.png"), "--match", "example.com"])}
  ${suggest(["snap", artifactPath("feed.png"), "--match", "example.com", "--max-height", "20000", "--timeout", "60000"])}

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

    withPort(program.command("archive"))
        .description(
            "save each page as one folder: the whole page as ONE image after the snap scroll pass, page.mhtml, page.html (the rendered DOM), page.txt and meta.json, and a README.md of the run in --out. Each page gets a new tab that closes when it is saved; no open tab is navigated or closed"
        )
        .argument("<url...>", "the pages to save; a URL without a scheme is https")
        .requiredOption(
            "--out <dir>",
            "the folder for the page folders and README.md; a folder that exists is never written into"
        )
        .option("--no-image", "skip page.png")
        .option("--timeout <ms>", "the longest time for the scroll pass of one page", "30000")
        .option("--step <px>", "scroll step in CSS px (default: one screen)")
        .option("--max-height <px>", "end each image at this height in CSS px, for an endless feed")
        .option("--json", "print out, readme and one entry per page (ok, url, slug, dir, meta or error) as JSON")
        .addHelpText(
            "after",
            `
Examples:
  ${suggest(["archive", "https://example.com/", "https://example.com/about", "--out", artifactPath("archive")])}
  ${suggest(["archive", "example.com", "--out", artifactPath("archive"), "--no-image", "--json"])}

stdout is each page's folder with one line of size, HTTP status and notes (a login wall, a captcha, images that did
not load), then the README path. The exit code is 1 when a page failed; README.md names it.`
        )
        .action(async (urls: string[], opts: ArchiveOptions) => {
            const timeoutMs = positiveNumber(opts.timeout, 30_000, "--timeout");
            const stepPx = opts.step === undefined ? undefined : positiveNumber(opts.step, 0, "--step");
            const maxHeight =
                opts.maxHeight === undefined ? undefined : positiveNumber(opts.maxHeight, 0, "--max-height");
            const port = await resolvePort({ port: opts.port });
            const run = await archiveUrls({
                port,
                urls,
                out: resolve(opts.out),
                image: opts.image,
                timeoutMs,
                stepPx,
                maxHeight,
            });
            const failed = run.pages.filter((row) => !row.ok).length;
            if (opts.json) {
                out.result(run);
            } else {
                for (const row of run.pages) {
                    if (row.ok) {
                        out.println(row.dir);
                        out.println(`  ${archiveLine(row)}`);
                    } else {
                        out.log.error(`${row.url}: ${row.error}`);
                    }
                }

                out.println(run.readme);
            }

            process.exit(failed > 0 ? 1 : 0);
        });
}
