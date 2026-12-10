/**
 * What points outside the store: commits, pull requests and files as links, and the pairings with outside trackers
 * with their state. A pairing that differs here and outside offers the store's resolve: keep this side or take theirs.
 */

import { ATTACHMENT_KINDS } from "@app/work/ui/features/comments/attachment-model";
import { Term } from "@app/work/ui/lib/glossary";
import { useWorkWrite } from "@app/work/ui/lib/hooks";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { Markdown } from "@ui/components/markdown";
import { Button, IconButton } from "@ui/vitrinka/atoms/button";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { pointerView, proofOf, SHA_CHARS, shortSha } from "./model";
import { DETAIL_LIST, DETAIL_ROW, Hint, InlineError, MARKDOWN_CLASS, MARKDOWN_HEADING_OFFSET, When } from "./parts";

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

/**
 * The proof of a finished item at the top of the panel, where the owner who confirms it looks first: the words of
 * the check (the command, where it ran, the commit), who finished it and when, and its commits with copy buttons.
 */
export function ProofBlock({ data }: { data: ShowResult }) {
    const proof = proofOf(data.log);

    if (proof === null) {
        return null;
    }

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
                <span>
                    {proof.state === "fixed" ? "Fixed" : "Done"} by {proof.actor}, <When ts={proof.ts} />
                </span>
            </div>
            <Markdown md={proof.text} className={MARKDOWN_CLASS} headingOffset={MARKDOWN_HEADING_OFFSET} />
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

export function Pointers({ data }: { data: ShowResult }) {
    // Links and files are attachments: the Attachments section lists them with a remove button.
    const pointers = data.pointers.filter((pointer) => !ATTACHMENT_KINDS.includes(pointer.kind));

    if (pointers.length === 0) {
        return <Hint>No pointers. A finish with commits, or a worker's pointer, adds one.</Hint>;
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
                            <span className="work-ref work-row-title" title={view.target}>
                                {view.label}
                            </span>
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
        <ul className={DETAIL_LIST} data-section="pairings">
            {pairings.map((pairing) => (
                <li
                    key={pairing.connector}
                    className={cn(DETAIL_ROW, "flex-col gap-1")}
                    data-pairing={pairing.connector}
                >
                    <div className="flex flex-wrap items-center gap-2 text-[0.8125rem]">
                        <span>{pairing.displayName ?? pairing.connector}</span>
                        <span className="work-ref">{pairing.remoteKey}</span>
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
            <InlineError error={sync.error} />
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
                        disabled={busy}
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
