/**
 * What points outside the store: commits, pull requests and files as links, and the pairings with outside trackers
 * with their state. A pairing that differs here and outside offers the store's resolve: keep this side or take theirs.
 */

import { BackendLink } from "@app/work/ui/components/BackendLink";
import { DraftLine } from "@app/work/ui/components/DraftLine";
import { InlineError, retryOf } from "@app/work/ui/components/Failure";
import { PairingLink } from "@app/work/ui/components/PairingLink";
import { usePeople } from "@app/work/ui/components/pickers/data";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { ATTACHMENT_KINDS } from "@app/work/ui/features/comments/attachment-model";
import { CommentComposer } from "@app/work/ui/features/comments/CommentComposer";
import { MentionMarkdown } from "@app/work/ui/features/comments/MentionMarkdown";
import { callWork, unwrapWork } from "@app/work/ui/lib/api";
import { useCan } from "@app/work/ui/lib/can";
import { formatDate } from "@app/work/ui/lib/dates";
import { Term } from "@app/work/ui/lib/glossary";
import { useStateVerb, useWorkWrite, whileHeld, writeWork } from "@app/work/ui/lib/hooks";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { pushUndo } from "@app/work/ui/lib/undo";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { proofWords } from "@genesiscz/utils/work/triggers/types";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, IconButton } from "@ui/vitrinka/atoms/button";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { Check, Copy, Pencil, Undo2 } from "lucide-react";
import { useState } from "react";
import { clearDraft, useDraft } from "./drafts";
import { eventUndoOf, outsideCopyQuery, pointerView, proofOf, SHA_CHARS, shortSha } from "./model";
import { DETAIL_LIST, DETAIL_ROW, MARKDOWN_CLASS, When } from "./parts";

/** A copy button that says it copied: the icon turns into a tick for a moment. */
export function CopyButton({ text, label }: { text: string; label: string }) {
    const [copied, setCopied] = useState(false);

    return (
        <IconButton
            size="sm"
            aria-label={copied ? "Copied" : label}
            icon={copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            onClick={() => {
                navigator.clipboard
                    .writeText(text)
                    .then(() => {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1200);
                    })
                    .catch((error: unknown) => console.debug("[work detail] the clipboard refused", error));
            }}
        />
    );
}

/** The forge page of a commit, when show named the repository and its forge (w_erbayib4). */
function commitHref(data: ShowResult, sha: string): string | undefined {
    const base = data.repository?.commitBase;
    return base === undefined ? undefined : `${base}/${encodeURIComponent(sha)}`;
}

/**
 * One commit: its short id at the one length the panel uses, the whole id as its title, a link to its forge page when
 * the repository is known, and a copy button.
 */
function CommitLine({ sha, href }: { sha: string; href?: string }) {
    return (
        <li className="flex items-center gap-1" data-commit={sha}>
            {href === undefined ? (
                <span className="work-ref" title={sha}>
                    {shortSha(sha)}
                </span>
            ) : (
                <a
                    className="work-ref text-[var(--primary)] hover:underline"
                    href={href}
                    target="_blank"
                    rel="noreferrer"
                    title={`Open ${sha} on the forge`}
                    data-commit-link=""
                >
                    {shortSha(sha)}
                </a>
            )}
            <CopyButton text={sha} label={`Copy the commit ${shortSha(sha)}`} />
        </li>
    );
}

/** When the proof of the newest finish got its newest text; `show` folds the edits into the finish (proofEdit). */
function proofEditedAt(data: ShowResult): string | undefined {
    const finish = data.log.findLast((change) => {
        const proof =
            typeof change.payload === "object" && change.payload !== null ? Reflect.get(change.payload, "proof") : null;
        return change.kind === "moved" && typeof proof === "object" && proof !== null;
    });
    const proof = finish === undefined ? undefined : Reflect.get(Object(finish.payload), "proof");
    const edited = typeof proof === "object" && proof !== null ? Reflect.get(proof, "edited") : undefined;
    return typeof edited === "string" ? edited : undefined;
}

