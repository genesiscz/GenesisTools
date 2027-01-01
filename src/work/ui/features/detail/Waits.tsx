/**
 * The wait of an item, its triggers and its close check (spec WorkWaitsTriggers P6): whom it waits for and for what,
 * the one-shot triggers that clear the wait, and how to verify the item can be closed. Every write is an edit, a
 * trigger or an untrigger. The close-check command is shown and copied, never run here.
 */

import { BackendMarkdown } from "@app/work/ui/components/BackendLink";
import { InlineError, retryOf } from "@app/work/ui/components/Failure";
import { PersonPicker } from "@app/work/ui/components/pickers";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { openPower } from "@app/work/ui/features/power/open";
import type { WorkInput } from "@app/work/ui/lib/api";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { waitsForOwner } from "@genesiscz/utils/work/model/wait";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { TRIGGER_EFFECTS, type TriggerEffect } from "@genesiscz/utils/work/triggers/types";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button, IconButton } from "@ui/vitrinka/atoms/button";
import { Combobox } from "@ui/vitrinka/collection/combobox";
import { Section } from "@ui/vitrinka/layout/section";
import {
    AlarmClockOff,
    CalendarClock,
    Moon,
    Pencil,
    Plus,
    SquareArrowOutUpRight,
    TimerOff,
    UserRound,
    X,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { CopyButton } from "./Outside";
import { OutsideBlockers } from "./OutsideBlockers";
import {
    COMBO_CELL,
    DETAIL_LIST,
    DETAIL_ROW,
    Hint,
    InlineText,
    MARKDOWN_CLASS,
    MARKDOWN_HEADING_OFFSET,
    PickerField,
    PropRow,
    When,
} from "./parts";
import {
    EFFECT_LABEL,
    kindOfTarget,
    snoozeDay,
    type TriggerForm,
    type TriggerKindView,
    triggerCall,
    triggerCheckWords,
    triggerEventWords,
    WAIT_KIND_OPTIONS,
    waitAge,
    waitKindOf,
} from "./waits-model";

type EditPatch = Omit<WorkInput<"edit">, "ref">;

const FIELD_CLASS =
    "h-8 min-w-0 rounded-md border border-input bg-background px-2 text-sm outline-none focus:ring-1 focus:ring-ring";
const EFFECT_OPTIONS = TRIGGER_EFFECTS.map((effect) => ({ value: effect, label: EFFECT_LABEL[effect] }));
/** The kind choice that leaves the kind to the store: the one that reads the target. */
const DETECT = "";
const WEB_ADDRESS = /^https?:\/\//;

/** One edit of the open item; a refusal is kept for the control that asked, in the store's own words. */
function useItemEdit(data: ShowResult) {
    const edit = useWorkWrite("edit");
    const [error, setError] = useState<unknown>(null);
    // The pick that failed, so its error line can send it again.
    const [failed, setFailed] = useState<EditPatch | null>(null);
    const save = (patch: EditPatch): Promise<unknown> => {
        setError(null);
        setFailed(null);
        return edit.mutateAsync({ params: { ref: data.item.id, ...patch }, call: { project: data.item.project } });
    };
    const pick = (patch: EditPatch): void => {
        save(patch).catch((failure: unknown) => {
            setError(failure);
            setFailed(patch);
        });
    };
    const retry = failed === null || edit.isPending ? undefined : () => pick(failed);

    return { save, pick, error, retry };
}

export function Waits({ data }: { data: ShowResult }) {
    const triggers = data.item.fields.triggers ?? [];
    const blockers = data.item.fields.blockers ?? [];

    return (
        <>
            <Section title="Waiting for">
                <WaitBlock data={data} />
            </Section>
            <Section title="Outside blockers" count={blockers.length > 0 ? blockers.length : undefined}>
                <OutsideBlockers data={data} />
            </Section>
            <Section title="Triggers" count={triggers.length > 0 ? triggers.length : undefined}>
                <TriggersBlock data={data} />
            </Section>
            <Section title="Close check">
                <CloseCheckBlock data={data} />
            </Section>
        </>
    );
}

function WaitBlock({ data }: { data: ShowResult }) {
    const item = data.item;
    const wait = item.fields.waitingFor;
    const { save, pick, error, retry } = useItemEdit(data);

    if (wait === undefined) {
        return (
            <div className="flex flex-col gap-1" data-section="wait">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.8125rem]">
                    <span className="me-2 text-muted-foreground">Not waiting for anyone.</span>
                    <PickerField
                        label="Who it waits for"
                        icon={<UserRound className="size-3.5" aria-hidden="true" />}
                        shown="Set who it waits for"
                    >
                        {(close) => (
                            <PersonPicker
                                project={item.project}
                                onChange={(who) => {
                                    close();

                                    if (who !== null) {
                                        pick({ waitingFor: who });
                                    }
                                }}
                            />
                        )}
                    </PickerField>
                    <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => openPower({ kind: "snooze", ref: item.id })}
                        data-e2e="work-snooze-open"
                    >
                        <Moon className="size-3.5" aria-hidden="true" />
                        Snooze until a day
                    </Button>
                </div>
                <InlineError error={error} onRetry={retry} typed={false} />
            </div>
        );
    }

    if (wait.until !== undefined) {
        return <SnoozedBlock data={data} until={wait.until} note={wait.note} />;
    }

    const link = wait.link;

    return (
        <div className="flex flex-col gap-2" data-section="wait">
            <dl className="grid grid-cols-[8.5rem_minmax(0,1fr)] gap-x-3">
                <PropRow label="Who" field="waitingFor.who">
                    <PickerField label="Who it waits for" shown={<WorkerName who={wait.who} />}>
                        {(close) => (
                            <PersonPicker
                                project={item.project}
                                value={wait.who}
                                onChange={(who) => {
                                    close();
                                    pick({ waitingFor: who });
                                }}
                            />
                        )}
                    </PickerField>
                </PropRow>
                <PropRow label="What" field="waitingFor.what">
                    <Combobox
                        label="What it waits for"
                        trigger="quiet"
                        className={COMBO_CELL}
                        value={wait.what}
                        options={WAIT_KIND_OPTIONS}
                        onChange={(next) => {
                            const what = waitKindOf(next);

                            if (what !== undefined && what !== wait.what) {
                                pick({ waitingWhat: what });
                            }
                        }}
                    />
                </PropRow>
                <PropRow label="Note" field="waitingFor.note">
                    <InlineText
                        cell
                        label="What exactly it waits for"
                        multiline
                        value={wait.note ?? ""}
                        placeholder="Add what exactly it waits for"
                        onSave={(note) => save({ waitingNote: note.length > 0 ? note : null })}
                    />
                </PropRow>
                <PropRow label="Link" field="waitingFor.link">
                    <span className="flex min-w-0 items-center gap-1">
                        <InlineText
                            label="What it waits on, as an address"
                            value={link ?? ""}
                            placeholder="Add the MR, PR or page it waits on"
                            className="min-w-0 truncate"
                            onSave={(next) => save({ waitingLink: next.length > 0 ? next : null })}
                        />
                        {link !== undefined && WEB_ADDRESS.test(link) && (
                            <a
                                href={link}
                                target="_blank"
                                rel="noreferrer"
                                className="flex size-6 flex-none items-center justify-center rounded text-muted-foreground hover:bg-[var(--work-wash)]"
                                aria-label="Open the link in a new tab"
                                title="Open the link in a new tab"
                            >
                                <SquareArrowOutUpRight className="size-3.5" />
                            </a>
                        )}
                    </span>
                </PropRow>
                <PropRow label="Since" field="waitingFor.since">
                    <When ts={wait.since} />
                    <span className="text-muted-foreground"> · {waitAge(wait.since)}</span>
                </PropRow>
            </dl>
            {wait.what === "review" && link === undefined && (
                <Hint>A review wait with the MR or PR as its link arms an approved trigger by itself.</Hint>
            )}
            <div className="flex flex-wrap items-center gap-3">
                <Button size="sm" variant="ghost" onClick={() => pick({ waitingFor: null })}>
                    <TimerOff className="size-3.5" aria-hidden="true" />
                    Stop waiting
                </Button>
                {!waitsForOwner(wait.who) && (
                    <Link to="/waits" search={{ who: wait.who, ref: item.id }} className="work-link text-[0.8125rem]">
                        Write a reminder
                    </Link>
                )}
            </div>
            <InlineError error={error} onRetry={retry} typed={false} />
        </div>
    );
}

