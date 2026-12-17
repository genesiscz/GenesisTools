import { describe, expect, test } from "bun:test";
import {
    bytesFields,
    decodeWire,
    encodeWire,
    firstBytesField,
    firstVarintField,
    WireFormatError,
    wireBytes,
    wireVarint,
} from "./wire";

describe("protobuf wire format", () => {
    test("round trips varints, strings and a nested message", () => {
        const inner = encodeWire([wireVarint(1, 300), wireBytes(2, "hi")]);
        const buf = encodeWire([wireVarint(1, 1), wireBytes(3, inner), wireBytes(3, "x"), wireVarint(4, 2n ** 40n)]);
        const fields = decodeWire(buf);

        expect(firstVarintField(fields, 1)).toBe(1n);
        expect(firstVarintField(fields, 4)).toBe(2n ** 40n);
        expect(bytesFields(fields, 3)).toHaveLength(2);

        const nested = decodeWire(firstBytesField(fields, 3) ?? new Uint8Array());
        expect(firstVarintField(nested, 1)).toBe(300n);
        expect(new TextDecoder().decode(firstBytesField(nested, 2))).toBe("hi");
    });

    test("reads fixed32 and fixed64 fields", () => {
        const fields = decodeWire(Uint8Array.from([0x0d, 1, 2, 3, 4, 0x11, 1, 2, 3, 4, 5, 6, 7, 8]));

        expect(fields.map((field) => field.kind)).toEqual(["fixed32", "fixed64"]);
    });

    test("refuses a truncated field and a group", () => {
        expect(() => decodeWire(Uint8Array.from([0x0a, 5, 1]))).toThrow(WireFormatError);
        expect(() => decodeWire(Uint8Array.from([0x0b]))).toThrow(WireFormatError);
    });
});
