import { errnoNow, libSystem } from "@genesiscz/utils/fs/native/libsystem";
import { logger } from "@genesiscz/utils/logger";

const { log } = logger.scoped("terminal");

/** `<sys/signal.h>` on macOS. */
const SIGTTOU = 22;
const SIG_BLOCK = 1;
const SIG_SETMASK = 3;

export type ForegroundState =
    /** The caller's group already held the terminal. */
    | { status: "kept" }
    /** The terminal belonged to group `from`, and now belongs to the caller's group again. */
    | { status: "reclaimed"; from: number }
    /** `fd` is not the caller's terminal, or this platform has no binding (only macOS has one). */
    | { status: "unavailable"; reason: string }
    | { status: "failed"; errno: number };

/** The foreground process group of the terminal on `fd`; null when `fd` is not a terminal of this process or there is no binding. */
export function terminalForegroundOwner(fd = 0): number | null {
    const calls = libSystem();
    if (!calls) {
        return null;
    }
    const holder = calls.tcgetpgrp(fd);
    return holder >= 0 ? holder : null;
}

/**
 * Gives the terminal on `fd` back to the caller's process group.
 *
 * A child that runs an interactive shell with job control moves the terminal to a group of its own. `tools claude run`
 * starts Claude Code as `zsh -ic "exec ccc …"` so that a shell function such as `ccc` resolves: zsh forks claude into a
 * new group, gives that group the terminal, takes it for its own group when claude quits, and exits without handing it
 * back. The launcher is then a background job of its own terminal, and its next terminal call (raw mode for a prompt,
 * the mode reset at exit) stops it with SIGTTOU, which the shell shows as "suspended (tty output)" (2026-11-25).
 *
 * POSIX lets a background group take the terminal with `tcsetpgrp` only while it blocks or ignores SIGTTOU. SIGTTOU is
 * blocked on the calling thread for that one call and the thread's mask is put back after it, so the process-wide
 * disposition (a handler with its own mask and flags) is never touched.
 */
export function reclaimTerminalForeground(
    fd = 0,
    launch?: { initial: number | null; childGroup: number }
): ForegroundState {
    const calls = libSystem();

    if (!calls) {
        return { status: "unavailable", reason: `no terminal binding on ${process.platform}` };
    }

    const own = calls.getpgrp();
    const holder = calls.tcgetpgrp(fd);

    if (holder < 0) {
        return { status: "unavailable", reason: `fd ${fd} is not this process's terminal (errno ${errnoNow(calls)})` };
    }

    if (holder === own) {
        return { status: "kept" };
    }

    if (!launch || launch.initial !== own || holder !== launch.childGroup) {
        return { status: "unavailable", reason: "the foreground group does not belong to this launch" };
    }

    const previous = new Uint32Array(1);
    const blocked = calls.pthread_sigmask(SIG_BLOCK, new Uint32Array([1 << (SIGTTOU - 1)]), previous);

    if (blocked !== 0) {
        log.warn({ fd, holder, own, errno: blocked }, "could not block SIGTTOU, so the terminal was not taken back");
        return { status: "failed", errno: blocked };
    }

    let result: number;
    let errno = 0;

    try {
        result = calls.tcsetpgrp(fd, own);

        if (result !== 0) {
            errno = errnoNow(calls);
        }
    } finally {
        calls.pthread_sigmask(SIG_SETMASK, previous, null);
    }

    if (result !== 0) {
        log.warn({ fd, holder, own, errno }, "tcsetpgrp failed, so the terminal still belongs to another group");
        return { status: "failed", errno };
    }

    log.info({ fd, from: holder, to: own }, "took the terminal back from a group that a child left holding it");
    return { status: "reclaimed", from: holder };
}
