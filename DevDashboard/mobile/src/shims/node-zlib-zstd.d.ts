// `@types/node` 20.19 (what this app resolves) has no zstd in `node:zlib`, which Node added in 22.15. The type check
// follows the contract's type-only re-exports into repo files that import it (src/utils/compress/zstd.ts), so the names
// they use are declared here, for the type check only: Metro never bundles those files. Delete this file when the app
// resolves an `@types/node` that declares them (a duplicate `const` below then fails the type check, which says so).
declare module "zlib" {
    interface ZstdOptions {
        chunkSize?: number | undefined;
        flush?: number | undefined;
        finishFlush?: number | undefined;
        maxOutputLength?: number | undefined;
        params?: { [key: number]: number | boolean } | undefined;
    }

    type ZstdInput = string | ArrayBuffer | NodeJS.ArrayBufferView;
    type ZstdCallback = (error: Error | null, result: Buffer) => void;

    function zstdCompress(buf: ZstdInput, options: ZstdOptions, callback: ZstdCallback): void;
    function zstdCompress(buf: ZstdInput, callback: ZstdCallback): void;
    function zstdCompressSync(buf: ZstdInput, options?: ZstdOptions): Buffer;
    function zstdDecompress(buf: ZstdInput, options: ZstdOptions, callback: ZstdCallback): void;
    function zstdDecompress(buf: ZstdInput, callback: ZstdCallback): void;
    function zstdDecompressSync(buf: ZstdInput, options?: ZstdOptions): Buffer;

    namespace constants {
        const ZSTD_c_compressionLevel: number;
        const ZSTD_c_windowLog: number;
        const ZSTD_c_enableLongDistanceMatching: number;
        const ZSTD_c_checksumFlag: number;
        const ZSTD_d_windowLogMax: number;
    }
}
