import { dlopen, FFIType } from "bun:ffi";
import { lstatSync, utimesSync } from "node:fs";

let times: ReturnType<typeof loadTimes> | undefined;
function loadTimes() {
    return dlopen("/usr/lib/libSystem.B.dylib", {
        utimensat: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    });
}

/**
 * Gives `target` the access and modification time of `source`, to the nanosecond on macOS. `utimes` of node:fs takes a
 * floating point number of seconds, which moves a time by up to a microsecond, enough to land in another millisecond.
 */
export function restoreFileTimes(source: string, target: string): void {
    const original = lstatSync(source, { bigint: true });

    if (process.platform !== "darwin") {
        utimesSync(target, Number(original.atimeNs) / 1e9, Number(original.mtimeNs) / 1e9);
        return;
    }

    const spec = Buffer.alloc(32);
    for (const [offset, value] of [
        [0, original.atimeNs],
        [16, original.mtimeNs],
    ] as const) {
        spec.writeBigInt64LE(value / 1_000_000_000n, offset);
        spec.writeBigInt64LE(value % 1_000_000_000n, offset + 8);
    }

    times ??= loadTimes();
    if (times.symbols.utimensat(-2, Buffer.from(`${target}\0`), spec, 0) !== 0) {
        throw new Error(`Could not preserve timestamps: ${target}`);
    }

    if (lstatSync(target, { bigint: true }).mtimeNs !== original.mtimeNs) {
        throw new Error(`Timestamp verification failed: ${target}`);
    }
}
