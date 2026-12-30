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

const ESCAPE = "\u001b";
/** An arrow key begins with the byte of Escape. When nothing follows it for so long, it was Escape. */
const ESCAPE_MS = 40;
const KEY = new RegExp(`${ESCAPE}\\[[0-?]*[ -/]*[@-~]|${ESCAPE}O.|${ESCAPE}[^${ESCAPE}[O]|.`, "gsu");
const OPEN_KEY = new RegExp(`${ESCAPE}(?:\\[[0-?]*[ -/]*|O)?$`, "u");

/** The first key in what was typed that means something here, and an Escape at the end that may be the start of a longer key. */
function firstKey(typed: string): { key: "enter" | "leave" | null; rest: string } {
    const open = OPEN_KEY.exec(typed)?.[0] ?? "";

    for (const [key] of typed.slice(0, typed.length - open.length).matchAll(KEY)) {
        if (key === "\r" || key === "\n") {
            return { key: "enter", rest: "" };
        }

        if (key === ESCAPE || key === "\u0003" || key === "\u0004") {
            return { key: "leave", rest: "" };
        }
    }

    return { key: null, rest: open };
}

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
        let rest = "";
        let alone: ReturnType<typeof setTimeout> | undefined;
        const done = (key: EnterOrLeave) => {
            clearTimeout(alone);
            input.off("data", read);
            input.off("end", ended);
            signal?.removeEventListener("abort", stopped);
            input.setRawMode?.(false);
            input.pause();
            resolve(key);
        };
        const read = (chunk: Buffer | string) => {
            clearTimeout(alone);
            const typed = firstKey(rest + String(chunk));
            rest = typed.rest;

            if (typed.key) {
                done(typed.key);
            } else if (rest) {
                alone = setTimeout(() => done("leave"), ESCAPE_MS);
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
