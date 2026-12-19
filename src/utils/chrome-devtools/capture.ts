import { Buffer } from "node:buffer";
import type { CdpLike } from "./cdp-like.ts";
import type { DocBox } from "./in-page/shot-agent.ts";

/**
 * One `Page.captureScreenshot` of a box of the document, in CSS px; the image is the box times devicePixelRatio.
 * `beyondViewport` draws a box the viewport does not show. One capture repeats its picture after 16,384 device px
 * (measured 2026-12-19 at devicePixelRatio 1 and 2), so a caller keeps a box below that height.
 */
export async function captureClip(cdp: CdpLike, clip: DocBox, beyondViewport: boolean): Promise<Buffer> {
    const reply = await cdp.send("Page.captureScreenshot", {
        format: "png",
        clip: { x: clip.x, y: clip.y, width: clip.w, height: clip.h, scale: 1 },
        captureBeyondViewport: beyondViewport,
        fromSurface: true,
    });
    const data = reply && typeof reply === "object" && "data" in reply ? reply.data : undefined;
    if (typeof data !== "string") {
        throw new Error("Page.captureScreenshot returned no image");
    }

    return Buffer.from(data, "base64");
}
