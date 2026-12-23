import { setPriority } from "node:os";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { clearOwnBackground } from "@genesiscz/utils/process/priority";
import { errorText } from "../shared";
import { type GuessEvent, runGuess } from "./guess";
import { type EngineJobTrigger, engineJobSchema } from "./job";
import { windowIsOpen } from "./open-window";

const { log } = logger.scoped("meetings-engine-jobs");

/**
 * What `nice` uses by default: the run gives way to normal processes, and its children inherit it. Darwin background is
 * no choice here: on a busy Mac it gave the diarizer 1.45 s of CPU in 231 s, and that worker is stopped after 240 s
 * (ADR 0087).
 */
const NICE = 10;

/**
 * One engine run in its own process (started by `execute.ts`). Events go out as JSON lines. The owner holds stdin
 * open: its end is the stop, so a run never outlives a service that crashed.
 */
async function main(meeting: string, trigger: EngineJobTrigger, serviceDir?: string): Promise<number> {
    const stop = new AbortController();
    void (async () => {
        for await (const _chunk of Bun.stdin.stream()) {
            // Nothing is said on stdin; only its end counts.
        }

        stop.abort(new Error("The engine run was stopped."));
    })();
    const tell = (event: GuessEvent) => {
        process.stdout.write(`${SafeJSON.stringify(event, { strict: true })}\n`);
    };
    clearOwnBackground();
    setPriority(NICE);

    try {
        tell({
            kind: "result",
            result: await runGuess({
                store: new MeetingStore(),
                meeting,
                trigger,
                windowOpen: () => windowIsOpen(serviceDir),
                signal: stop.signal,
                tell,
            }),
        });
        return 0;
    } catch (error) {
        log.warn({ error, meeting }, "engine run ended with an error");
        tell({ kind: "error", text: errorText(error) });
        return 1;
    }
}

if (import.meta.main) {
    const [, , meeting = "", trigger, serviceDir] = process.argv;
    const code = await main(meeting, engineJobSchema.shape.trigger.parse(trigger), serviceDir);
    process.exit(code);
}
