/** "Do it with an agent": the owner picks Claude, Codex or Grok and its account, adds a word, and it starts on this item. */
import { InlineError } from "@app/work/ui/components/Failure";
import { CONTROL_CLASS } from "@app/work/ui/features/settings/parts";
import { workQuery, writeWork } from "@app/work/ui/lib/hooks";
import type { Item } from "@genesiscz/utils/work/model/item";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Textarea } from "@ui/arc/textarea/textarea";
import { Button } from "@ui/vitrinka/atoms/button";
import { Bot } from "lucide-react";
import { useState } from "react";
import { stillSent, useKeptText } from "./drafts";

const nameOf = (id: string) => `${id.charAt(0).toUpperCase()}${id.slice(1)}`;

export function AgentStart({ item }: { item: Item }) {
    const client = useQueryClient();
    const choices = workQuery("agents", { ref: item.id });
    const [open, setOpen] = useState(false);
    const read = useQuery({ ...choices, enabled: open });
    const [picked, setPicked] = useState<{ agent: string; account?: string }>();
    const [note, setNote, clearNote] = useKeptText(item.id, "agent-note");
    const agents = read.data?.agents ?? [];
    const agent =
        agents.find(({ id }) => id === picked?.agent) ??
        agents.find(({ accounts }) => accounts.some(({ ready }) => ready)) ??
        agents[0];
    const account =
        agent?.accounts.find(({ name }) => name === picked?.account) ??
        agent?.accounts.find(({ ready }) => ready) ??
        agent?.accounts[0];
    // A start that ended with an error may have made a session too.
    const last = read.data?.starts[0];
    // The server refuses a second start on an item that somebody works on; the page says it before the click.
    const busy = item.state === "active" || last !== undefined;
    const start = useMutation({
        mutationFn: (sent: string) =>
            writeWork(client, "startAgent", {
                params: {
                    ref: item.id,
                    agent: agent?.id,
                    account: account?.name,
                    ...(sent.trim() === "" ? {} : { note: sent }),
                    ...(busy ? { again: true } : {}),
                },
                call: { project: item.project },
            }),
        onSuccess(_reply, sent) {
            if (stillSent(item.id, "agent-note", sent)) {
                clearNote();
            }
        },
        onSettled: () => client.invalidateQueries({ queryKey: choices.queryKey }),
    });

    if (item.state !== "open" && item.state !== "reopened" && item.state !== "active") {
        return null;
    }

    if (!open) {
        return (
            <div data-section="agent-start">
                <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
                    <Bot className="size-3.5" aria-hidden="true" />
                    Do it with an agent
                </Button>
            </div>
        );
    }

    const folder = read.data?.folder ?? null;
    const ready = agent !== undefined && account !== undefined && folder !== null;

    return (
        <form
            className="flex flex-col gap-2 rounded-md border border-[var(--work-hairline)] p-2"
            aria-label="Do it with an agent"
            data-section="agent-start"
            onSubmit={(submitted) => {
                submitted.preventDefault();

                if (ready && !start.isPending) {
                    start.mutate(note);
                }
            }}
        >
            {read.isPending ? (
                <p className="text-xs text-muted-foreground">Looking who has budget…</p>
            ) : (
                <div className="flex flex-wrap items-center gap-2">
                    <select
                        className={CONTROL_CLASS}
                        aria-label="Agent"
                        value={agent?.id ?? ""}
                        disabled={start.isPending}
                        onChange={(changed) => setPicked({ agent: changed.currentTarget.value })}
                    >
                        {agents.map(({ id }) => (
                            <option key={id} value={id}>
                                {nameOf(id)}
                            </option>
                        ))}
                    </select>
                    <select
                        className={`${CONTROL_CLASS} max-w-full`}
                        aria-label="Account"
                        value={account?.name ?? ""}
                        disabled={start.isPending}
                        onChange={(changed) =>
                            agent !== undefined && setPicked({ agent: agent.id, account: changed.currentTarget.value })
                        }
                    >
                        {agent?.accounts.map(({ name, ready: hasBudget }) => (
                            <option key={name} value={name}>
                                {hasBudget ? name : `${name} (not ready)`}
                            </option>
                        ))}
                    </select>
                    <span className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                        {account?.why ?? "No account."}
                    </span>
                </div>
            )}
            <InlineError error={read.error} verb="read" typed={false} />
            <Textarea
                // The person pressed the button to type here.
                autoFocus
                label="A note for the agent (optional)"
                description={
                    folder === null
                        ? "No checkout of this project is known on this Mac. Start it from the terminal with --folder."
                        : `It gets the item and works in ${folder}, in a workspace in the background.`
                }
                value={note}
                rows={2}
                disabled={start.isPending}
                onChange={(changed) => setNote(changed.target.value)}
            />
            {last !== undefined && (
                <p className="text-xs text-muted-foreground" data-agent-started="">
                    {last.error === null ? (
                        <>
                            {nameOf(last.agent)} started on it
                            {last.name === null ? "" : ` as ${last.name}`}, {new Date(last.ts).toLocaleString()}.
                        </>
                    ) : (
                        <>
                            A start of {nameOf(last.agent)} at {new Date(last.ts).toLocaleString()} ended with an error,
                            and its session may run: {last.error}
                        </>
                    )}
                </p>
            )}
            <InlineError error={start.error} verb="started" typed={false} />
            <div className="flex items-center gap-2">
                <Button type="submit" size="sm" variant="primary" disabled={!ready || start.isPending}>
                    {start.isPending
                        ? "Starting…"
                        : `${busy ? "Start one more" : "Start"} ${agent === undefined ? "" : nameOf(agent.id)}`}
                </Button>
                <Button
                    size="sm"
                    variant="ghost"
                    disabled={start.isPending}
                    onClick={() => {
                        setOpen(false);
                        start.reset();
                    }}
                >
                    Close
                </Button>
            </div>
        </form>
    );
}