/**
 * The proof of a finished item at the top of the panel, where the owner who confirms it looks first: the words of
 * the check (the command, where it ran, the commit), who finished it and when, and its commits with copy buttons.
 * Edit gives the proof a new text; the journal keeps the old one, and Undo puts it back.
 */
export function ProofBlock({ data }: { data: ShowResult }) {
    const proof = proofOf(data.log);
    const client = useQueryClient();
    const people = usePeople(data.item.project);
    const [settings] = useWorkSettings(data.item.project);
    const [editing, setEditing] = useState(false);
    const reopen = useStateVerb("reopen", data.item.project);
    // An edit of the proof left by Escape, a close or a reload waits until it is saved or thrown away (W-01).
    const proofDraft = useDraft(data.item.id, "proof");

    if (proof === null) {
        return null;
    }

    const edited = proofEditedAt(data);
    const saveProof = (text: string, ifRev?: number) =>
        writeWork(client, "proofEdit", {
            params: { ref: data.item.id, text, ...(ifRev !== undefined ? { ifRev } : {}) },
            call: { project: data.item.project },
            undo: false,
        });
    /** Puts `target` back only while the proof still says what `written` left there. */
    const swapProof = (written: string, target: string) => async () => {
        const call = { project: data.item.project };
        const shown = unwrapWork("show", await callWork("show", { ref: data.item.id }, call));

        return whileHeld({
            now: proofOf(shown.log)?.text.trim(),
            written: written.trim(),
            target: target.trim(),
            words: `the proof of "${shown.item.title}"`,
            run: async () => {
                await saveProof(target, shown.item.rev);
            },
        });
    };

    const pointed = data.pointers.filter((pointer) => pointer.kind === "commit").map((pointer) => pointer.target);
    const commits = [...new Set([...proof.commits, ...pointed])];
    const prs = data.pointers.filter((pointer) => pointer.kind === "pr" || pointer.kind === "pull-request");

    return (
        <section
            className="flex flex-col gap-2 rounded-md border border-[var(--work-hairline)] p-3"
            aria-label="Proof"
            data-section="proof"
        >
            <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">
                    <Term word="proof" />
                </span>
                <span className="inline-flex min-w-0 flex-wrap items-baseline gap-x-1">
                    {proof.state === "fixed" ? "Fixed" : "Done"} by{" "}
                    {proof.byEvent ? (
                        "its event,"
                    ) : (
                        // The comma holds on to the name: a flex gap before it read "Owner · web , Dec 15" (X-17).
                        <span className="inline-flex min-w-0 items-baseline">
                            <WorkerName who={proof.actor} link copy />,
                        </span>
                    )}
                    <When ts={proof.ts} />
                </span>
                {edited !== undefined && (
                    <span title={`Edited ${formatDate(edited, "dayTime")}`} data-proof-edited="">
                        edited {formatDate(edited, "relative")}
                    </span>
                )}
                {!editing && proof.byEvent && data.item.state === proof.state && (
                    <Button
                        size="sm"
                        variant="secondary"
                        className="ml-auto"
                        title={`Nobody said that it is done: the event outside ended it. This opens the item again.${
                            data.reopenTells === true
                                ? " The last session that worked on it gets a message, if it still runs."
                                : ""
                        }`}
                        reason={reopen.isPending ? "Saving…" : undefined}
                        onClick={() =>
                            reopen.mutate({
                                params: eventUndoOf(data.item),
                            })
                        }
                        data-e2e="work-event-undo"
                    >
                        <Undo2 className="size-3.5" aria-hidden="true" />
                        Undo
                    </Button>
                )}
                {!editing && (
                    <Button
                        size="sm"
                        variant="ghost"
                        className={cn(!(proof.byEvent && data.item.state === proof.state) && "ml-auto")}
                        onClick={() => setEditing(true)}
                        aria-label="Edit the proof"
                    >
                        <Pencil className="size-3.5" aria-hidden="true" />
                        Edit
                    </Button>
                )}
            </div>
            {!editing && proofDraft !== undefined && (
                <DraftLine
                    words="Not saved yet: your edit of the proof from"
                    ts={proofDraft.ts}
                    onRestore={() => setEditing(true)}
                    onDiscard={() => clearDraft(data.item.id, "proof")}
                    discardTitle="Throw the edit away; the proof stays as it is"
                    e2e="work-proof-draft"
                />
            )}
            {editing ? (
                <CommentComposer
                    key={data.item.id}
                    project={data.item.project}
                    people={people.data ?? []}
                    initial={proof.text}
                    keep={{ itemRef: data.item.id, field: "proof" }}
                    label="Edit the proof"
                    submitLabel="Save"
                    autoFocus
                    onCancel={() => setEditing(false)}
                    onSubmit={async (text) => {
                        if (text !== proof.text.trim()) {
                            const before = proof.text;
                            await saveProof(text);
                            pushUndo({
                                label: `Corrected the proof of "${data.item.title}"`,
                                undo: swapProof(text, before),
                                redo: swapProof(before, text),
                            });
                        }

                        setEditing(false);
                    }}
                />
            ) : (
                <MentionMarkdown
                    md={proof.byEvent ? proofWords(proof.text) : proof.text}
                    className={MARKDOWN_CLASS}
                    links={settings.texts.linkRefs ? data.links : undefined}
                />
            )}
            {commits.length > 0 && (
                <ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 p-0" aria-label="Commits">
                    {commits.map((sha) => (
                        <CommitLine key={sha} sha={sha} href={commitHref(data, sha)} />
                    ))}
                </ul>
            )}
            {prs.length > 0 && (
                <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="Pull requests">
                    {prs.map((pointer) => {
                        const view = pointerView(pointer);
                        return (
                            <li key={pointer.target} className="flex items-center gap-1">
                                {view.href !== undefined ? (
                                    <a
                                        className="text-[var(--primary)] hover:underline"
                                        href={view.href}
                                        target="_blank"
                                        rel="noreferrer"
                                    >
                                        {view.note ?? view.label}
                                    </a>
                                ) : (
                                    <span>{view.label}</span>
                                )}
                                <CopyButton text={pointer.target} label="Copy the pull request" />
                            </li>
                        );
                    })}
                </ul>
            )}
        </section>
    );
}

