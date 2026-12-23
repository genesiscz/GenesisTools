import type { LivePlanner } from "../computer-use/live-planner";

/** A planner without a model. It writes one reply for each round, at the pace of a model. */
export function scriptedPlanner(replies: string[][], lineMs = 30): LivePlanner {
    let turn = 0;
    return {
        async plan({ onText, signal, prompt }) {
            const start = performance.now();
            for (const line of replies[turn++] ?? ['stop "the script is over"']) {
                await Bun.sleep(lineMs);
                signal.throwIfAborted();
                onText(`${line}\n`);
            }

            return { firstTextMs: lineMs, totalMs: performance.now() - start, sentBytes: Buffer.byteLength(prompt) };
        },
        close() {},
    };
}
