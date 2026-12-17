/**
 * A small reader and writer for the protobuf wire format, with no schema. A caller walks the
 * fields by number, the way the format is documented for files such as the Apple Notes body.
 */

export type WireField =
    | { kind: "varint"; number: number; value: bigint }
    | { kind: "bytes"; number: number; bytes: Uint8Array }
    | { kind: "fixed32"; number: number; bytes: Uint8Array }
    | { kind: "fixed64"; number: number; bytes: Uint8Array };

export class WireFormatError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "WireFormatError";
    }
}

const MAX_VARINT_BYTES = 10;

function readVarint(buf: Uint8Array, start: number): { value: bigint; next: number } {
    let value = 0n;
    let shift = 0n;
    let pos = start;

    for (let count = 0; count < MAX_VARINT_BYTES; count++) {
        if (pos >= buf.length) {
            throw new WireFormatError(`varint runs past the end of the buffer at byte ${start}`);
        }

        const byte = buf[pos++];
        value |= BigInt(byte & 0x7f) << shift;

        if ((byte & 0x80) === 0) {
            return { value, next: pos };
        }

        shift += 7n;
    }

    throw new WireFormatError(`varint longer than ${MAX_VARINT_BYTES} bytes at byte ${start}`);
}

function takeBytes(buf: Uint8Array, start: number, length: number): Uint8Array {
    if (start + length > buf.length) {
        throw new WireFormatError(`field of ${length} bytes at byte ${start} runs past the end of the buffer`);
    }

    return buf.subarray(start, start + length);
}

/** Reads every top-level field of a message. A nested message is a "bytes" field: decode it again. */
export function decodeWire(buf: Uint8Array): WireField[] {
    const fields: WireField[] = [];
    let pos = 0;

    while (pos < buf.length) {
        const tag = readVarint(buf, pos);
        pos = tag.next;
        const number = Number(tag.value >> 3n);
        const wireType = Number(tag.value & 7n);

        if (number === 0) {
            throw new WireFormatError(`field number 0 at byte ${pos}`);
        }

        if (wireType === 0) {
            const varint = readVarint(buf, pos);
            pos = varint.next;
            fields.push({ kind: "varint", number, value: varint.value });
        } else if (wireType === 1) {
            fields.push({ kind: "fixed64", number, bytes: takeBytes(buf, pos, 8) });
            pos += 8;
        } else if (wireType === 2) {
            const length = readVarint(buf, pos);
            pos = length.next;
            const size = Number(length.value);
            fields.push({ kind: "bytes", number, bytes: takeBytes(buf, pos, size) });
            pos += size;
        } else if (wireType === 5) {
            fields.push({ kind: "fixed32", number, bytes: takeBytes(buf, pos, 4) });
            pos += 4;
        } else {
            throw new WireFormatError(`unsupported wire type ${wireType} for field ${number}`);
        }
    }

    return fields;
}

/** The "bytes" fields with this number, in message order. */
export function bytesFields(fields: WireField[], number: number): Uint8Array[] {
    const found: Uint8Array[] = [];

    for (const field of fields) {
        if (field.kind === "bytes" && field.number === number) {
            found.push(field.bytes);
        }
    }

    return found;
}

export function firstBytesField(fields: WireField[], number: number): Uint8Array | undefined {
    return bytesFields(fields, number)[0];
}

export function firstVarintField(fields: WireField[], number: number): bigint | undefined {
    for (const field of fields) {
        if (field.kind === "varint" && field.number === number) {
            return field.value;
        }
    }

    return undefined;
}

export function wireVarint(number: number, value: number | bigint): WireField {
    return { kind: "varint", number, value: BigInt(value) };
}

export function wireBytes(number: number, value: Uint8Array | string): WireField {
    return { kind: "bytes", number, bytes: typeof value === "string" ? new TextEncoder().encode(value) : value };
}

function varintBytes(input: bigint): number[] {
    const bytes: number[] = [];
    let value = input;

    while (value >= 0x80n) {
        bytes.push(Number(value & 0x7fn) | 0x80);
        value >>= 7n;
    }

    bytes.push(Number(value));
    return bytes;
}

export function encodeWire(fields: WireField[]): Uint8Array {
    const out: number[] = [];

    for (const field of fields) {
        const wireType = field.kind === "varint" ? 0 : field.kind === "fixed64" ? 1 : field.kind === "bytes" ? 2 : 5;
        out.push(...varintBytes((BigInt(field.number) << 3n) | BigInt(wireType)));

        if (field.kind === "varint") {
            out.push(...varintBytes(field.value));
            continue;
        }

        if (field.kind === "bytes") {
            out.push(...varintBytes(BigInt(field.bytes.length)));
        }

        for (const byte of field.bytes) {
            out.push(byte);
        }
    }

    return Uint8Array.from(out);
}
