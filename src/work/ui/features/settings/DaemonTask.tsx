/**
 * A daemon task of this Mac as a row of the settings: who runs it, Install while it is missing and Uninstall while it is
 * there. The triggers, the integrations and the routines each have one task, and all three are this row.
 */
import { ConfirmPopover } from "@app/work/ui/arc-pro/confirm-popover/confirm-popover";
import { InlineError } from "@app/work/ui/components/Failure";
import { CopyButton } from "@app/work/ui/features/detail/Outside";
import { Setting, type SettingName } from "@app/work/ui/features/settings/parts";
import { writeWork } from "@app/work/ui/lib/hooks";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { type QueryClient, type QueryKey, useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

/** One command of a read-only setting, with a copy button: the change happens in a terminal, not here. */
export function CommandLine({ command }: { command: string }) {
    return (
        <div className="flex min-w-0 items-center gap-1" data-command="">
            <code className="work-ref min-w-0 shrink [overflow-wrap:anywhere]">{command}</code>
            <CopyButton text={command} label="Copy the command" />
        </div>
    );
}

export interface DaemonTaskText {
    name: SettingName;
    label: string;
    /** The row while the task runs, while it is missing, and while the daemon config cannot be read. */
    running: string;
    missing: string;
    unknown: string;
    /** The command that installs it, for a terminal. */
    command: string;
    install: "triggersInstall" | "intakeInstall" | "routinesInstall";
    uninstall: "triggersUninstall" | "intakeUninstall" | "routinesUninstall";
    /** The question before an uninstall: its title, and what stops. */
    question: string;
    stops: string;
    failed: string;
}

interface DaemonTaskProps {
    text: DaemonTaskText;
    scheduled: boolean | null;
    /** The read that says whether the task is there. */
    readKey: QueryKey;
}

export function DaemonTask({ text, scheduled, readKey }: DaemonTaskProps) {
    // After an install or an uninstall the row changes, and the keyboard goes to the button that takes its place.
    const [handOff, setHandOff] = useState(false);
    const control = { text, readKey, focus: handOff, onDone: () => setHandOff(true) };

    return (
        <Setting
            name={text.name}
            label={text.label}
            detail={scheduled === true ? text.running : scheduled === false ? text.missing : text.unknown}
            wide={scheduled !== true}
        >
            {scheduled === true ? (
                <Uninstall {...control} />
            ) : scheduled === false ? (
                <Install {...control} />
            ) : (
                <CommandLine command={text.command} />
            )}
        </Setting>
    );
}

interface TaskControlProps extends Pick<DaemonTaskProps, "text" | "readKey"> {
    /** The keyboard comes here when this button takes the place of the other one. */
    focus: boolean;
    /** The write went through; the row changes once the read says so. */
    onDone: () => void;
}

/**
 * A write of a daemon task. It ends when the read says the new state, so a button keeps its progress until the row
 * changes, and a refused write leaves the row as it was.
 */
async function writeTask(
    client: QueryClient,
    method: DaemonTaskText["install"] | DaemonTaskText["uninstall"],
    { readKey, onDone }: Pick<TaskControlProps, "readKey" | "onDone">
): Promise<void> {
    await writeWork(client, method, { params: {} });
    onDone();
    await client.refetchQueries({ queryKey: readKey });
}

/** A Mac without the daemon task: Install, with the command kept beside it for a terminal, and a failure in place. */
function Install({ text, readKey, focus, onDone }: TaskControlProps) {
    const client = useQueryClient();
    const install = useMutation({ mutationFn: () => writeTask(client, text.install, { readKey, onDone }) });
    const button = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        if (focus) {
            button.current?.focus();
        }
    }, [focus]);

    return (
        <div className="flex flex-col gap-1" data-daemon-task="missing">
            <div className="flex flex-wrap items-center gap-3">
                <Button
                    ref={button}
                    size="sm"
                    onClick={() => {
                        // A second press while the install runs starts nothing; the button keeps the keyboard focus.
                        if (!install.isPending) {
                            install.mutate();
                        }
                    }}
                    aria-disabled={install.isPending}
                    aria-busy={install.isPending}
                    data-task-install={text.install}
                >
                    {install.isPending ? "Installing…" : "Install"}
                </Button>
                <CommandLine command={text.command} />
            </div>
            <InlineError error={install.error} typed={false} />
        </div>
    );
}

/**
 * A Mac with the daemon task: a quiet Uninstall that asks in place first (the kit's ConfirmPopover), because something
 * stops on this Mac. Escape or a press outside cancels; the progress runs on its Uninstall, and a failure stays in the
 * question with its reason and Retry.
 */
function Uninstall({ text, readKey, focus, onDone }: TaskControlProps) {
    const client = useQueryClient();
    const holder = useRef<HTMLSpanElement>(null);

    useEffect(() => {
        if (focus) {
            holder.current?.querySelector("button")?.focus();
        }
    }, [focus]);

    return (
        <span ref={holder} className="flex justify-end" data-daemon-task="installed">
            <ConfirmPopover
                tone="neutral"
                align="end"
                title={text.question}
                description={text.stops}
                confirmLabel="Uninstall"
                pendingLabel="Uninstalling"
                successLabel="Uninstalled"
                errorTitle={text.failed}
                retryLabel="Retry"
                onConfirm={() => writeTask(client, text.uninstall, { readKey, onDone })}
            >
                Uninstall
            </ConfirmPopover>
        </span>
    );
}
