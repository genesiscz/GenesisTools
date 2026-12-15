import { logger } from "@genesiscz/utils/logger";
import { detectImageFormat } from "./detect-format";
import { checkImageDimensions, type ImageDimensions } from "./dimensions";

const { log } = logger.scoped("webp");

/** The lowest cwebp quality the size search tries. */
export const WEBP_LOWEST_QUALITY = 10;
/** One cwebp run of a screen-sized picture takes under 2 s; a run past this is stuck. */
const CWEBP_TIMEOUT_MS = 120_000;

/** One cwebp run: the WebP bytes of `source` at `quality`. */
export type WebpRunner = (input: { source: string; quality: number; signal?: AbortSignal }) => Promise<Uint8Array>;

export interface WebpEncodeOptions {
    /** A JPEG, PNG, TIFF or WebP file. */
    source: string;
    /** The cwebp quality (0 to 100). With `maxBytes` it is the highest one tried. */
    quality: number;
    /** A ceiling in bytes: the result is the highest quality at or under `quality` whose file fits. */
    maxBytes?: number;
    signal?: AbortSignal;
    /** The cwebp run; a test passes its own. */
    run?: WebpRunner;
}

export interface WebpEncoded {
    data: Uint8Array;
    quality: number;
    /** The file is over `maxBytes` even at the lowest quality. */
    over: boolean;
    /** How many cwebp runs the search took. */
    encodes: number;
}

/** Whether the `cwebp` program (libwebp; `brew install webp`) is on the PATH. */
export function cwebpInstalled(): boolean {
    return Bun.which("cwebp") !== null;
}

/**
 * The cwebp run behind `encodeWebp`: `-sharp_yuv` keeps the edges of coloured text sharp, the colour profile stays
 * (`-metadata icc`), and the picture keeps its size in pixels. `prefix` goes before the program (`taskpolicy -b`).
 */
export function cwebpRunner({ prefix = [] }: { prefix?: readonly string[] } = {}): WebpRunner {
    return async ({ source, quality, signal }) => {
        const proc = Bun.spawn(
            [...prefix, "cwebp", "-quiet", "-q", String(quality), "-metadata", "icc", "-sharp_yuv", source, "-o", "-"],
            {
                stdin: "ignore",
                stdout: "pipe",
                stderr: "pipe",
                timeout: CWEBP_TIMEOUT_MS,
                ...(signal ? { signal } : {}),
            }
        );
        const [data, stderr, code] = await Promise.all([
            new Response(proc.stdout).arrayBuffer(),
            new Response(proc.stderr).text(),
            proc.exited,
        ]);

        if (code !== 0) {
            throw new Error(`cwebp failed for ${source}: ${stderr.trim() || `exit ${code}`}`);
        }

        return new Uint8Array(data);
    };
}

/**
 * A picture as WebP at its own size in pixels. With `maxBytes` the quality is searched: `quality` when that fits,
 * else the highest quality down to `WEBP_LOWEST_QUALITY` that does (within 2), else the lowest one with `over` set.
 * The width never drops, unlike a note image's encode: a screen frame's boxes are counted in its pixels.
 */
export async function encodeWebp(options: WebpEncodeOptions): Promise<WebpEncoded> {
    const run = options.run ?? cwebpRunner();
    const at = (quality: number): Promise<Uint8Array> =>
        run({ source: options.source, quality, ...(options.signal ? { signal: options.signal } : {}) });
    const top = await at(options.quality);

    if (options.maxBytes === undefined || top.length <= options.maxBytes) {
        return { data: top, quality: options.quality, over: false, encodes: 1 };
    }

    let low = Math.min(WEBP_LOWEST_QUALITY, options.quality);
    let high = options.quality;
    let best = await at(low);
    let encodes = 2;

    if (best.length > options.maxBytes) {
        return { data: best, quality: low, over: true, encodes };
    }

    let quality = low;

    while (high - low > 2) {
        const middle = (low + high) >> 1;
        const data = await at(middle);
        encodes++;

        if (data.length <= options.maxBytes) {
            best = data;
            quality = middle;
            low = middle;
        } else {
            high = middle;
        }
    }

    return { data: best, quality, over: false, encodes };
}

/** Whether `data` is a whole WebP picture of exactly `size` pixels. */
export function isWebpOfSize(data: Uint8Array, size: ImageDimensions): boolean {
    const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);

    if (detectImageFormat(buffer)?.mime !== "image/webp") {
        return false;
    }

    try {
        const found = checkImageDimensions({ data: buffer, maxPixels: Number.MAX_SAFE_INTEGER });
        return found.width === size.width && found.height === size.height;
    } catch (err) {
        log.debug({ err }, "a WebP with no readable size");
        return false;
    }
}
