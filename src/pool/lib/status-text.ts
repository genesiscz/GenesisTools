import { basename } from "node:path";
import { formatClock, formatCount, formatDuration } from "@genesiscz/utils/format";
import {
    given,
    isFeltIn,
    type Line,
    type PoolConfig,
    type PoolTrial,
    type RoomNow,
    roomBeside,
    type Ticket,
} from "@genesiscz/utils/pool";
import { formatTable } from "@genesiscz/utils/table";
import type { LookMemory } from "./look";

export interface StatusInput {
    config: PoolConfig;
    /** The `off` file is there, or this is no Mac. */
    isOff: boolean;
    room: RoomNow;
    line: Line;
    memory: LookMemory;
    trials: readonly PoolTrial[];
    now: number;
}

/** Who has a trial, until when, and on whose words. */
export function trialLines(trials: readonly PoolTrial[]): string[] {
    return trials.map(({ session, state, until, by, words }) => {
        const reason = words ? `, on your words: "${words.quote}"` : "";
        return `  ${session}  ${state} until ${formatClock(until, { date: "short" })}, started by ${by === "agent" ? "an agent" : "you"}${reason}`;
    });
}

function headline({ config, isOff, room, line, trials }: StatusInput): string {
    const { state } = config.policy;

    if (config.problem) {
        return `Pool off, because its config cannot be used: ${config.problem}`;
    }

    if (state === "off" || isOff) {
        return trials.length > 0
            ? `Pool off, and on trial for ${formatCount(trials.length, "session")}:\n${trialLines(trials).join("\n")}`
            : "Pool off. Every command runs as without it.";
    }

    const felt = given(line.running.filter((job) => isFeltIn(job, room.room)));
    const mode = `Mode ${room.mode.name}: ${room.because}.`;
    const counts =
        `${given(line.running)} of ${room.room.cores} cores given, ` +
        `${felt} of the ${room.room.felt} that you can feel.`;
    return state === "on"
        ? `Pool on. ${mode} ${counts}`
        : `Pool yields: builds step back, and one key goes to one job. No job gets a number yet. ${mode} ${counts}`;
}

const folderOf = (job: Ticket): string =>
    basename(job.folder.replace(/\/(\.build|src\/macos\/Genesis(Tools|Kit))$/, ""));

/** "stepped back": it started while nobody was there, and the person is back. */
const classOf = (job: Ticket, room: RoomNow["room"]): string =>
    job.exact ? "exact numbers" : job.felt && !isFeltIn(job, room) ? "stepped back" : job.class;

function runs(line: Line, room: RoomNow["room"], now: number): string {
    const rows = line.running.map((job) => [
        String(job.owner.pid),
        job.shown,
        `${job.cores} of ${job.wanted}`,
        formatDuration(now - (job.startedAt ?? now)),
        classOf(job, room),
        folderOf(job),
    ]);
    return rows.length > 0
        ? formatTable(rows, ["RUNS", "COMMAND", "CORES", "SINCE", "CLASS", "FOLDER"])
        : "RUNS  nothing";
}

function waits(line: Line, now: number): string {
    const rows = line.waiting.map((job, at) => {
        // Who has the key, else who stands in front for it: never the job itself.
        const holder =
            line.running.find(({ key }) => key === job.key) ??
            line.waiting.slice(0, at).find(({ key }) => key === job.key);
        return [
            String(job.owner.pid),
            job.shown,
            formatDuration(now - job.askedAt),
            holder ? `${holder.owner.pid} has the turn ${job.key}` : `the turn ${job.key}, which is free now`,
        ];
    });
    return rows.length > 0 ? formatTable(rows, ["WAITS", "COMMAND", "SINCE", "BEHIND"]) : "WAITS  nobody";
}

/** `tools pool`: who runs, who waits and for what. It reads only: a job that ended is left out here. */
export function statusText(input: StatusInput): string {
    const { line, memory, now } = input;
    const { last } = memory;
    const skipped = Object.values(memory.skipped).reduce((sum, { times }) => sum + times, 0);
    const missed = Object.values(memory.missed).filter(({ kind }) => kind === null).length;
    const parts = [headline(input)];

    if (line.running.length + line.waiting.length > 0 || !headline(input).startsWith("Pool off.")) {
        parts.push(runs(line, roomBeside(input.room.room, line.running), now), waits(line, now));
    }

    if (last) {
        parts.push(
            `Last look ${formatClock(new Date(last.at))}: a small loop took ${last.felt.loopMs.toFixed(1)} ms (mode ${last.mode}).`
        );
    }

    if (skipped > 0) {
        parts.push(`${formatCount(skipped, "command")} switched the pool off for itself in the last 30 days.`);
    }

    if (missed > 0) {
        parts.push(`${formatCount(missed, "heavy program")} without a row in the last 30 days.`);
    }

    return parts.join("\n\n");
}