/** The pointers the Pointers section lists: commits, merge requests and the rest. Links and files are attachments. */
export function outsidePointers(data: Pick<ShowResult, "pointers">): ShowResult["pointers"] {
    return data.pointers.filter((pointer) => !ATTACHMENT_KINDS.includes(pointer.kind));
}

export function Pointers({ data }: { data: ShowResult }) {
    // The Attachments section lists links and files with a remove button; the panel shows this section only when there
    // is a pointer of another kind, so its count and its rows count one set.
    const pointers = outsidePointers(data);

    if (pointers.length === 0) {
        return null;
    }

    return (
        <ul className={DETAIL_LIST} data-section="pointers">
            {pointers.map((pointer, index) => {
                const shown = pointerView(pointer);
                const href = shown.href ?? (pointer.kind === "commit" ? commitHref(data, pointer.target) : undefined);
                const view = href === undefined ? shown : { ...shown, href };
                return (
                    <li
                        key={`${pointer.kind}:${pointer.target}:${index}`}
                        className={cn(DETAIL_ROW, "items-center")}
                        data-pointer={pointer.kind}
                    >
                        <span className="w-24 flex-none text-xs text-muted-foreground">{view.kind}</span>
                        {view.href !== undefined ? (
                            <a
                                className="work-row-title text-[var(--primary)] hover:underline"
                                href={view.href}
                                target="_blank"
                                rel="noreferrer"
                            >
                                {view.label}
                            </a>
                        ) : (
                            <BackendLink
                                target={pointer.target}
                                title={view.target}
                                className="work-ref work-row-title"
                            >
                                {view.label}
                            </BackendLink>
                        )}
                        {view.note !== undefined && (
                            <span className="min-w-0 truncate text-xs text-muted-foreground">{view.note}</span>
                        )}
                        <CopyButton
                            text={pointer.target}
                            label={
                                pointer.kind === "commit"
                                    ? `Copy the commit ${pointer.target.slice(0, SHA_CHARS)}`
                                    : `Copy ${view.label}`
                            }
                        />
                    </li>
                );
            })}
        </ul>
    );
}

