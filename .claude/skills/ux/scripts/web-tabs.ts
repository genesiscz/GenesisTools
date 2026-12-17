#!/usr/bin/env bun
/**
 * Two read-only checks on the open tabs of a browser that listens on a DevTools port, for the many-copies pass of
 * references/web.md.
 *
 *   listeners: for every tab whose address holds <match>, how many listeners the window and the document carry for
 *              each event. A tab whose main thread is busy does not answer; the line says so.
 *   pause:     for one tab that does not answer, where its main thread is, sampled a few times with the debugger.
 *
 * Usage: bun .claude/skills/ux/scripts/web-tabs.ts listeners --port <n> --match <part of the address>
 *        bun .claude/skills/ux/scripts/web-tabs.ts pause --port <n> --target <target id> [--samples 4]
 *
 * It changes nothing in a tab: it adds no listener, writes no storage and never reloads.
 */
import { SafeJSON } from "@genesiscz/utils/json";

interface PageTarget {
    id: string;
    type: string;
    url: string;
    title: string;
    webSocketDebuggerUrl?: string;
}

interface CallFrame {
    functionName: string;
    url: string;
    location: { lineNumber: number; columnNumber: number };
}

interface Reply {
    result?: { result?: { value?: unknown }; callFrames?: CallFrame[] };
    error?: { message: string };
    params?: { callFrames: CallFrame[] };
}

const ANSWER_MS = 5000;

const COUNT_LISTENERS = `(() => {
    const count = (target) => Object.fromEntries(Object.entries(getEventListeners(target)).map(([name, list]) => [name, list.length]));
    return JSON.stringify({ hidden: document.visibilityState === "hidden", window: count(window), document: count(document) });
})()`;

function flag(argv: string[], name: string): string | undefined {
    const at = argv.indexOf(name);
    return at >= 0 ? argv[at + 1] : undefined;
}

async function pages(port: number): Promise<PageTarget[]> {
    const response = await fetch(`http://127.0.0.1:${port}/json`);
    const targets: PageTarget[] = await response.json();
    return targets.filter((target) => target.type === "page" && target.webSocketDebuggerUrl !== undefined);
}

/** One DevTools connection to one tab: `send` answers with the reply, or with undefined after `ANSWER_MS`. */
function connect(url: string): Promise<{
    send: (method: string, params?: Record<string, unknown>) => Promise<Reply | undefined>;
    next: (event: string) => Promise<Reply | undefined>;
    close: () => void;
}> {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(url);
        const waiting = new Map<number, (reply: Reply | undefined) => void>();
        const events = new Map<string, (reply: Reply | undefined) => void>();
        let last = 0;

        socket.onerror = () => reject(new Error(`no DevTools connection to ${url}`));
        socket.onmessage = (message) => {
            const reply = SafeJSON.parse(String(message.data), { strict: true });
            if (typeof reply.id === "number") {
                waiting.get(reply.id)?.(reply);
                waiting.delete(reply.id);
                return;
            }

            if (typeof reply.method === "string") {
                events.get(reply.method)?.(reply);
                events.delete(reply.method);
            }
        };

        socket.onopen = () => {
            resolve({
                send: (method, params = {}) =>
                    new Promise((answer) => {
                        const id = ++last;
                        const timer = setTimeout(() => {
                            waiting.delete(id);
                            answer(undefined);
                        }, ANSWER_MS);
                        waiting.set(id, (reply) => {
                            clearTimeout(timer);
                            answer(reply);
                        });
                        socket.send(SafeJSON.stringify({ id, method, params }));
                    }),
                next: (event) =>
                    new Promise((answer) => {
                        const timer = setTimeout(() => {
                            events.delete(event);
                            answer(undefined);
                        }, ANSWER_MS);
                        events.set(event, (reply) => {
                            clearTimeout(timer);
                            answer(reply);
                        });
                    }),
                close: () => socket.close(),
            });
        };
    });
}

async function listeners(port: number, match: string): Promise<void> {
    const tabs = (await pages(port)).filter((target) => target.url.includes(match));
    if (tabs.length === 0) {
        console.log(`No open tab has "${match}" in its address on port ${port}.`);
        return;
    }

    for (const tab of tabs) {
        const tabConnection = await connect(tab.webSocketDebuggerUrl ?? "");
        const reply = await tabConnection.send("Runtime.evaluate", {
            expression: COUNT_LISTENERS,
            includeCommandLineAPI: true,
            returnByValue: true,
        });
        tabConnection.close();
        const value = reply?.result?.result?.value;
        const answer =
            typeof value === "string"
                ? value
                : `no answer in ${ANSWER_MS / 1000} s: the main thread is busy. Run: pause --port ${port} --target ${tab.id}`;
        console.log(`${tab.url}\n  ${answer}`);
    }
}

async function pause(port: number, target: string, samples: number): Promise<void> {
    const tab = (await pages(port)).find((candidate) => candidate.id === target);
    if (tab === undefined) {
        console.log(`No tab with the target id ${target} on port ${port}.`);
        return;
    }

    const tabConnection = await connect(tab.webSocketDebuggerUrl ?? "");
    await tabConnection.send("Debugger.enable");

    for (let sample = 1; sample <= samples; sample++) {
        const paused = tabConnection.next("Debugger.paused");
        void tabConnection.send("Debugger.pause");
        const frames = (await paused)?.params?.callFrames;
        if (frames === undefined) {
            console.log(`sample ${sample}: not paused in ${ANSWER_MS / 1000} s (the tab is idle, or it is gone)`);
            continue;
        }

        console.log(`sample ${sample}: ${frames.length} frames deep`);
        for (const frame of frames.slice(0, 25)) {
            const where = frame.url.replace(/^https?:\/\/[^/]+/, "").replace(/\?.*$/, "");
            console.log(`  ${frame.functionName || "(anonymous)"} ${where}:${frame.location.lineNumber + 1}`);
        }

        await tabConnection.send("Debugger.resume");
        await Bun.sleep(150);
    }

    await tabConnection.send("Debugger.disable");
    tabConnection.close();
}

if (import.meta.main) {
    const [command, ...rest] = process.argv.slice(2);
    const port = Number(flag(rest, "--port"));
    const match = flag(rest, "--match");
    const target = flag(rest, "--target");

    if (command === "listeners" && Number.isFinite(port) && match !== undefined) {
        await listeners(port, match);
    } else if (command === "pause" && Number.isFinite(port) && target !== undefined) {
        await pause(port, target, Number(flag(rest, "--samples") ?? 4));
    } else {
        console.error(
            "usage: bun web-tabs.ts listeners --port <n> --match <part of the address>\n       bun web-tabs.ts pause --port <n> --target <target id> [--samples 4]"
        );
        process.exit(1);
    }

    process.exit(0);
}