/** A snooze is a wait on "me" until a day: it reads as when the item comes back, with the ways to move or end it. */
function SnoozedBlock({ data, until, note }: { data: ShowResult; until: string; note?: string }) {
    const item = data.item;
    const unsnooze = useWorkWrite("unsnooze");

    return (
        <div className="flex flex-col gap-2" data-section="wait" data-snoozed={until}>
            <p className="m-0 flex items-center gap-1.5 text-[0.8125rem]">
                <Moon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span>
                    Snoozed until <span className="font-medium">{snoozeDay(until)}</span>
                </span>
            </p>
            {note !== undefined && note.length > 0 && <p className="m-0 text-[0.8125rem]">{note}</p>}
            <Hint>
                The list and the outline leave it out until that day; its date trigger brings it back by itself.
            </Hint>
            <div className="flex gap-2">
                <Button size="sm" variant="ghost" onClick={() => openPower({ kind: "snooze", ref: item.id })}>
                    <CalendarClock className="size-3.5" aria-hidden="true" />
                    Move the day
                </Button>
                <Button
                    size="sm"
                    variant="ghost"
                    reason={unsnooze.isPending ? "Saving…" : undefined}
                    onClick={() => unsnooze.mutate({ params: { ref: item.id }, call: { project: item.project } })}
                >
                    <AlarmClockOff className="size-3.5" aria-hidden="true" />
                    Unsnooze now
                </Button>
            </div>
            <InlineError error={unsnooze.error} onRetry={retryOf(unsnooze)} typed={false} />
        </div>
    );
}