const STATE_WORD: Record<string, string> = {
    "in-sync": "In sync",
    held: "Held",
    failed: "Failed",
    drift: "Differs",
};

export function Pairings({ data }: { data: ShowResult }) {
    const pairings = data.pairings ?? [];

    // Pairing starts outside the browser, so an item without one shows no section at all.
    if (pairings.length === 0) {
        return null;
    }

    return (
        <>
            <ul className={DETAIL_LIST} data-section="pairings">
                {pairings.map((pairing) => (
                    <li
                        key={pairing.connector}
                        className={cn(DETAIL_ROW, "flex-col gap-1")}
                        data-pairing={pairing.connector}
                    >
                        <div className="flex flex-wrap items-center gap-2 text-[0.8125rem]">
                            <PairingLink pairing={pairing} />
                            <span
                                className={
                                    pairing.state === "in-sync"
                                        ? "work-tone-success"
                                        : pairing.state === "drift"
                                          ? "work-tone-warn"
                                          : "work-tone-danger"
                                }
                            >
                                {STATE_WORD[pairing.state] ?? pairing.state}
                                {pairing.driftDirection !== undefined &&
                                    ` (changed ${pairing.driftDirection === "local" ? "here" : "outside"})`}
                            </span>
                            {!pairing.enabled && (
                                <span className="text-xs text-muted-foreground">The connector is off</span>
                            )}
                        </div>
                        {pairing.note !== undefined && <p className="text-xs text-muted-foreground">{pairing.note}</p>}
                        {pairing.state === "drift" && (
                            <Resolve
                                itemRef={data.item.id}
                                connector={pairing.connector}
                                name={pairing.displayName ?? pairing.connector}
                            />
                        )}
                    </li>
                ))}
            </ul>
            <OutsideDetails key={data.item.id} itemRef={data.item.id} />
        </>
    );
}

/**
 * The tracker's copy of a paired item as it is there now: its title, status and labels. Each read asks the tracker,
 * so by default it waits for a click (the setting "Tracker copy of an item" reads it as the item opens). Its key is
 * outside the "work" keys on purpose: a change of the store marks every work read stale, and that must not ask the
 * tracker again.
 */
