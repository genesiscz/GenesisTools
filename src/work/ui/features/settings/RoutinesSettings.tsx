/** The routines, one row for each: on or off, when, where it is told, and its text now without sending it. */
import { InlineError, ReadError } from "@app/work/ui/components/Failure";
import { LoadingRows } from "@app/work/ui/components/notes";
import { DaemonTask, type DaemonTaskText } from "@app/work/ui/features/settings/DaemonTask";
import { DAYS, routineWords } from "@app/work/ui/features/settings/outside-model";
import { CONTROL_CLASS, NumberField, Setting } from "@app/work/ui/features/settings/parts";
import { workQuery, writeWork } from "@app/work/ui/lib/hooks";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SafeJSON } from "@genesiscz/utils/json";
import { ChipGroup } from "@genesiscz/utils/ui/arc/chip-group/chip-group";
import { Switch } from "@genesiscz/utils/ui/components/switch";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { ROUTINE_TARGETS, type RoutineRow, type RoutineTarget } from "@genesiscz/utils/work/routines/shapes";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

const TASK: DaemonTaskText = {
    name: "routines",
    label: "Who tells them",
    running: "The daemon task work-routines looks every 5 minutes which routine is due.",
    missing: "No daemon task tells them yet, so nothing is told by itself.",
    unknown: "The daemon config cannot be read, so it is not known whether a task tells them.",
    command: toolCommand("work", "routines-install"),
    install: "routinesInstall",
    uninstall: "routinesUninstall",
    question: "Stop the routines?",
    stops: "Nothing is told by itself on this Mac until you install it again. The routines stay.",
    failed: "The task could not be uninstalled",
};
const READ = workQuery("routines", {});
const TARGET_LABEL: Record<RoutineTarget, string> = {
    inbox: "Widget inbox",
    note: "Vault note",
    system: "Banner",
    phone: "Phone",
    telegram: "Telegram",
    say: "Voice",
};

export function RoutinesSettings() {
    const read = useQuery(READ);

    if (read.isPending) {
        return <LoadingRows />;
    }

    if (read.data === undefined) {
        return <ReadError what="The routines" read={read} className="px-[var(--work-pad-x)] py-2.5" />;
    }

    return (
        <>
            {read.isError && <ReadError what="The routines" read={read} className="px-[var(--work-pad-x)] py-2.5" />}
            {read.data.routines.map((row) => (
                <RoutineSetting key={row.id} row={row} />
            ))}
            <DaemonTask text={TASK} scheduled={read.data.scheduled} readKey={READ.queryKey} />
        </>
    );
}

interface Change {
    enabled?: boolean;
    at?: string;
    days?: number[];
    minutesBefore?: number;
    reads?: string[];
    deliver?: RoutineTarget[];
}

const UNTOUCHED = /^untouched(?::(\d+))?$/;

/** How long a find waits before this routine names it; null for a routine that lists none. */
function untouchedDays(reads: readonly string[]): number | null {
    const found = reads.map((read) => UNTOUCHED.exec(read)).find((match) => match !== null);
    return found ? Number(found[1] ?? 7) : null;
}