function TriggersBlock({ data }: { data: ShowResult }) {
    const item = data.item;
    const defs = item.fields.triggers ?? [];
    const blockers = item.fields.blockers ?? [];
    const snoozed = item.fields.waitingFor?.until !== undefined;
    const read = useQuery(workQuery("triggers", { item: item.id }));
    const untrigger = useWorkWrite("untrigger");
    const [adding, setAdding] = useState(false);
    const kinds: TriggerKindView[] = read.data?.kinds ?? [];
    const rows = new Map((read.data?.rows ?? []).map((row) => [row.def.id, row]));

    return (
        <div className="flex flex-col gap-2" data-section="triggers">
            {defs.length === 0 ? null : (
                <ul className={DETAIL_LIST}>
                    {defs.map((def) => {
                        const row = rows.get(def.id);
                        const check = triggerCheckWords(row?.state);
                        // The store's label names the kind, a target that is no address, and the event.
                        const label = row?.label ?? `${def.target} · ${triggerEventWords(def, kinds)}`;
                        // A blocker's trigger clears that blocker, not a wait (w_v164gb6b).
                        const blocker = blockers.find((one) => one.triggers.includes(def.id));

                        return (
                            <li key={def.id} className={DETAIL_ROW} data-trigger={def.id}>
                                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                    <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
                                    {row?.url !== undefined && (
                                        <a
                                            className="work-link min-w-0 text-xs [overflow-wrap:anywhere]"
                                            href={row.url}
                                            target="_blank"
                                            rel="noreferrer"
                                        >
                                            {row.url}
                                        </a>
                                    )}
                                    <span className="text-muted-foreground">
                                        {blocker !== undefined
                                            ? `Clears the outside blocker ${blocker.label}`
                                            : EFFECT_LABEL[def.effect]}
                                        {def.fromWait === true
                                            ? snoozed && def.kind === "date"
                                                ? "; it ends the snooze"
                                                : "; armed by the review wait"
                                            : ""}
                                    </span>
                                    <span
                                        className={cn(
                                            "text-xs",
                                            check.failing ? "work-tone-danger" : "text-muted-foreground"
                                        )}
                                        data-trigger-check={check.failing ? "failing" : "ok"}
                                    >
                                        {check.text}
                                    </span>
                                </div>
                                <IconButton
                                    size="sm"
                                    aria-label={`Remove the trigger on ${label}`}
                                    icon={<X className="size-3.5" />}
                                    reason={untrigger.isPending ? "Removing…" : undefined}
                                    onClick={() =>
                                        untrigger.mutate({
                                            params: { ref: item.id, id: def.id },
                                            call: { project: item.project },
                                        })
                                    }
                                />
                            </li>
                        );
                    })}
                </ul>
            )}
            {read.isError && <InlineError error={read.error} verb="read" onRetry={() => void read.refetch()} />}
            <InlineError error={untrigger.error} onRetry={retryOf(untrigger)} typed={false} />
            {adding ? (
                <TriggerAdd data={data} kinds={kinds} onDone={() => setAdding(false)} />
            ) : (
                <div className="flex flex-wrap items-center gap-2">
                    {defs.length === 0 && (
                        <span className="text-[0.8125rem] text-muted-foreground">No trigger yet.</span>
                    )}
                    <Button
                        size="sm"
                        variant="ghost"
                        title="A trigger watches an MR, a PR, an ADO work item or a day, and fires once."
                        onClick={() => setAdding(true)}
                    >
                        <Plus className="size-3.5" aria-hidden="true" />
                        Add a trigger
                    </Button>
                </div>
            )}
        </div>
    );
}

