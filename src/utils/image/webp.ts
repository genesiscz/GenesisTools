import { logger } from "@genesiscz/utils/logger";
import { detectImageFormat } from "./detect-format";
import { checkImageDimensions, type ImageDimensions } from "./dimensions";

const { log } = logger.scoped("webp");

/** The lowest cwebp quality the size search tries. */
export const WEBP_LOWEST_QUALITY = 10;
/** One cwebp run of a screen-sized picture takes under 2 s; a run past this is stuck. */
export const CWEBP_TIMEOUT_MS = 120_000;

/** One cwebp run: the WebP bytes of `source` at `quality`. */
export type WebpRunner = (input: { source: string; quality: number; signal?: AbortSignal }) => Promise<Uint8Array>;

export interface WebpEncodeOptions {
    /** A JPEG, PNG, TIFF or WebP file. */
    source: string;
    /** The cwebp quality (0 to 100). With `maxBytes` it is the highest one tried. */
    quality: number;
    /** A ceiling in bytes: the result is the highest quality at or under `quality` whose file fits. */
    maxBytes?: number;
    /**
     * Where the size search starts: the quality a similar picture took (the last frame of the same display). Absent:
     * `quality`. It changes the number of cwebp runs, never the result's rule.
     */
    startQuality?: number;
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

/** How a cwebp run encodes, beside the quality the size search picks. */
export interface CwebpOptions {
    /** Goes before the program (`taskpolicy -b`). */
    prefix?: readonly string[];
    /** `-sharp_yuv` (on unless set): sharper edges of coloured text, about twice the encode time. */
    sharpYuv?: boolean;
    /** `-m`: 0 is the fastest, 6 the smallest; absent, cwebp's own 4. */
    method?: number;
}

/** The argv of one cwebp run that writes the WebP to stdout; the colour profile stays and the size in pixels too. */
export function cwebpArgs({
    source,
    quality,
    prefix = [],
    sharpYuv = true,
    method,
}: CwebpOptions & { source: string; quality: number }): string[] {
    return [
        ...prefix,
        "cwebp",
        "-quiet",
        "-q",
        String(quality),
        ...(method !== undefined ? ["-m", String(method)] : []),
        "-metadata",
        "icc",
        ...(sharpYuv ? ["-sharp_yuv"] : []),
        source,
        "-o",
        "-",
    ];
}

/** The cwebp run behind `encodeWebp`, with `cwebpArgs`. */
export function cwebpRunner(options: CwebpOptions = {}): WebpRunner {
    return async ({ source, quality, signal }) => {
        const proc = Bun.spawn(cwebpArgs({ ...options, source, quality }), {
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            timeout: CWEBP_TIMEOUT_MS,
            ...(signal ? { signal } : {}),
        });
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

/** The search stops once the best quality that fits is known to within this many points. */
const QUALITY_STEP = 2;
/** How much ln(size) grows per quality point for a screen picture: the first guess, until two runs measure it. */
const SIZE_SLOPE = 0.02;

/**
 * A picture as WebP at its own size in pixels. With `maxBytes` the quality is searched: `quality` when that fits,
 * else the highest quality down to `WEBP_LOWEST_QUALITY` that does (within 2), else the lowest one with `over` set.
 * The search starts at `startQuality` and guesses each next quality from the sizes it measured (ln(size) is close to
 * linear in the quality), so a frame like the one before it takes about two runs instead of eight halvings.
 * The width never drops, unlike a note image's encode: a screen frame's boxes are counted in its pixels.
 */
export async function encodeWebp(options: WebpEncodeOptions): Promise<WebpEncoded> {
    const run = options.run ?? cwebpRunner();
    const top = options.quality;
    let encodes = 0;
    const at = (quality: number): Promise<Uint8Array> => {
        encodes++;
        return run({ source: options.source, quality, ...(options.signal ? { signal: options.signal } : {}) });
    };

    if (options.maxBytes === undefined) {
        return { data: await at(top), quality: top, over: false, encodes };
    }

    const maxBytes = options.maxBytes;
    const lowest = Math.min(WEBP_LOWEST_QUALITY, top);
    let fit: { quality: number; data: Uint8Array } | undefined;
    let miss: { quality: number; size: number } | undefined;
    let quality = Math.min(top, Math.max(lowest, Math.round(options.startQuality ?? top)));

    for (;;) {
        const data = await at(quality);

        if (data.length <= maxBytes) {
            fit = fit && fit.quality > quality ? fit : { quality, data };
        } else {
            miss = miss && miss.quality < quality ? miss : { quality, size: data.length };
        }

        if (fit && (fit.quality === top || (miss && miss.quality - fit.quality <= QUALITY_STEP))) {
            return { data: fit.data, quality: fit.quality, over: false, encodes };
        }

        if (!fit && miss && miss.quality === lowest) {
            return { data, quality: lowest, over: true, encodes };
        }

        quality = nextQuality({ fit, miss, top, lowest, maxBytes });
    }
}

/** The next quality to try: between the known bounds, where ln(size) reaches ln(maxBytes) on the line through them. */
function nextQuality(input: {
    fit: { quality: number; data: Uint8Array } | undefined;
    miss: { quality: number; size: number } | undefined;
    top: number;
    lowest: number;
    maxBytes: number;
}): number {
    const { fit, miss, top, lowest, maxBytes } = input;
    const target = Math.log(maxBytes);

    if (fit && miss) {
        const low = Math.log(fit.data.length);
        const high = Math.log(miss.size);
        const guess = fit.quality + ((target - low) / (high - low)) * (miss.quality - fit.quality);
        return Math.min(miss.quality - 1, Math.max(fit.quality + 1, Math.floor(guess)));
    }

    if (fit) {
        const reach = Math.floor((target - Math.log(fit.data.length)) / SIZE_SLOPE);
        return Math.min(top, fit.quality + Math.max(QUALITY_STEP, reach));
    }

    if (!miss) {
        return top;
    }

    const drop = Math.ceil((Math.log(miss.size) - target) / SIZE_SLOPE);
    return Math.max(lowest, miss.quality - Math.max(QUALITY_STEP, drop));
}

/** Whether a RIFF chunk walk finds picture data (`VP8 ` or `VP8L`); a `VP8X` header alone holds none. */
function hasImageChunk(data: Buffer): boolean {
    const end = Math.min(data.readUInt32LE(4) + 8, data.length);

    for (let offset = 12; offset + 8 <= end; ) {
        const type = data.toString("ascii", offset, offset + 4);
        const size = data.readUInt32LE(offset + 4);

        if ((type === "VP8 " || type === "VP8L") && size > 0 && offset + 8 + size <= end) {
            return true;
        }

        offset += 8 + size + (size % 2);
    }

    return false;
}

/** Whether `data` is a whole WebP picture of exactly `size` pixels. */
export function isWebpOfSize(data: Uint8Array, size: ImageDimensions): boolean {
    const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);

    if (detectImageFormat(buffer)?.mime !== "image/webp") {
        return false;
    }

    try {
        const found = checkImageDimensions({ data: buffer, maxPixels: Number.MAX_SAFE_INTEGER });
        return found.width === size.width && found.height === size.height && hasImageChunk(buffer);
    } catch (err) {
        log.debug({ err }, "a WebP with no readable size");
        return false;
    }
}