function RoutineSetting({ row }: { row: RoutineRow }) {
    const client = useQueryClient();
    // The writes and the runs of one row go in the order they were made, so the last choice is the one that stays.
    const scope = { id: `routine:${row.id}` };
    const writes = ["routineSet", row.id];
    const change = useMutation({
        mutationKey: writes,
        scope,
        mutationFn: async (params: Change) => {
            await writeWork(client, "routineSet", { params: { routine: row.id, ...params } });
            await client.refetchQueries({ queryKey: READ.queryKey });
        },
    });
    // What is chosen and not saved yet: the controls show it, so the next choice starts from it.
    const pending = useMutationState({
        filters: { mutationKey: writes, status: "pending" },
        select: (mutation) => mutation.state.variables as Change,
    });
    const chosen: RoutineRow = Object.assign({}, row, ...pending);
    // A text says what a run did with the settings it was made with, so a later change takes it away.
    const made = SafeJSON.stringify([chosen.at, chosen.days, chosen.minutesBefore, chosen.reads, chosen.deliver]);
    const run = useMutation({
        scope,
        mutationFn: async ({ dryRun }: { dryRun: boolean; made: string }) => {
            const reply = await writeWork(client, "routinesRun", { params: { routine: row.id }, call: { dryRun } });
            return { dryRun, report: reply.data.reports[0] };
        },
    });
    const start = (dryRun: boolean) => {
        if (!run.isPending) {
            run.mutate({ dryRun, made });
        }
    };
    const shown = run.variables?.made === made ? run.data : undefined;
    const days = untouchedDays(chosen.reads);

    return (
        <Setting name="routines" label={row.label} detail={routineWords(row)} keywords={row.id} wide>
            <div className="flex flex-col gap-2" data-routine={row.id}>
                <div className="flex flex-wrap items-center gap-3">
                    <Switch
                        aria-label={`Tell ${row.label}`}
                        checked={chosen.enabled}
                        disabled={change.isPending}
                        onCheckedChange={(enabled) => change.mutate({ enabled })}
                    />
                    {chosen.at !== null && (
                        <ClockField
                            label={`Time of ${row.label}`}
                            value={chosen.at}
                            onCommit={(at) => change.mutate({ at })}
                        />
                    )}
                    {chosen.minutesBefore !== null && (
                        <NumberField
                            label={`Minutes before a meeting for ${row.label}`}
                            value={chosen.minutesBefore}
                            min={5}
                            max={120}
                            unit="minutes before"
                            onCommit={(minutesBefore) => change.mutate({ minutesBefore })}
                        />
                    )}
                    {days !== null && (
                        <NumberField
                            label={`Days without a touch before ${row.label} names a find`}
                            value={days}
                            min={1}
                            max={999}
                            unit="days untouched"
                            onCommit={(count) =>
                                change.mutate({
                                    reads: chosen.reads.map((read) =>
                                        UNTOUCHED.test(read) ? `untouched:${count}` : read
                                    ),
                                })
                            }
                        />
                    )}
                    <Button
                        variant="ghost"
                        size="sm"
                        aria-busy={run.isPending}
                        onClick={() => start(true)}
                        data-routine-show=""
                    >
                        Show the text
                    </Button>
                    <Button
                        variant="ghost"
                        size="sm"
                        aria-busy={run.isPending}
                        onClick={() => start(false)}
                        data-routine-tell=""
                    >
                        Tell me now
                    </Button>
                </div>
                {chosen.at !== null && (
                    <ChipGroup
                        label={`Days of ${row.label}`}
                        options={DAYS}
                        value={(chosen.days ?? DAYS.map(({ value }) => Number(value))).map(String)}
                        onValueChange={(picked) => {
                            // A routine with no day would be off without saying so: the switch does that.
                            if (picked.length > 0) {
                                change.mutate({ days: picked.map(Number).sort((a, b) => a - b) });
                            }
                        }}
                    />
                )}
                <ChipGroup
                    label={`Where ${row.label} is told`}
                    options={ROUTINE_TARGETS.map((value) => ({ value, label: TARGET_LABEL[value] }))}
                    value={chosen.deliver}
                    onValueChange={(picked) => {
                        const deliver = ROUTINE_TARGETS.filter((target) => picked.includes(target));

                        if (deliver.length > 0) {
                            change.mutate({ deliver });
                        }
                    }}
                />
                {shown !== undefined && (
                    <p
                        className="whitespace-pre-wrap border-l border-[var(--work-hairline)] pl-3 text-[0.75rem] text-muted-foreground"
                        data-routine-text=""
                    >
                        {shown.report?.problem ??
                            (shown.report?.text == null
                                ? "There is nothing to tell now."
                                : shown.dryRun
                                  ? shown.report.text
                                  : `Told: ${shown.report.to.map((target) => TARGET_LABEL[target]).join(", ")}.`)}
                    </p>
                )}
                <InlineError error={change.error ?? run.error} typed={false} />
            </div>
        </Setting>
    );
}

/** A time of the day, written on Enter or when the field loses focus, never on each key. Escape puts it back. */
function ClockField({ label, value, onCommit }: { label: string; value: string; onCommit: (value: string) => void }) {
    const [draft, setDraft] = useState<string>();
    const commit = () => {
        if (draft !== undefined && draft !== "" && draft !== value) {
            onCommit(draft);
        }

        setDraft(undefined);
    };

    return (
        <input
            type="time"
            aria-label={label}
            className={CONTROL_CLASS}
            value={draft ?? value}
            onChange={(event) => setDraft(event.currentTarget.value)}
            onBlur={commit}
            onKeyDown={(event) => {
                if (event.key === "Enter") {
                    commit();
                } else if (event.key === "Escape") {
                    setDraft(undefined);
                }
            }}
        />
    );
}
