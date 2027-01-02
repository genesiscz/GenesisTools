/**
 * What the integrations may read, one row for each: on or off, and for every name that the source has (a meeting project,
 * a repository) the work project that takes its items, or "Not read". The names come from a look that writes nothing.
 */
import { InlineError, ReadError } from "@app/work/ui/components/Failure";
import { LoadingRows } from "@app/work/ui/components/notes";
import { IntakeProblem, type IntakeReportRow, readIntegration } from "@app/work/ui/features/ai-usage/intake-read";
import { DaemonTask, type DaemonTaskText } from "@app/work/ui/features/settings/DaemonTask";
import {
    guessProject,
    integrationWords,
    lookWords,
    namesToChoose,
    namesWith,
    projectsToOffer,
    readerWords,
    switchChange,
    switchesOf,
    switchWords,
    withScope,
} from "@app/work/ui/features/settings/outside-model";
import { Choice, CONTROL_CLASS, FoldSetting } from "@app/work/ui/features/settings/parts";
import { type AiChange, ReaderSetting } from "@app/work/ui/features/settings/ReaderSetting";
import { workQuery, writeWork } from "@app/work/ui/lib/hooks";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SafeJSON } from "@genesiscz/utils/json";
import { Switch } from "@genesiscz/utils/ui/components/switch";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { APPROVAL_LEVELS, type IntegrationRow } from "@genesiscz/utils/work/integrations/shapes";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

const TASK: DaemonTaskText = {
    name: "integrations",
    label: "Who reads them",
    running: "The daemon task work-intake reads the ones that are on every 5 minutes.",
    missing: "No daemon task reads them yet, so nothing comes in by itself.",
    unknown: "The daemon config cannot be read, so it is not known whether a task reads them.",
    command: toolCommand("work", "intake-install"),
    install: "intakeInstall",
    uninstall: "intakeUninstall",
    question: "Stop reading the integrations?",
    stops: "Nothing comes in by itself on this Mac until you install it again. The items and the setup stay.",
    failed: "The task could not be uninstalled",
};
/** An item of some integrations ends by itself, and that is the work of the task of the triggers. */
const END_TASK: DaemonTaskText = {
    name: "integrations",
    label: "Who ends their items",
    running: "The daemon task work-triggers ends an item once you answered or closed it outside.",
    missing: "No daemon task runs the triggers, so an item stays open after you answered or closed it outside.",
    unknown: "The daemon config cannot be read, so it is not known whether a task ends their items.",
    command: toolCommand("work", "triggers-install"),
    install: "triggersInstall",
    uninstall: "triggersUninstall",
    question: "Uninstall the trigger checks?",
    stops: "Trigger checks and reminders stop on this Mac until you install them again.",
    failed: "The trigger checks could not be uninstalled",
};
const READ = workQuery("integrations", {});
const TRIGGERS = workQuery("triggers", {});
/** More titles than this end with a number. */
const PREVIEWS = 6;
/** A longer list gets a field that filters it. */
const LONG_LIST = 12;

export function IntegrationsSettings() {
    const read = useQuery(READ);
    const projects = useQuery(workQuery("projects", {}));
    const triggers = useQuery(TRIGGERS);

    // The selectors offer the projects, so without that read there is nothing to choose from.
    if (read.isPending || projects.isPending) {
        return <LoadingRows />;
    }

    if (read.data === undefined) {
        return <ReadError what="The integrations" read={read} className="px-[var(--work-pad-x)] py-2.5" />;
    }

    if (projects.data === undefined) {
        return <ReadError what="The projects" read={projects} className="px-[var(--work-pad-x)] py-2.5" />;
    }

    const ends = read.data.integrations.some((row) => row.enabled && row.watches);

    return (
        <>
            {read.isError && (
                <ReadError what="The integrations" read={read} className="px-[var(--work-pad-x)] py-2.5" />
            )}
            {projects.isError && (
                <ReadError what="The projects" read={projects} className="px-[var(--work-pad-x)] py-2.5" />
            )}
            {ends && triggers.isError && (
                <ReadError what="The trigger checks" read={triggers} className="px-[var(--work-pad-x)] py-2.5" />
            )}
            {read.data.integrations.map((row) => (
                <IntegrationSetting key={row.id} row={row} projects={projects.data} />
            ))}
            <DaemonTask text={TASK} scheduled={read.data.scheduled} readKey={READ.queryKey} />
            {ends && triggers.data !== undefined && triggers.data.scheduled !== true && (
                <DaemonTask text={END_TASK} scheduled={triggers.data.scheduled} readKey={TRIGGERS.queryKey} />
            )}
        </>
    );
}