function OutsideDetails({ itemRef }: { itemRef: string }) {
    const can = useCan({ method: "outside" });
    const { settings } = useWorkSettings();
    const [asked, setAsked] = useState(false);
    const outside = useQuery({
        ...outsideCopyQuery(itemRef, settings.pairings.outside),
        queryFn: async () => unwrapWork("outside", await callWork("outside", { ref: itemRef })),
        enabled: can && (asked || settings.pairings.outside === "open"),
    });

    if (!can) {
        return null;
    }

    if (outside.data === undefined) {
        return (
            <div className="flex flex-col gap-1 px-1 pt-2" data-outside-details="">
                {outside.isFetching ? (
                    <p className="m-0 text-xs text-muted-foreground" role="status">
                        Reading the tracker…
                    </p>
                ) : (
                    <span className="flex flex-wrap items-center gap-2">
                        <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => (asked ? void outside.refetch() : setAsked(true))}
                        >
                            Read the tracker copy
                        </Button>
                        <span className="text-xs text-muted-foreground">Asks the tracker now.</span>
                    </span>
                )}
                <InlineError error={outside.error} verb="read" typed={false} onRetry={() => void outside.refetch()} />
            </div>
        );
    }

    return (
        <div className="flex flex-col gap-1 px-1 pt-2" data-outside-details="">
            <p className="m-0 text-xs text-muted-foreground">In the tracker now</p>
            <ul className={DETAIL_LIST}>
                {outside.data.pairings.map((pairing) => {
                    const remote = pairing.remote;
                    const labels = [...(remote?.labels ?? []), ...(remote?.tags ?? [])];

                    return (
                        <li
                            key={`${pairing.connector}:${pairing.remoteKey}`}
                            className={cn(DETAIL_ROW, "flex-col gap-0.5 text-[0.8125rem]")}
                            data-outside={pairing.connector}
                        >
                            <span className="font-medium">{remote?.title ?? pairing.remoteKey}</span>
                            {remote !== null && (
                                <span className="text-xs text-muted-foreground">
                                    {[
                                        remote.status !== undefined
                                            ? `Status there: ${remote.status.replaceAll("_", " ")}`
                                            : undefined,
                                        remote.state !== undefined ? `state ${remote.state}` : undefined,
                                        remote.severity !== undefined ? `severity ${remote.severity}` : undefined,
                                    ]
                                        .filter((part) => part !== undefined)
                                        .join(", ")}
                                </span>
                            )}
                            {labels.length > 0 && (
                                <span className="text-xs text-muted-foreground">Labels: {labels.join(", ")}</span>
                            )}
                            {pairing.problem !== undefined && (
                                <span className="text-xs work-tone-warn">{pairing.problem}</span>
                            )}
                            <span className="text-xs text-muted-foreground">
                                Read <When ts={pairing.fetchedTs} />
                            </span>
                        </li>
                    );
                })}
            </ul>
            <span>
                <Button
                    size="sm"
                    variant="ghost"
                    reason={outside.isFetching ? "Reading…" : undefined}
                    onClick={() => void outside.refetch()}
                >
                    Read again
                </Button>
            </span>
            <InlineError error={outside.error} verb="read" typed={false} onRetry={() => void outside.refetch()} />
        </div>
    );
}

function Resolve({ itemRef, connector, name }: { itemRef: string; connector: string; name: string }) {
    const sync = useWorkWrite("sync");

    return (
        <div className="flex flex-col gap-1">
            <div className="flex gap-2">
                <ResolveButton
                    label="Keep this side"
                    question={`Write this item's facts to ${name}?`}
                    busy={sync.isPending}
                    onConfirm={() => sync.mutateAsync({ params: { resolve: itemRef, take: "ours", connector } })}
                />
                <ResolveButton
                    label="Take theirs"
                    question={`Copy the facts of ${name} over this item?`}
                    busy={sync.isPending}
                    onConfirm={() => sync.mutateAsync({ params: { resolve: itemRef, take: "theirs", connector } })}
                />
            </div>
            <InlineError error={sync.error} onRetry={retryOf(sync)} typed={false} />
        </div>
    );
}

function ResolveButton({
    label,
    question,
    busy,
    onConfirm,
}: {
    label: string;
    question: string;
    busy: boolean;
    onConfirm: () => Promise<unknown>;
}) {
    const [open, setOpen] = useState(false);

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button size="sm" variant="secondary" aria-expanded={open}>
                    {label}
                </Button>
            </PopoverTrigger>
            <PopoverContent className="flex w-72 flex-col gap-2 p-3">
                <p className="text-[0.8125rem]">{question}</p>
                <div className="flex justify-end gap-2">
                    <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
                        Cancel
                    </Button>
                    <Button
                        size="sm"
                        variant="primary"
                        reason={busy ? "Saving…" : undefined}
                        onClick={() => {
                            // The question closes either way: a refusal shows in place under the two buttons, where
                            // the open question would cover it.
                            onConfirm()
                                .catch((error: unknown) =>
                                    console.debug("[work detail] the resolve was refused", error)
                                )
                                .finally(() => setOpen(false));
                        }}
                    >
                        {label}
                    </Button>
                </div>
            </PopoverContent>
        </Popover>
    );
}
