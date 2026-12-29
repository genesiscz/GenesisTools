import { byTenPercent, type ProgressListener, percentOf } from "@genesiscz/utils/progress";
import { progress as progressBar } from "@genesiscz/utils/prompts/p";

export interface ProgressReporter {
    onProgress: ProgressListener;
    /** Ends the bar of a terminal. Call it when the work ends, also after a failure. */
    stop(): void;
}

/**
 * Shows the progress of a long command on stderr: a bar for each step in a terminal, and a plain line per 10% elsewhere,
 * so an agent that reads the output sees that the command is alive. stdout keeps only the result.
 */
export function createProgressReporter(): ProgressReporter {
    if (!process.stderr.isTTY) {
        return {
            onProgress: byTenPercent((event) => {
                process.stderr.write(`${event.message}: ${percentOf(event)}%\n`);
            }),
            stop: () => {},
        };
    }

    let bar: ReturnType<typeof progressBar> | null = null;
    let step = "";
    let shown = 0;

    const end = () => {
        bar?.stop(step);
        bar = null;
    };

    return {
        onProgress: (event) => {
            if (event.message !== step || !bar) {
                end();
                step = event.message;
                shown = 0;
                bar = progressBar({ max: 100, style: "heavy" });
                bar.start(step);
            }

            const percent = percentOf(event);
            bar.advance(Math.max(0, percent - shown), `${step}: ${percent}%`);
            shown = Math.max(shown, percent);
        },
        stop: end,
    };
}