function TriggerAdd({
    data,
    kinds,
    onDone,
}: {
    data: ShowResult;
    kinds: readonly TriggerKindView[];
    onDone: () => void;
}) {
    const item = data.item;
    const trigger = useWorkWrite("trigger");
    // A review wait's link is what its trigger usually watches.
    const [form, setForm] = useState<TriggerForm>({
        kind: DETECT,
        target: item.fields.waitingFor?.link ?? "",
        on: "",
        arg: "",
        effect: "ready",
    });
    const [problem, setProblem] = useState<string>();
    const picked = kinds.find((entry) => entry.id === form.kind);
    // With the kind left to the address, its shape names the likely kind, so its events show before the store reads it.
    const detected = form.kind === DETECT ? kindOfTarget(form.target, kinds) : undefined;
    const kind = picked ?? detected;
    const event = kind?.events.find((entry) => entry.id === form.on) ?? kind?.events[0];
    const detectLabel = detected === undefined ? "Kind from the address" : `From the address: ${detected.label}`;

    const submit = (submitted: FormEvent<HTMLFormElement>): void => {
        submitted.preventDefault();
        const params = triggerCall(item.id, form);

        if ("error" in params) {
            setProblem(params.error);
            return;
        }

        setProblem(undefined);
        trigger.mutate({ params, call: { project: item.project } }, { onSuccess: onDone });
    };

    return (
        <form
            className="flex flex-col gap-2 rounded-md border border-[var(--work-hairline)] p-2"
            aria-label="Add a trigger"
            onSubmit={submit}
        >
            <input
                // The person pressed "Add a trigger" to type what it watches.
                autoFocus
                aria-label="What to watch"
                placeholder="An MR or PR address, an ADO work item, or a day like 2026-12-20"
                className={FIELD_CLASS}
                value={form.target}
                onChange={(changed) => setForm({ ...form, target: changed.currentTarget.value })}
            />
            <div className="flex flex-wrap items-center gap-2">
                <Combobox
                    label="Kind of the trigger"
                    // The empty value is "from the address"; the picker shows its placeholder for an empty value.
                    placeholder={detectLabel}
                    trigger="quiet"
                    className="w-auto flex-none"
                    value={form.kind}
                    options={[
                        { value: DETECT, label: detectLabel },
                        ...kinds.map((entry) => ({ value: entry.id, label: entry.label })),
                    ]}
                    onChange={(next) => setForm({ ...form, kind: next, on: "", arg: "" })}
                />
                {kind !== undefined && event !== undefined && (
                    <Combobox
                        label="The event"
                        trigger="quiet"
                        className="w-auto flex-none"
                        value={event.id}
                        options={kind.events.map((entry) => ({ value: entry.id, label: entry.label }))}
                        // An event picked for a detected kind names that kind, so the store reads the same one.
                        onChange={(next) => setForm({ ...form, kind: kind.id, on: next, arg: "" })}
                    />
                )}
                <Combobox
                    label="What a firing does"
                    trigger="quiet"
                    className="w-auto flex-none"
                    value={form.effect}
                    options={EFFECT_OPTIONS}
                    onChange={(next) =>
                        setForm({
                            ...form,
                            effect:
                                TRIGGER_EFFECTS.find((effect): effect is TriggerEffect => effect === next) ?? "ready",
                        })
                    }
                />
            </div>
            {event?.arg !== undefined && (
                <input
                    aria-label={event.arg === "user" ? "Who approves" : "The state it waits for"}
                    placeholder={
                        event.arg === "user" ? "Who approves; empty: any named approver" : "The state, like Done"
                    }
                    className={FIELD_CLASS}
                    value={form.arg}
                    onChange={(changed) => setForm({ ...form, arg: changed.currentTarget.value })}
                />
            )}
            <div className="flex gap-2">
                <Button size="sm" variant="primary" type="submit" reason={trigger.isPending ? "Adding…" : undefined}>
                    Add the trigger
                </Button>
                <Button size="sm" variant="ghost" onClick={onDone}>
                    Cancel
                </Button>
            </div>
            <InlineError
                error={problem ?? trigger.error}
                onRetry={problem === undefined ? retryOf(trigger) : undefined}
            />
        </form>
    );
}

