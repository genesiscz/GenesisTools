/** Measures a font file for the text layout: bytes in, one row out. No disk, so the script and an own font share it. */

const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => String.fromCodePoint(from + i));
/** The letters of Czech and Slovak. A bundled font has all of them; an own one is added with a warning. */
export const NEEDED = "ěščřžýáíéúůňďťľĺŕôäóĚŠČŘŽÝÁÍÉÚŮŇĎŤĽĹŔÔÄÓ";
/** Latin with every accent, and the marks that captions use. */
export const CHARS = [...range(0x20, 0x7e), ...range(0xa0, 0x17f), ..."–—‘’‚“”„…•€"].join("");

export type FontRefusal = "not-a-font" | "collection" | "cff" | "broken";

export interface FontMeasures {
    /** In thousandths of the letter size, as the table of fonts keeps them. */
    capHeight: number;
    /** Of a character that the font lacks: the renderer takes it from another font. */
    other: number;
    advances: string;
    tops: string;
    bottoms: string;
}

export interface MeasuredFont {
    measures: FontMeasures;
    /** The Czech and Slovak letters that the file lacks. */
    missing: string[];
    /** What the file says about itself; null when it names no family. */
    family: string | null;
    weight: number;
    italic: boolean;
}

export type FontMeasure = { ok: true; font: MeasuredFont } | { ok: false; refusal: FontRefusal; detail: string };

const tag = (view: DataView, at: number) =>
    String.fromCharCode(...[0, 1, 2, 3].map((index) => view.getUint8(at + index)));

