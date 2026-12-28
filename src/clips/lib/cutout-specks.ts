import { runVideoCommand } from "@genesiscz/utils/video/process";

/** Small bright dots on a dark coat or a beard: lights, or the snow that a stream lets fall over its camera. */

const WIDTH = 300;
/** A dot is so much brighter than all that stands so far around it, and that is dark. Measured on ten cut-outs. */
const DOT = { reach: 4, dark: 70, brighter: 90 };
const SOLID = 250;

/** How many of them lie on him. `plane` has the light and the opacity of each point, one after the other. */
export function countSpecks(plane: Uint8Array, width: number): number {
    const height = Math.floor(plane.length / 2 / width);
    const { reach, dark, brighter } = DOT;
    const found = new Set<number>();
    const light = (x: number, y: number) => plane[(y * width + x) * 2];
    const isSolid = (x: number, y: number) => plane[(y * width + x) * 2 + 1] >= SOLID;

    const isDot = (x: number, y: number) => {
        let around = 0;

        for (let step = -reach; step <= reach; step++) {
            for (const [dx, dy] of [
                [step, -reach],
                [step, reach],
                [-reach, step],
                [reach, step],
            ]) {
                if (!isSolid(x + dx, y + dy)) {
                    return false;
                }

                around = Math.max(around, light(x + dx, y + dy));
            }
        }

        return around < dark && light(x, y) - around > brighter;
    };

    let dots = 0;

    for (let y = reach; y < height - reach; y++) {
        for (let x = reach; x < width - reach; x++) {
            if (light(x, y) <= brighter || !isSolid(x, y) || !isDot(x, y)) {
                continue;
            }

            // The points of one dot stand beside each other, and the ones before this one were looked at already.
            const beside = [-1, -width - 1, -width, -width + 1].some((off) => found.has(y * width + x + off));
            found.add(y * width + x);
            dots += beside ? 0 : 1;
        }
    }

    return dots;
}

export async function specksIn(png: string, signal?: AbortSignal): Promise<number> {
    const chunks: Uint8Array[] = [];
    const picture = ["-vf", `scale=${WIDTH}:-2,format=ya8`, "-f", "rawvideo", "-"];
    await runVideoCommand({
        command: ["ffmpeg", "-v", "error", "-nostdin", "-i", png, ...picture],
        signal,
        onStdout: (chunk) => {
            chunks.push(chunk.slice());
        },
    });
    return countSpecks(Buffer.concat(chunks), WIDTH);
}
