/** A reader for the two array files that the ZONOS3 encoders write. What it does not know, it refuses. */

export interface NpyArray {
    dtype: "<f4" | "<i4";
    shape: number[];
    data: Float32Array | Int32Array;
}

const HEADER = /^\{'descr': '([^']*)', 'fortran_order': (True|False), 'shape': \(([\d, ]*)\), \}\s*$/;

export function readNpy(bytes: Uint8Array, what: string): NpyArray {
    const fail = (why: string) => new Error(`${what} is not an array file that can be read: ${why}`);

    if (bytes.length < 10 || bytes[0] !== 0x93 || new TextDecoder("latin1").decode(bytes.subarray(1, 6)) !== "NUMPY") {
        throw fail("it does not start as one");
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const major = bytes[6];

    if (major !== 1 && major !== 2) {
        throw fail(`version ${major}`);
    }

    const start = major === 1 ? 10 : 12;
    const length = major === 1 ? view.getUint16(8, true) : view.getUint32(8, true);
    const header = new TextDecoder("latin1").decode(bytes.subarray(start, start + length));
    const found = HEADER.exec(header);

    if (!found) {
        throw fail(`header ${header.slice(0, 80)}`);
    }

    const [, dtype, fortran, dims] = found;

    if (dtype !== "<f4" && dtype !== "<i4") {
        throw fail(`values of the type ${dtype}`);
    }

    if (fortran === "True") {
        throw fail("its values are in column order");
    }

    const shape = dims
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
        .map(Number);
    const count = shape.reduce((product, size) => product * size, 1);
    const body = bytes.subarray(start + length);

    if (body.length !== count * 4) {
        throw fail(`${body.length} bytes of values where its shape needs ${count * 4}`);
    }

    const copy = new Uint8Array(body).buffer;
    return { dtype, shape, data: dtype === "<f4" ? new Float32Array(copy) : new Int32Array(copy) };
}

/** The voice fingerprint: 192 float values. */
export function checkFingerprint(bytes: Uint8Array): void {
    const { dtype, shape } = readNpy(bytes, "The voice fingerprint");

    if (dtype !== "<f4" || shape.length !== 1 || shape[0] !== 192) {
        throw new Error(`A voice fingerprint is 192 float values, and this is ${dtype} of ${shape.join(" x ")}`);
    }
}

/** The exact codes: one row of 10 integers for each frame. */
export function codeRows(bytes: Uint8Array): number[][] {
    const { dtype, shape, data } = readNpy(bytes, "The file of voice codes");

    if (dtype !== "<i4" || shape.length !== 2 || shape[0] < 1 || shape[1] !== 10) {
        throw new Error(`Voice codes are rows of 10 integers, and this is ${dtype} of ${shape.join(" x ")}`);
    }

    return Array.from({ length: shape[0] }, (_, row) => Array.from(data.subarray(row * 10, row * 10 + 10)));
}