function CloseCheckBlock({ data }: { data: ShowResult }) {
    const check = data.item.fields.closeCheck;
    const { save, pick, error, retry } = useItemEdit(data);

    return (
        <div className="flex flex-col gap-2 text-[0.8125rem]" data-section="close-check">
            <InlineText
                label="How to verify it can be closed"
                multiline
                value={check?.text ?? ""}
                placeholder="Add how to verify it can be closed"
                display={
                    check === undefined ? undefined : (
                        <BackendMarkdown
                            md={check.text}
                            className={MARKDOWN_CLASS}
                            headingOffset={MARKDOWN_HEADING_OFFSET}
                        />
                    )
                }
                onSave={(text) => save({ closeCheck: text.length > 0 ? text : null })}
            />
            {check !== undefined &&
                (check.command === undefined ? (
                    <InlineText
                        label="A shell command that verifies it"
                        value=""
                        placeholder="Add a shell command that verifies it"
                        onSave={(command) => save({ closeCheckCommand: command.length > 0 ? command : null })}
                    />
                ) : (
                    <div className="flex flex-col gap-1" data-close-check-command="">
                        <div className="flex items-start gap-1">
                            <pre className="m-0 min-w-0 flex-1 overflow-x-auto rounded-md border border-[var(--work-hairline)] bg-[var(--work-wash)] p-2 font-mono text-xs">
                                <code>{check.command}</code>
                            </pre>
                            <CopyButton text={check.command} label="Copy the command" />
                        </div>
                        <p className="m-0 text-xs text-muted-foreground">
                            Run it in a terminal. The dashboard shows the command and never runs it.
                        </p>
                        <div className="flex flex-wrap items-center gap-2">
                            <InlineText
                                label="The command that verifies it"
                                value={check.command}
                                placeholder="Add a shell command that verifies it"
                                display={
                                    <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                                        <Pencil className="size-3.5" aria-hidden="true" />
                                        Change the command
                                    </span>
                                }
                                onSave={(command) => save({ closeCheckCommand: command.length > 0 ? command : null })}
                            />
                            <Button size="sm" variant="ghost" onClick={() => pick({ closeCheckCommand: null })}>
                                <X className="size-3.5" aria-hidden="true" />
                                Remove the command
                            </Button>
                        </div>
                    </div>
                ))}
            <InlineError error={error} onRetry={retry} />
        </div>
    );
}
