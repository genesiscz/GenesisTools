import { formatDuration } from "@genesiscz/utils/format";
import { shortenHomePaths } from "@genesiscz/utils/paths";
import type { AppBuildLine, SlotLine } from "./app";

const placeOf = (cwd: string | undefined): string => (cwd ? ` in ${shortenHomePaths(cwd)}` : "");

/** One row for each job of one line: who has it, then the ones that wait, the next one first. */
function slotText({ holder, callers }: SlotLine, has: string, now: number): string[] {
    const own = callers.filter((caller) => caller.pid === holder?.pid);
    // One process can stand in the line twice: the ticket that holds is the running one.
    const running = own.find((caller) => caller.holds) ?? own[0];
    const waiting = callers.filter((caller) => caller !== running);
    const rows = waiting.map(({ pid, at, isNext, cwd, command }, index) => {
        const mark = isNext ? " (put in front)" : "";
        return `${index + 1}. process ${pid}${mark}, waits ${formatDuration(now - at)}${placeOf(cwd)}: ${command ?? "unknown"}`;
    });

    return holder
        ? [`${has}: process ${holder.pid}${placeOf(running?.cwd)}: ${holder.command ?? "unknown"}`, ...rows]
        : rows;
}

export const APP_BUILD_SLOT_FREE = "The app build slot is free.";

/**
 * The slot of the Mac first, with the sentences that other sessions' scripts read, then the trees. A tree whose only job
 * is the one that has the slot says nothing new.
 */
export function appBuildLineText({ holder, callers, trees }: AppBuildLine, now: number): string[] {
    const slot = slotText({ holder, callers }, "Has the slot", now);
    // Without a holder of the slot nothing is said yet, so every tree stays, also one with a lone waiter.
    const busy = trees.filter((tree) => !holder || tree.holder?.pid !== holder.pid || tree.callers.length > 1);
    const free = slot.length === 0 ? [APP_BUILD_SLOT_FREE] : [];

    return [
        ...free,
        ...slot,
        ...busy.flatMap((tree) => slotText(tree, `Builds or tests ${shortenHomePaths(tree.tree)}`, now)),
    ];
}
