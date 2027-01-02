import { env } from "@genesiscz/utils/env";

const SRGB = "/System/Library/ColorSync/Profiles/sRGB Profile.icc";
const WIDTH = 1600;

export async function capture(
    command: string[],
    extraEnv?: Record<string, string>
): Promise<{ code: number; text: string }> {
    const child = Bun.spawn(command, { env: { ...env.getProcessEnv(), ...extraEnv }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    return { code, text: `${stdout}\n${stderr}` };
}

export async function sizeOf(file: string): Promise<{ width: number; height: number }> {
    const { text } = await capture(["sips", "-g", "pixelWidth", "-g", "pixelHeight", file]);
    return {
        width: Number(text.match(/pixelWidth: (\d+)/)?.[1] ?? 0),
        height: Number(text.match(/pixelHeight: (\d+)/)?.[1] ?? 0),
    };
}

/** An sRGB PNG, not wider than `most`. */
export async function publish(source: string, target: string, most = WIDTH): Promise<void> {
    const { width } = await sizeOf(source);
    const resize = width > most ? ["--resampleWidth", String(most)] : [];
    const { code, text } = await capture([
        "sips",
        "-s",
        "format",
        "png",
        "-m",
        SRGB,
        ...resize,
        source,
        "--out",
        target,
    ]);

    if (code !== 0) {
        throw new Error(`sips: ${text.trim().slice(0, 200)}`);
    }
}

/** Null when the picture shows something; else what is wrong with it. */
export async function blank(file: string): Promise<string | null> {
    const child = Bun.spawn(
        ["ffmpeg", "-v", "error", "-i", file, "-vf", "scale=64:40,format=gray", "-f", "rawvideo", "-"],
        { stdout: "pipe", stderr: "ignore" }
    );
    const pixels = new Uint8Array(await new Response(child.stdout).arrayBuffer());

    if (pixels.length === 0) {
        return "the picture cannot be read";
    }

    let low = 255;
    let high = 0;
    let sum = 0;

    for (const value of pixels) {
        low = Math.min(low, value);
        high = Math.max(high, value);
        sum += value;
    }

    if (sum / pixels.length < 8) {
        return "the picture is nearly black";
    }

    return high - low < 8 ? "the picture has one colour" : null;
}
