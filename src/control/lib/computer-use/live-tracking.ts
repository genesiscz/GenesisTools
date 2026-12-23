import { SafeJSON } from "@genesiscz/utils/json";
import type { Drive } from "./live-contract";
import type { Grounded } from "./live-grounding";
import { asksToRepeat } from "./live-risk";
import type { ComputerState } from "./session";

export interface Patch {
    width: number;
    height: number;
    samples: number[];
}

/** A thing in the picture that has no name in the accessibility tree. Places and sizes are shares of the window. */
export interface Landmark {
    x: number;
    y: number;
    patch: Patch;
    size: { width: number; height: number };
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

const hues: Array<[number, string]> = [
    [15, "red"],
    [42, "orange"],
    [68, "yellow"],
    [165, "green"],
    [195, "cyan"],
    [255, "blue"],
    [300, "purple"],
    [340, "pink"],
    [361, "red"],
];

interface Look {
    /** The mean of the solid pixels. */
    color: number[];
    /** Undefined when the outline is none of the plain shapes. */
    shape?: "square" | "rectangle" | "circle" | "oval" | "triangle";
}

function lookOf({ width, height, samples }: Patch): Look | undefined {
    const side = Math.sqrt(samples.length / 4);
    const solid = (u: number, v: number) => samples[4 * (v * side + u) + 3] > 0;
    const sum = [0, 0, 0];
    const rows = Array.from({ length: side }, (_, v) => {
        let filled = 0;
        for (let u = 0; u < side; u++) {
            if (solid(u, v)) {
                filled++;
                for (const c of [0, 1, 2]) {
                    sum[c] += samples[4 * (v * side + u) + c];
                }
            }
        }

        return filled;
    });
    const count = rows.reduce((total, filled) => total + filled, 0);
    if (!count) {
        return undefined;
    }
    const color = sum.map((total) => total / count);
    const fill = count / (side * side);
    const even = Math.abs(width - height) <= Math.max(2, 0.12 * Math.max(width, height));
    const last = side - 1;
    const corners = [solid(0, 0), solid(last, 0), solid(0, last), solid(last, last)].filter(Boolean).length;
    const [top, bottom] = [rows[1], rows[last - 1]];
    if (fill > 0.95) {
        return { color, shape: even ? "square" : "rectangle" };
    }
    if (corners === 0 && fill > 0.68 && fill < 0.88 && Math.abs(top - bottom) <= 2) {
        return { color, shape: even ? "circle" : "oval" };
    }
    if (fill > 0.4 && fill < 0.62 && Math.abs(top - bottom) > side / 2) {
        return { color, shape: "triangle" };
    }

    return { color };
}

/** What the native side needs to find this object in a newer frame: its color, and its size as a share of the window. */
export function chaseArguments({ patch, size }: Pick<Landmark, "patch" | "size">) {
    const look = lookOf(patch);
    return look && ["--color", look.color.map(Math.round).join(","), "--size", `${size.width},${size.height}`];
}

/** The colour and the outline of an object in words. The pixels are certain about both, and a small model is not. */
export function describePatch(patch: Patch) {
    const look = lookOf(patch);
    if (!look) {
        return "object";
    }
    const [r, g, b] = look.color;
    const max = Math.max(r, g, b);
    const range = max - Math.min(r, g, b) || 1;
    const turn = max === r ? ((g - b) / range + 6) % 6 : max === g ? (b - r) / range + 2 : (r - g) / range + 4;
    const color = hues.find(([end]) => turn * 60 < end)?.[1] ?? "red";
    return `${color} ${look.shape ?? "object"}`;
}

/**
 * The same plain shape, size and colour. A small circle between two pixels has other edge pixels than one that sits
 * on them, so `distance` calls it another object.
 */
function sameShape(a: Patch, b: Patch) {
    const [one, two] = [lookOf(a), lookOf(b)];
    const near = (x: number, y: number) => Math.abs(x - y) <= Math.max(1, 0.12 * Math.max(x, y));
    return (
        one?.shape !== undefined &&
        one.shape === two?.shape &&
        near(a.width, b.width) &&
        near(a.height, b.height) &&
        one.color.every((channel, i) => Math.abs(channel - two.color[i]) < 24)
    );
}

/**
 * The same parts of the box are covered, on a 4 by 4 grid. A shift between two pixels changes this little, a
 * mirrored or turned object changes it much, so `sameShape` alone cannot take the one for the other.
 */
function sameOutline(a: Patch, b: Patch) {
    const covered = ({ samples }: Patch) => {
        const side = Math.sqrt(samples.length / 4);
        const block = side / 4;
        return Array.from({ length: 16 }, (_, cell) => {
            let filled = 0;
            for (let v = 0; v < block; v++) {
                for (let u = 0; u < block; u++) {
                    const x = (cell % 4) * block + u;
                    const y = Math.floor(cell / 4) * block + v;
                    filled += samples[4 * (y * side + x) + 3] > 0 ? 1 : 0;
                }
            }

            return filled / (block * block);
        });
    };
    const [one, two] = [covered(a), covered(b)];
    return one.reduce((sum, share, i) => sum + Math.abs(share - two[i]), 0) / 16 < 0.25;
}

/** Give unlabelled canvas objects stable positions within this frame. Geometry
 * carries no names. The model still has to interpret the actual picture.
 * For monochrome or dense artwork the model can always point directly. */
export async function landmarks(
    bytes: Uint8Array,
    screenshot: NonNullable<ComputerState["screenshot"]>
): Promise<Landmark[]> {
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
        return {
            x: (b.x + b.w / 2) / width,
            y: (b.y + b.h / 2) / height,
            patch: { width: b.w, height: b.h, samples },
            size: { width: b.w / width, height: b.h / height },
        };
    });
}

export function trackWindow(state: ComputerState, plan: Drive, targets: Map<string, Grounded>, tracker?: Tracking) {
    // Only an explicit repeat instruction and an independently checkable stop
    // condition permit tracking. A static, vanished or ambiguous target must
    // never turn one model decision into repeated clicks at the same point.
    const repeat = plan.until && asksToRepeat(plan.goal);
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
        return objects.filter(
            (t) => t.op === "point" && t.patch && (distance(patch, t.patch) < 16 || sameShape(patch, t.patch))
        );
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
            (distance(tracker.patch, t.patch) < 6 ||
                (sameShape(tracker.patch, t.patch) && sameOutline(tracker.patch, t.patch))) &&
            Math.hypot(tracker.x - t.x, tracker.y - t.y) > 0.03
        ) {
            tracked = t;
        }
    }
    return { tracked, track };
}
