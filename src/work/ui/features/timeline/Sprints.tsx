/**
 * The sprints of a project (w_jdvvcrif). The timeline shades the sprint that holds today, and this menu lists, adds,
 * changes and deletes them. A sprint is a named span of days; two sprints of one project never share a day, and the
 * store refuses an overlap with the name of the sprint it would cover. Every write can be undone.
 */
import { InlineError } from "@app/work/ui/components/Failure";
import { DateField } from "@app/work/ui/components/pickers";
import { formatDate, rangeOf } from "@app/work/ui/lib/dates";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { Popover, PopoverContent, PopoverTrigger } from "@genesiscz/utils/ui/components/popover";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { WorkResults } from "@genesiscz/utils/work/handlers";
import { useQuery } from "@tanstack/react-query";
import { Button, IconButton } from "@ui/vitrinka/atoms/button";
import { Flag, Pencil, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";
import { dayOf, isoOf, localToday } from "./timeline-model";

export type SprintRow = WorkResults["sprints"]["sprints"][number];

/** The sprint the chart shades, in day numbers. */
export interface SprintBand {
    name: string;
    start: number;
    end: number;
}

const NO_SPRINTS: readonly SprintRow[] = [];
const NEW = "new";
/** A first sprint runs two weeks from today. */
const FIRST_LENGTH = 14;
const FIELD_CLASS =
    "h-8 rounded-md border border-input bg-background px-2 text-sm outline-none focus:ring-1 focus:ring-ring";

/** The sprints of one project; none while the page shows several projects, because a band belongs to one. */
export function useSprints(project: string | undefined): readonly SprintRow[] {
    const read = useQuery({
        ...workQuery("sprints", { project: project ?? "" }, project === undefined ? undefined : { project }),
        enabled: project !== undefined,
    });

    return project === undefined ? NO_SPRINTS : (read.data?.sprints ?? NO_SPRINTS);
}

/** The sprint that holds today, as days the chart can place. */
export function sprintBand(sprints: readonly SprintRow[]): SprintBand | undefined {
    const current = sprints.find((one) => one.current);
    const start = dayOf(current?.start);
    const end = dayOf(current?.end);
    return current === undefined || start === undefined || end === undefined
        ? undefined
        : { name: current.name, start, end };
}

/** The next sprint a new one suggests: the day after the last one, as long as it, its number one higher. */
export function nextSprint(sprints: readonly SprintRow[], today = localToday()): { name: string; days: string } {
    const last = [...sprints].sort((a, b) => a.start.localeCompare(b.start)).at(-1);
    const lastStart = dayOf(last?.start);
    const lastEnd = dayOf(last?.end);

    if (last === undefined || lastStart === undefined || lastEnd === undefined) {
        return { name: "Sprint 1", days: `${isoOf(today)}/${isoOf(today + FIRST_LENGTH - 1)}` };
    }

    const start = Math.max(lastEnd + 1, today);
    const number = /(\d+)\s*$/.exec(last.name);
    const name = number === null ? "" : `${last.name.slice(0, number.index)}${Number(number[1]) + 1}`;
    return { name, days: `${isoOf(start)}/${isoOf(start + (lastEnd - lastStart))}` };
}

function daysLabel(sprint: Pick<SprintRow, "start" | "end">): string {
    return `${formatDate(sprint.start, "day")} to ${formatDate(sprint.end, "day")}`;
}

export function SprintsMenu({ project, sprints }: { project: string; sprints: readonly SprintRow[] }) {
    const current = sprints.find((one) => one.current);

    return (
        <Popover>
            <PopoverTrigger asChild>
                <Button
                    variant="ghost"
                    size="sm"
                    data-e2e="work-timeline-sprints"
                    title={
                        current === undefined
                            ? "No sprint holds today. List, add, change and delete the sprints of this project."
                            : `${current.name}: ${daysLabel(current)}. List, add, change and delete the sprints.`
                    }
                >
                    <Flag className="size-3.5" />
                    {current === undefined ? "Sprints" : `${current.name} · ends ${formatDate(current.end, "day")}`}
                </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-96 p-3">
                <SprintManager project={project} sprints={sprints} />
            </PopoverContent>
        </Popover>
    );
}

function SprintManager({ project, sprints }: { project: string; sprints: readonly SprintRow[] }) {
    const [editing, setEditing] = useState<string>();
    const remove = useWorkWrite("sprintDelete");
    const ordered = [...sprints].sort((a, b) => a.start.localeCompare(b.start));
    const changing = ordered.find((one) => one.id === editing);

    return (
        <div className="grid gap-2" data-sprints={project}>
            <div>
                <p className="m-0 text-sm font-medium">Sprints of {project}</p>
                <p className="m-0 text-xs text-muted-foreground">
                    The timeline shades the sprint that holds today. Two sprints of a project never share a day.
                </p>
            </div>
            {ordered.length === 0 ? (
                <p className="m-0 text-xs text-muted-foreground">
                    No sprints yet. A sprint is a named span of days, such as two weeks of planned work.
                </p>
            ) : (
                <ul className="m-0 flex max-h-72 list-none flex-col gap-0.5 overflow-y-auto p-0">
                    {ordered.map((sprint) => (
                        <li
                            key={sprint.id}
                            className={cn(
                                "flex items-center gap-2 rounded-md px-2 py-1 hover:bg-[var(--work-wash)]",
                                editing === sprint.id && "bg-[var(--work-wash)]"
                            )}
                            data-sprint={sprint.id}
                            data-editing={editing === sprint.id || undefined}
                        >
                            <span className="min-w-0 flex-1">
                                <span className="flex items-center gap-2 text-[0.8125rem] font-medium">
                                    <span className="min-w-0 truncate" title={sprint.name}>
                                        {sprint.name}
                                    </span>
                                    {sprint.current && (
                                        <span className="shrink-0 rounded-sm bg-[var(--work-wash-strong)] px-1 text-xs font-normal">
                                            now
                                        </span>
                                    )}
                                </span>
                                <span className="block text-xs text-muted-foreground">{daysLabel(sprint)}</span>
                            </span>
                            <IconButton
                                size="sm"
                                aria-label={`Change ${sprint.name}`}
                                title={`Change the name or the days of ${sprint.name}`}
                                icon={<Pencil className="size-3.5" />}
                                onClick={() => setEditing(sprint.id)}
                            />
                            <IconButton
                                size="sm"
                                aria-label={`Delete ${sprint.name}`}
                                title={`Delete ${sprint.name}; the items keep their days`}
                                icon={<Trash2 className="size-3.5" />}
                                disabled={remove.isPending}
                                onClick={() =>
                                    remove.mutate({ params: { sprint: sprint.id, project }, call: { project } })
                                }
                            />
                        </li>
                    ))}
                </ul>
            )}
            <InlineError error={remove.error} />
            {editing === NEW ? (
                <SprintForm project={project} next={nextSprint(ordered)} onDone={() => setEditing(undefined)} />
            ) : changing !== undefined ? (
                // The form sits under the list, so a long refusal is never cut by the list's scroll.
                <SprintForm
                    key={changing.id}
                    project={project}
                    sprint={changing}
                    onDone={() => setEditing(undefined)}
                />
            ) : (
                <div>
                    <Button size="sm" variant="secondary" onClick={() => setEditing(NEW)}>
                        Add a sprint
                    </Button>
                </div>
            )}
        </div>
    );
}

function SprintForm({
    project,
    sprint,
    next,
    onDone,
}: {
    project: string;
    /** The sprint to change; a new one when it is not given. */
    sprint?: SprintRow;
    next?: { name: string; days: string };
    onDone: () => void;
}) {
    const save = useWorkWrite("sprintSet");
    const [name, setName] = useState(sprint?.name ?? next?.name ?? "");
    const [days, setDays] = useState<string | undefined>(
        sprint === undefined ? next?.days : `${sprint.start}/${sprint.end}`
    );
    const [problem, setProblem] = useState<string>();

    const submit = (submitted: FormEvent<HTMLFormElement>): void => {
        submitted.preventDefault();
        const both = rangeOf(days);

        if (name.trim().length === 0) {
            setProblem("Name the sprint.");
            return;
        }

        if (both === undefined) {
            setProblem("Pick its first and last day in the day field above.");
            return;
        }

        setProblem(undefined);
        save.mutate(
            {
                params: {
                    ...(sprint === undefined ? {} : { id: sprint.id }),
                    project,
                    name: name.trim(),
                    start: both.start,
                    end: both.due,
                },
                call: { project },
            },
            { onSuccess: onDone }
        );
    };

    return (
        <form
            className="grid gap-2 rounded-md border border-[var(--work-hairline)] p-2"
            aria-label={sprint === undefined ? "Add a sprint" : `Change ${sprint.name}`}
            onSubmit={submit}
        >
            <input
                // The person pressed Add or Change to type here.
                autoFocus
                aria-label="Sprint name"
                placeholder="Sprint 51"
                className={FIELD_CLASS}
                value={name}
                onChange={(changed) => setName(changed.currentTarget.value)}
            />
            <DateField range value={days} onChange={(picked) => setDays(picked ?? undefined)} />
            <div className="flex gap-2">
                <Button size="sm" variant="primary" type="submit" disabled={save.isPending}>
                    {sprint === undefined ? "Add the sprint" : "Save"}
                </Button>
                <Button size="sm" variant="ghost" onClick={onDone}>
                    Cancel
                </Button>
            </div>
            <InlineError error={problem ?? save.error} />
        </form>
    );
}
