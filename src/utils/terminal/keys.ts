/** Enter goes on, leave is Escape, Ctrl-C or Ctrl-D, and null is a wait that the caller ended. */
export type EnterOrLeave = "enter" | "leave" | null;

/** What is used of `process.stdin`. */
interface KeyInput {
    isTTY?: boolean;
    setRawMode?(raw: boolean): unknown;
    on(event: "data" | "end", listener: (chunk: Buffer | string) => void): unknown;
    off(event: "data" | "end", listener: (chunk: Buffer | string) => void): unknown;
    resume(): unknown;
    pause(): unknown;
}

const LEAVES = new Set(["\u001b", "\u0003", "\u0004"]);

/**
 * Waits for Enter or for a key that leaves. Nothing that is typed shows, so a line that is drawn anew stays whole. In raw
 * mode Ctrl-C is a key and no signal, so the caller hears of it here.
 */
export function enterOrLeave({
    signal,
    input = process.stdin,
}: {
    signal?: AbortSignal;
    input?: KeyInput;
} = {}): Promise<EnterOrLeave> {
    return new Promise((resolve) => {
        const done = (key: EnterOrLeave) => {
            input.off("data", read);
            input.off("end", ended);
            signal?.removeEventListener("abort", stopped);
            input.setRawMode?.(false);
            input.pause();
            resolve(key);
        };
        const read = (chunk: Buffer | string) => {
            const typed = String(chunk);

            // An arrow key begins with the byte of Escape, and only that byte alone is Escape.
            if (LEAVES.has(typed)) {
                done("leave");
            } else if (/[\r\n]/.test(typed)) {
                done("enter");
            }
        };
        const ended = () => done("leave");
        const stopped = () => done(null);

        if (signal?.aborted) {
            resolve(null);
            return;
        }

        signal?.addEventListener("abort", stopped, { once: true });

        if (input.isTTY) {
            input.setRawMode?.(true);
        }

        input.on("data", read);
        input.on("end", ended);
        input.resume();
    });
}