interface Change {
    enabled?: boolean;
    project?: string;
    scopes?: Record<string, string>;
    approvals?: Record<string, IntegrationRow["actions"][number]["level"]>;
    ai?: AiChange;
    settings?: Record<string, boolean>;
}

/** "off" holds for the owner's own comments too, so the words name who sends. */
const LEVELS = { allow: "Agents send at once", ask: "Agents ask me first", off: "Nobody sends" };

function IntegrationSetting({ row, projects }: { row: IntegrationRow; projects: readonly string[] }) {
    const client = useQueryClient();
    const change = useMutation({
        // The writes of one row run in the order they were made, so the last choice is the one that stays.
        scope: { id: `integration:${row.id}` },
        mutationFn: async (params: Change) => {
            await writeWork(client, "integrationUse", { params: { integration: row.id, ...params } });
            await client.refetchQueries({ queryKey: READ.queryKey });
        },
    });
    const look = useMutation({
        scope: { id: `integration:${row.id}` },
        mutationFn: (_made: string) => readIntegration(client, row.id, { dryRun: true }),
    });
    // A preview says what a read does with the settings it was made with, so a later change takes it away.
    const reader = row.ai && { ...row.ai, today: 0 };
    const made = SafeJSON.stringify([row.enabled, row.project, row.scopes, row.settings, reader]);
    const preview = look.variables === made ? look.data : undefined;
    /** A name that was just taken out stays in the list, so one wrong click is undone where it was made. */
    const [takenOut, setTakenOut] = useState<string[]>([]);
    const names = namesToChoose(row, [...(look.data?.unnamed ?? []), ...takenOut]);
    const named = Object.keys(row.scopes).length;
    const [filter, setFilter] = useState("");
    const shown = namesWith(names, filter);

    return (
        <FoldSetting
            name="integrations"
            label={row.label}
            detail={integrationWords(row)}
            keywords={[row.id, ...switchWords(row.id)].join(" ")}
            control={({ open, show }) =>
                named === 0 && !row.enabled ? (
                    // Nothing is named, so there is nothing to turn on: the way there stands in the switch's place.
                    !open && (
                        <Button size="sm" onClick={show} data-integration-setup={row.id}>
                            Set up
                        </Button>
                    )
                ) : (
                    <Switch
                        aria-label={`Read ${row.label}`}
                        checked={row.enabled}
                        disabled={change.isPending}
                        onCheckedChange={(enabled) => change.mutate({ enabled })}
                    />
                )
            }
            status={<InlineError error={change.error ?? look.error} typed={false} />}
        >
            <div className="flex flex-col gap-3" data-integration={row.id}>
                <div className="flex flex-wrap items-center gap-3">
                    <Button
                        size="sm"
                        aria-busy={look.isPending}
                        aria-disabled={look.isPending}
                        onClick={() => {
                            if (!look.isPending) {
                                look.mutate(made);
                            }
                        }}
                        data-integration-look=""
                    >
                        {look.isPending ? "Looking…" : "Look what is there"}
                    </Button>
                    {named === 0 && !row.enabled && (
                        <span className="text-[0.75rem] text-muted-foreground">
                            {names.length === 0
                                ? "Look first, then give at least one name a project."
                                : "Give at least one name a project."}
                        </span>
                    )}
                </div>
                {/* A field with text stays, also for a shorter list: its text still filters. */}
                {(names.length > LONG_LIST || filter !== "") && (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <input
                            type="search"
                            className={`${CONTROL_CLASS} min-w-0 flex-1`}
                            placeholder={`Filter ${names.length} names`}
                            aria-label={`Filter the names of ${row.label}`}
                            value={filter}
                            onChange={(event) => setFilter(event.currentTarget.value)}
                        />
                        {filter.trim() !== "" && (
                            <span className="text-[0.75rem] text-muted-foreground" aria-live="polite">
                                {shown.length === 0
                                    ? "No name has these letters"
                                    : `${shown.length} of ${names.length}`}
                            </span>
                        )}
                    </div>
                )}
                {shown.length > 0 && (
                    <ul
                        className="flex max-h-72 flex-col gap-1 overflow-y-auto"
                        aria-label={`What ${row.label} may read`}
                    >
                        {shown.map((name) => (
                            <li key={name} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.8125rem]">
                                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{name}</span>
                                <select
                                    className={CONTROL_CLASS}
                                    aria-label={`Items of ${name} go to`}
                                    value={row.scopes[name]?.project ?? ""}
                                    disabled={change.isPending}
                                    onChange={(event) => {
                                        const project = event.currentTarget.value;
                                        const scopes = withScope(row, name, project);

                                        if (project === "") {
                                            setTakenOut((before) => [...before, name]);
                                        }

                                        // The setup needs a project of its own; the first one named is as good as any.
                                        change.mutate({
                                            scopes,
                                            ...(row.project === null && project !== "" ? { project } : {}),
                                        });
                                    }}
                                >
                                    <option value="">Not read</option>
                                    {projectsToOffer(projects, row.scopes[name]?.project).map((project) => (
                                        <option key={project} value={project}>
                                            {project === guessProject(name, projects)
                                                ? `${project} (same name)`
                                                : project}
                                        </option>
                                    ))}
                                </select>
                            </li>
                        ))}
                    </ul>
                )}
                {/* A setup without a project holds nothing yet, so there is no choice to keep: only how it would read. */}
                {row.ai !== null && row.project === null && (
                    <p className="text-[0.75rem] text-muted-foreground">{readerWords(row.ai)}</p>
                )}
                {row.ai !== null && row.project !== null && (
                    <ReaderSetting
                        label={row.label}
                        ai={row.ai}
                        disabled={change.isPending}
                        onChange={(ai) => change.mutateAsync({ ai })}
                    />
                )}
                {switchesOf(row).map(({ key, label, detail, checked, off }) => (
                    <div key={key} className="flex items-start gap-3 text-[0.8125rem]" data-integration-switch={key}>
                        <div className="min-w-0 flex-1">
                            <p className="leading-5">{label}</p>
                            <p id={`${row.id}-${key}-words`} className="text-[0.75rem] leading-4 text-muted-foreground">
                                {detail}
                                {off !== null && <span className="work-tone-warn"> {off}</span>}
                            </p>
                        </div>
                        <Switch
                            aria-label={label}
                            aria-describedby={`${row.id}-${key}-words`}
                            checked={checked}
                            disabled={off !== null || change.isPending}
                            onCheckedChange={(on) => change.mutate(switchChange(key, on))}
                        />
                    </div>
                ))}
                {row.project !== null &&
                    row.actions.map(({ id, level }) => (
                        <div key={id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.8125rem]">
                            <span className="min-w-0 flex-1">
                                A {id} to {row.label}
                            </span>
                            <Choice
                                label={`Who sends a ${id} to ${row.label}`}
                                list={APPROVAL_LEVELS}
                                labels={LEVELS}
                                value={level}
                                onChange={(next) => change.mutate({ approvals: { [id]: next } })}
                            />
                        </div>
                    ))}
                {/* With names to choose, "nobody named" says no more than the list; a source problem does. */}
                {preview !== undefined && (named > 0 || names.length === 0 || !preview.nothingNamed) && (
                    <LookResult report={preview} />
                )}
                {row.ai !== null && row.project !== null && (
                    <Link
                        to="/ai"
                        search={{ source: `integration:${row.id}` }}
                        className="work-link self-start px-0 text-xs underline"
                    >
                        AI runs of {row.label}
                    </Link>
                )}
            </div>
        </FoldSetting>
    );
}

function LookResult({ report }: { report: IntakeReportRow }) {
    if (report.problem !== null) {
        return <IntakeProblem report={report} />;
    }

    const { preview } = report;

    return (
        <div className="text-[0.75rem] text-muted-foreground" data-integration-preview="">
            <p>{lookWords(report)}</p>
            <ul>
                {preview.slice(0, PREVIEWS).map(({ title, project, place }) => (
                    <li key={`${place}\u0000${title}`} className="truncate" title={title}>
                        {title}{" "}
                        <span className="opacity-70">
                            ({place}, to {project})
                        </span>
                    </li>
                ))}
                {preview.length > PREVIEWS && <li>and {preview.length - PREVIEWS} more</li>}
            </ul>
        </div>
    );
}
