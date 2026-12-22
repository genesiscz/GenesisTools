import { FFIType } from "bun:ffi";
import { defineSystemLibrary } from "@genesiscz/utils/bun/compiler/system-library";

const getsockopt = {
    getsockopt: {
        args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
    },
} as const;

/** Where each kernel keeps the process id of a Unix socket's other end; `words` is the size of the answer in int32. */
const PEER_PID = {
    // `LOCAL_PEERPID` at `SOL_LOCAL` (sys/un.h).
    darwin: {
        library: defineSystemLibrary({
            path: "/usr/lib/libSystem.B.dylib",
            symbols: getsockopt,
            platforms: ["darwin"],
        }),
        level: 0,
        option: 2,
        words: 1,
    },
    // `SO_PEERCRED` at `SOL_SOCKET`: `struct ucred { pid, uid, gid }`.
    linux: {
        library: defineSystemLibrary({ path: "libc.so.6", symbols: getsockopt, platforms: ["linux"] }),
        level: 1,
        option: 17,
        words: 3,
    },
};

/**
 * The process at the other end of a connected Unix socket, as the kernel knows it: no word of the client is in it.
 * Null when the platform or the call cannot answer. Read it while the socket is open: a closed descriptor's number is
 * soon another file's. A Bun socket has the descriptor as `fd`, which Bun's types do not name.
 */
export function unixSocketPeerPid(socket: object): number | null {
    const platform = process.platform;
    const fd = "fd" in socket && typeof socket.fd === "number" ? socket.fd : -1;

    if ((platform !== "darwin" && platform !== "linux") || fd < 0) {
        return null;
    }

    const { library, level, option, words } = PEER_PID[platform];
    const answer = new Int32Array(words);
    const size = new Uint32Array([answer.byteLength]);
    const status = library()?.getsockopt(fd, level, option, answer, size);

    return status === 0 && answer[0] > 0 ? answer[0] : null;
}