export function measureFont(bytes: Uint8Array): FontMeasure {
    if (bytes.byteLength < 12) {
        return { ok: false, refusal: "not-a-font", detail: "the file is shorter than a font header" };
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const signature = tag(view, 0);

    if (signature === "ttcf") {
        return { ok: false, refusal: "collection", detail: "several fonts in one file" };
    }

    if (view.getUint32(0) !== 0x00010000 && signature !== "true" && signature !== "OTTO") {
        return { ok: false, refusal: "not-a-font", detail: "no TrueType or OpenType header" };
    }

    try {
        return read(view);
    } catch (error) {
        // A table that is missing or points past the end of the file.
        return { ok: false, refusal: "broken", detail: error instanceof Error ? error.message : String(error) };
    }
}

function read(view: DataView): FontMeasure {
    const tables = new Map<string, number>();

    for (let at = 12; at < 12 + 16 * view.getUint16(4); at += 16) {
        tables.set(tag(view, at), view.getUint32(at + 8));
    }

    if (!tables.has("glyf") && (tables.has("CFF ") || tables.has("CFF2"))) {
        return { ok: false, refusal: "cff", detail: "the outlines are CFF" };
    }

    const table = (name: string): number => {
        const at = tables.get(name);

        if (at === undefined) {
            throw new Error(`the font has no table ${name}`);
        }

        return at;
    };
    const head = table("head");
    const unit = view.getUint16(head + 18) / 1000;

    if (unit === 0) {
        throw new Error("the font has no unit size");
    }

    const metrics = view.getUint16(table("hhea") + 34);
    const [hmtx, loca, glyf] = [table("hmtx"), table("loca"), table("glyf")];
    const long = view.getInt16(head + 50) === 1;
    const offset = (glyph: number) => (long ? view.getUint32(loca + 4 * glyph) : 2 * view.getUint16(loca + 2 * glyph));
    const advance = (glyph: number) => Math.round(view.getUint16(hmtx + 4 * Math.min(glyph, metrics - 1)) / unit);
    const extent = (glyph: number) => {
        const at = offset(glyph);

        if (at === offset(glyph + 1)) {
            return { top: 0, bottom: 0 };
        }

        return {
            top: Math.round(view.getInt16(glyf + at + 8) / unit),
            bottom: Math.round(-view.getInt16(glyf + at + 4) / unit),
        };
    };
    const map = characterMap(view, table("cmap"));
    const glyphs = [...CHARS].map((char) => map.get(char.codePointAt(0) ?? 0) ?? 0);
    const extents = glyphs.map((glyph) => (glyph ? extent(glyph) : { top: 0, bottom: 0 }));
    const os2 = tables.get("OS/2");
    const macStyle = view.getUint16(head + 44);
    return {
        ok: true,
        font: {
            measures: {
                capHeight: extents[CHARS.indexOf("H")].top,
                other: advance(map.get(0x4e) ?? 0),
                advances: glyphs.map((glyph) => (glyph ? advance(glyph) : -1)).join(" "),
                tops: extents.map(({ top }) => top).join(" "),
                bottoms: extents.map(({ bottom }) => bottom).join(" "),
            },
            missing: [...NEEDED].filter((char) => !map.get(char.codePointAt(0) ?? 0)),
            family: familyName(view, tables.get("name")),
            weight: os2 === undefined ? (macStyle & 1 ? 700 : 400) : view.getUint16(os2 + 4),
            italic: Boolean((os2 === undefined ? 0 : view.getUint16(os2 + 62) & 1) || macStyle & 2),
        },
    };
}

/** Every code point four times over. A table that asks for more is broken, and would hold the program for minutes. */
const MAX_MAPPED = 4 * 0x110000;

/** The Unicode tables of the formats 4 and 12, which every font here has. */
function characterMap(view: DataView, cmap: number): Map<number, number> {
    const map = new Map<number, number>();
    const read = new Set<number>();
    let steps = 0;
    const put = (code: number, glyph: number) => {
        if (++steps > MAX_MAPPED) {
            throw new Error("the character map of the font is too large");
        }

        map.set(code, glyph);
    };

    for (let sub = 0; sub < view.getUint16(cmap + 2); sub++) {
        const at = cmap + view.getUint32(cmap + 8 + 8 * sub);

        // Several platforms name one table; it is read once.
        if (read.has(at)) {
            continue;
        }

        read.add(at);
        const format = view.getUint16(at);

        if (format === 12) {
            for (let group = at + 16; group < at + 16 + 12 * view.getUint32(at + 12); group += 12) {
                const [from, to, glyph] = [view.getUint32(group), view.getUint32(group + 4), view.getUint32(group + 8)];

                // No Unicode code point is past this; a broken table must not make a loop of four billion steps.
                for (let code = from; code <= Math.min(to, 0x10ffff); code++) {
                    put(code, glyph + code - from);
                }
            }
        }

        if (format === 4) {
            const size = view.getUint16(at + 6);

            for (let segment = 0; segment < size; segment += 2) {
                const to = view.getUint16(at + 14 + segment);
                const from = view.getUint16(at + 16 + size + segment);
                const delta = view.getInt16(at + 16 + 2 * size + segment);
                const slot = at + 16 + 3 * size + segment;
                const skip = view.getUint16(slot);

                for (let code = from; code <= to && code < 0xffff; code++) {
                    const found = skip === 0 ? code : view.getUint16(slot + skip + 2 * (code - from));

                    if (found) {
                        put(code, (found + delta) & 0xffff);
                    }
                }
            }
        }
    }

    return map;
}

/** The family that the file names itself: the typographic one (16) before the plain one (1), Windows before Mac. */
function familyName(view: DataView, names: number | undefined): string | null {
    if (names === undefined) {
        return null;
    }

    const strings = names + view.getUint16(names + 4);
    const found = new Map<number, string>();

    for (let record = 0; record < view.getUint16(names + 2); record++) {
        const at = names + 6 + 12 * record;
        const [platform, id] = [view.getUint16(at), view.getUint16(at + 6)];

        if ((id !== 1 && id !== 16) || (platform !== 3 && platform !== 1)) {
            continue;
        }

        const [length, from] = [view.getUint16(at + 8), strings + view.getUint16(at + 10)];
        const step = platform === 3 ? 2 : 1;
        const codes = Array.from({ length: Math.floor(length / step) }, (_, i) =>
            step === 2 ? view.getUint16(from + 2 * i) : view.getUint8(from + i)
        );
        const key = id * 10 + (platform === 3 ? 1 : 0);
        found.set(key, String.fromCharCode(...codes).trim());
    }

    return [161, 160, 11, 10].map((key) => found.get(key)).find(Boolean) ?? null;
}
