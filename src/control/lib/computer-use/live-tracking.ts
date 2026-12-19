import { SafeJSON } from "@genesiscz/utils/json";
import type { Drive } from "./live-contract";
import type { Grounded } from "./live-grounding";
import type { ComputerState } from "./session";

export interface Patch {
    width: number;
    height: number;
    samples: number[];
}

export interface Tracking {
    context: string;
    patch: Patch;
    x: number;
    y: number;
}

// Compare the original silhouette and color, never a rolling template. A
// replacement must win uniquely even with a looser threshold for competitors.
function distance(a: Patch, b: Patch) {
    if (Math.abs(a.width - b.width) > 1 || Math.abs(a.height - b.height) > 1) {
        return Number.POSITIVE_INFINITY;
    }
    let sum = 0;
    for (let i = 0; i < a.samples.length; i++) {
        sum += Math.abs(a.samples[i] - b.samples[i]);
    }
    return sum / a.samples.length;
}

/** Give unlabelled canvas objects stable positions within this frame. Geometry
 * carries no color labels. The model still has to interpret the actual picture.
 * For monochrome or dense artwork the model can always point directly. */
export async function landmarks(bytes: Uint8Array, screenshot: NonNullable<ComputerState["screenshot"]>) {
    const { decodeImageRgbaScaled } = await import("@genesiscz/utils/image/raster");
    const { clusterMask } = await import("@genesiscz/utils/image/regions");
    const scale = Math.min(1, 240 / Math.max(screenshot.width, screenshot.height));
    const width = Math.max(1, Math.round(screenshot.width * scale));
    const height = Math.max(1, Math.round(screenshot.height * scale));
    const { data } = await decodeImageRgbaScaled(Buffer.from(bytes), width, height);
    for (let i = 0; i < data.length; i += 4) {
        const contrast = Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]);
        if (contrast < 64 || data[i + 3] < 128) {
            data[i + 3] = 0;
        }
    }
    const boxes = clusterMask({ mask: data, width, height, mergeDistance: 2, minArea: 48 })
        .filter((b) => b.w >= 6 && b.h >= 6 && b.pixels >= b.w * b.h * 0.35 && b.w * b.h < width * height * 0.5)
        .slice(0, 16);
    return boxes.map((b) => {
        const samples: number[] = [];
        for (let v = 0; v < 12; v++) {
            for (let u = 0; u < 12; u++) {
                const x = b.x + Math.floor(((u + 0.5) * b.w) / 12);
                const y = b.y + Math.floor(((v + 0.5) * b.h) / 12);
                const i = 4 * (y * width + x);
                if (data[i + 3]) {
                    samples.push(data[i], data[i + 1], data[i + 2], 255);
                } else {
                    samples.push(0, 0, 0, 0);
                }
            }
        }
        return { x: (b.x + b.w / 2) / width, y: (b.y + b.h / 2) / height, patch: { width: b.w, height: b.h, samples } };
    });
}

export function trackWindow(state: ComputerState, plan: Drive, targets: Map<string, Grounded>, tracker?: Tracking) {
    // Only an explicit repeat instruction and an independently checkable stop
    // condition permit tracking. A static, vanished or ambiguous target must
    // never turn one model decision into repeated clicks at the same point.
    const repeat = plan.until && /\b(?:keep clicking|repeatedly click|keep tapping)\b/i.test(plan.goal);
    const objects = Array.from(targets.values()).filter((t) => t.op === "point" && t.patch !== undefined);
    const context =
        repeat && objects.length
            ? SafeJSON.stringify({
                  window: [
                      state.window.id,
                      state.window.title,
                      state.window.x,
                      state.window.y,
                      state.window.width,
                      state.window.height,
                  ],
                  document: state.document?.url,
                  labels: state.elements.map((row) => [
                      row.role,
                      row.label,
                      row.value,
                      row.enabled,
                      row.selected,
                      row.bounds,
                  ]),
                  count: objects.length,
              })
            : undefined;
    function matching(patch: Patch) {
        return objects.filter((t) => t.op === "point" && t.patch && distance(patch, t.patch) < 16);
    }
    function track(t: Grounded): Tracking | undefined {
        if (!context || t.op !== "point" || !t.patch || matching(t.patch).length !== 1) {
            return undefined;
        }
        return { context, x: t.x, y: t.y, patch: t.patch };
    }
    let tracked: Grounded | undefined;
    if (tracker && context === tracker.context) {
        const matches = matching(tracker.patch);
        const t = matches[0];
        if (
            matches.length === 1 &&
            t.op === "point" &&
            t.patch &&
            distance(tracker.patch, t.patch) < 6 &&
            Math.hypot(tracker.x - t.x, tracker.y - t.y) > 0.03
        ) {
            tracked = t;
        }
    }
    return { tracked, track };
}
