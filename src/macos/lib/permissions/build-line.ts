import { formatDuration } from "@genesiscz/utils/format";
import { shortenHomePaths } from "@genesiscz/utils/paths";
import type { AppBuildLine } from "./app";

const placeOf = (cwd: string | undefined): string => (cwd ? ` in ${shortenHomePaths(cwd)}` : "");

/** One row for each job of the line: who has the slot, then the ones that wait, the next one first. */
export function appBuildLineText({ holder, callers }: AppBuildLine, now: number): string[] {
    const running = callers.find((caller) => caller.pid === holder?.pid);
    const waiting = callers.filter((caller) => caller !== running);
    const rows = waiting.map(({ pid, at, isNext, cwd, command }, index) => {
        const mark = isNext ? " (put in front)" : "";
        return `${index + 1}. process ${pid}${mark}, waits ${formatDuration(now - at)}${placeOf(cwd)}: ${command ?? "unknown"}`;
    });

    return holder
        ? [`Has the slot: process ${holder.pid}${placeOf(running?.cwd)}: ${holder.command ?? "unknown"}`, ...rows]
        : rows;
}
