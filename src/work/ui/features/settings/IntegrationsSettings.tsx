/**
 * What the integrations may read, one row for each: on or off, and for every name that the source has (a meeting project,
 * a repository) the work project that takes its items, or "Not read". The names come from a look that writes nothing.
 */
import { InlineError, ReadError } from "@app/work/ui/components/Failure";
import { LoadingRows } from "@app/work/ui/components/notes";
import { DaemonTask, type DaemonTaskText } from "@app/work/ui/features/settings/DaemonTask";
import { guessProject, integrationWords, namesToChoose, withScope } from "@app/work/ui/features/settings/outside-model";
import { Choice, CONTROL_CLASS, Setting } from "@app/work/ui/features/settings/parts";
import { workQuery, writeWork } from "@app/work/ui/lib/hooks";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { Switch } from "@genesiscz/utils/ui/components/switch";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { APPROVAL_LEVELS, type IntakeRunResult, type IntegrationRow } from "@genesiscz/utils/work/integrations/shapes";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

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
const READ = workQuery("integrations", {});
/** More titles than this end with a number. */
const PREVIEWS = 6;

export function IntegrationsSettings() {
    const read = useQuery(READ);
    const projects = useQuery(workQuery("projects", {}));

    if (read.isPending) {
        return <LoadingRows />;
    }

    if (read.data === undefined) {
        return <ReadError what="The integrations" read={read} className="px-[var(--work-pad-x)] py-2.5" />;
    }

    return (
        <>
            {read.isError && (
                <ReadError what="The integrations" read={read} className="px-[var(--work-pad-x)] py-2.5" />
            )}
            {read.data.integrations.map((row) => (
                <IntegrationSetting key={row.id} row={row} projects={projects.data ?? []} />
            ))}
            <DaemonTask text={TASK} scheduled={read.data.scheduled} readKey={READ.queryKey} />
        </>
    );
}

interface Change {
    enabled?: boolean;
    project?: string;
    scopes?: Record<string, string>;
    approvals?: Record<string, IntegrationRow["actions"][number]["level"]>;
}

/** "off" holds for the owner's own comments too, so the words name who sends. */
const LEVELS = { allow: "Agents send at once", ask: "Agents ask me first", off: "Nobody sends" };

function IntegrationSetting({ row, projects }: { row: IntegrationRow; projects: readonly string[] }) {
    const client = useQueryClient();
    const change = useMutation({
        scope: { id: `integration:${row.id}` },
        mutationFn: async (params: Change) => {
            await writeWork(client, "integrationUse", { params: { integration: row.id, ...params } });
            await client.refetchQueries({ queryKey: READ.queryKey });
        },
    });
    const look = useMutation({
        mutationFn: async () => {
            const params = { integration: row.id, force: true };
            const reply = await writeWork(client, "intakeRun", { params, call: { dryRun: true } });
            return reply.data.reports[0];
        },
    });
    const names = namesToChoose(row, look.data?.unnamed ?? []);
    const named = Object.keys(row.scopes).length;

    return (
        <Setting name="integrations" label={row.label} detail={integrationWords(row)} keywords={row.id} wide>
            <div className="flex flex-col gap-2" data-integration={row.id}>
                <div className="flex flex-wrap items-center gap-3">
                    <Switch
                        aria-label={`Read ${row.label}`}
                        checked={row.enabled}
                        disabled={(named === 0 && !row.enabled) || change.isPending}
                        onCheckedChange={(enabled) => change.mutate({ enabled })}
                    />
                    <Button
                        variant="ghost"
                        size="sm"
                        aria-busy={look.isPending}
                        aria-disabled={look.isPending}
                        onClick={() => {
                            if (!look.isPending) {
                                look.mutate();
                            }
                        }}
                        data-integration-look=""
                    >
                        {look.isPending ? "Looking…" : "Look what is there"}
                    </Button>
                    {named === 0 && !row.enabled && (
                        <span className="text-[0.75rem] text-muted-foreground">
                            Look first, then give at least one name a project.
                        </span>
                    )}
                </div>
                {names.length > 0 && (
                    <ul
                        className="flex max-h-72 flex-col gap-1 overflow-y-auto"
                        aria-label={`What ${row.label} may read`}
                    >
                        {names.map((name) => (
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
                                        // The setup needs a project of its own; the first one named is as good as any.
                                        change.mutate({
                                            scopes,
                                            ...(row.project === null && project !== "" ? { project } : {}),
                                        });
                                    }}
                                >
                                    <option value="">Not read</option>
                                    {projects.map((project) => (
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
                {look.data !== undefined && <LookResult report={look.data} />}
                <InlineError error={change.error ?? look.error} typed={false} />
            </div>
        </Setting>
    );
}

function LookResult({ report }: { report: IntakeRunResult["reports"][number] }) {
    if (report.problem !== null) {
        return (
            <p className="work-tone-warn text-[0.75rem]" data-integration-problem="">
                {report.problem} {report.fix?.sentence} {report.fix !== null && <code>{report.fix.command}</code>}
            </p>
        );
    }

    const { preview } = report;

    return (
        <div className="text-[0.75rem] text-muted-foreground" data-integration-preview="">
            <p>
                {preview.length === 0
                    ? "A read now would file nothing from the names that have a project."
                    : `A read now would file ${preview.length}:`}
            </p>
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
