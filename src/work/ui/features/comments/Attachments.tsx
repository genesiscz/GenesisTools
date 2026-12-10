/**
 * The attachments of an item (M1-22, ADR 0059): its link and file pointers, a field that adds a link or a path as a
 * pointer, and a paste or a drop of a screenshot or a file, which the web door copies into the store's folder. The
 * links and paths that the text, acceptance and comments only name are listed below them.
 */

import { actorLabel } from "@app/work/ui/features/detail/model";
import { CopyButton } from "@app/work/ui/features/detail/Outside";
import { DETAIL_LIST, DETAIL_ROW, Hint, InlineError, MiddleText } from "@app/work/ui/features/detail/parts";
import { useWorkWrite, workKeys } from "@app/work/ui/lib/hooks";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { Pointer } from "@genesiscz/utils/work/model/item";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { useQueryClient } from "@tanstack/react-query";
import { Button, IconButton } from "@ui/vitrinka/atoms/button";
import { X } from "lucide-react";
import { type ClipboardEvent, type DragEvent, useMemo, useState } from "react";
import {
    ATTACHMENT_KINDS,
    type Attachment,
    attachmentsOf,
    carriesFile,
    filesOf,
    isPicture,
    pointerOf,
    storedFileUrl,
    typedAttachment,
} from "./attachment-model";
import { uploadAttachment } from "./attachment-upload";

export function useAttachments(data: ShowResult) {
    return useMemo(
        () =>
            attachmentsOf({
                body: data.item.body,
                acceptance: data.item.acceptance,
                log: data.log,
                writerOf: (index) => actorLabel(data.log[index].actor),
            }),
        [data.item.body, data.item.acceptance, data.log]
    );
}

function AttachedRow({ item, pointer, onRemove }: { item: string; pointer: Pointer; onRemove: () => void }) {
    const meta = pointer.meta ?? {};
    const stored = storedFileUrl(item, pointer.target);
    const name = meta.label ?? pointer.target.split("/").at(-1) ?? pointer.target;
    const link = pointer.kind === "url";

    return (
        <li
            className={cn(DETAIL_ROW, "items-center")}
            data-attachment={pointer.kind}
            data-stored={stored !== undefined}
        >
            <span className="w-10 flex-none text-xs text-muted-foreground">{link ? "Link" : "File"}</span>
            {stored !== undefined && isPicture(pointer.target, meta.mime) ? (
                <a href={stored} target="_blank" rel="noreferrer noopener" title={pointer.target} className="flex-none">
                    <img
                        src={stored}
                        alt={name}
                        className="h-12 max-w-24 rounded-sm border border-border object-cover"
                    />
                </a>
            ) : null}
            {link ? (
                <a
                    href={pointer.target}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="work-link min-w-0 truncate"
                    title={pointer.target}
                >
                    {meta.label ?? pointer.target.replace(/^https?:\/\//, "")}
                </a>
            ) : stored !== undefined ? (
                <a
                    href={stored}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="work-link min-w-0 truncate"
                    title={pointer.target}
                >
                    {name}
                </a>
            ) : (
                <MiddleText text={pointer.target} className="font-mono text-xs" />
            )}
            {!link && <CopyButton text={pointer.target} label="Copy the path" />}
            <IconButton
                size="sm"
                className="ml-auto flex-none"
                aria-label={`Remove the attachment ${name}`}
                icon={<X className="size-3.5" />}
                onClick={onRemove}
            />
        </li>
    );
}

function NamedRow({ attachment }: { attachment: Attachment }) {
    return (
        <li className={cn(DETAIL_ROW, "items-center")} data-attachment={attachment.kind} data-named="">
            <span className="w-10 flex-none text-xs text-muted-foreground">
                {attachment.kind === "link" ? "Link" : "Path"}
            </span>
            {attachment.kind === "link" ? (
                <a
                    href={attachment.target}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="work-link min-w-0 truncate"
                    title={attachment.target}
                >
                    {attachment.target.replace(/^https?:\/\//, "")}
                </a>
            ) : (
                <MiddleText text={attachment.target} className="font-mono text-xs" />
            )}
            {attachment.kind === "path" && <CopyButton text={attachment.target} label="Copy the path" />}
            <span className="ml-auto flex-none truncate text-[0.6875rem] text-muted-foreground">{attachment.from}</span>
        </li>
    );
}

export function Attachments({ data }: { data: ShowResult }) {
    const named = useAttachments(data);
    const point = useWorkWrite("point");
    const unpoint = useWorkWrite("unpoint");
    const client = useQueryClient();
    const [typed, setTyped] = useState("");
    const [said, setSaid] = useState("");
    const [problem, setProblem] = useState<string | null>(null);
    const [copying, setCopying] = useState(0);
    const item = data.item.id;
    const project = data.item.project;
    const attached = data.pointers.filter((pointer) => ATTACHMENT_KINDS.includes(pointer.kind));
    const pointed = new Set(attached.map((pointer) => pointer.target));
    const mentioned = named.filter((attachment) => !pointed.has(attachment.target));

    const add = (): void => {
        const read = typedAttachment(typed);

        if ("error" in read) {
            setProblem(read.error);
            return;
        }

        setProblem(null);
        point.mutate(
            {
                params: { ref: item, ...pointerOf(read), ...(said.trim().length > 0 ? { label: said.trim() } : {}) },
                call: { project },
            },
            {
                onSuccess: () => {
                    setTyped("");
                    setSaid("");
                },
            }
        );
    };

    const upload = async (files: File[]): Promise<void> => {
        setProblem(null);
        setCopying((count) => count + files.length);

        try {
            for (const one of files) {
                await uploadAttachment(item, one);
            }
        } catch (error) {
            setProblem(error instanceof Error ? error.message : String(error));
        } finally {
            setCopying((count) => count - files.length);
            await client.invalidateQueries({ queryKey: workKeys.all });
        }
    };

    const take = (event: ClipboardEvent | DragEvent, transfer: DataTransfer | null): void => {
        const files = filesOf(transfer);

        if (files.length > 0) {
            event.preventDefault();
            void upload(files);
        }
    };

    return (
        <div
            className="flex flex-col gap-2"
            data-section="attachments"
            onDragOver={(event) => {
                if (carriesFile(event.dataTransfer)) {
                    event.preventDefault();
                }
            }}
            onDrop={(event) => take(event, event.dataTransfer)}
        >
            {attached.length > 0 && (
                <ul className={DETAIL_LIST} data-attached="">
                    {attached.map((pointer) => (
                        <AttachedRow
                            key={`${pointer.kind}:${pointer.target}`}
                            item={item}
                            pointer={pointer}
                            onRemove={() =>
                                unpoint.mutate({
                                    params: { ref: item, kind: pointer.kind, target: pointer.target },
                                    call: { project },
                                })
                            }
                        />
                    ))}
                </ul>
            )}
            {mentioned.length > 0 && (
                <>
                    <p className="m-0 text-xs text-muted-foreground">Named in the text and comments</p>
                    <ul className={DETAIL_LIST}>
                        {mentioned.map((attachment) => (
                            <NamedRow key={attachment.target} attachment={attachment} />
                        ))}
                    </ul>
                </>
            )}
            <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(event) => {
                    event.preventDefault();
                    add();
                }}
            >
                {attached.length === 0 && mentioned.length === 0 && (
                    <span className="text-[0.8125rem] text-muted-foreground">Nothing attached yet.</span>
                )}
                <input
                    value={typed}
                    aria-label="A link or a file path, or paste a screenshot"
                    placeholder="A link, a path, or drop a file"
                    title="A link, a path like /src/app.ts:12, or paste or drop a file"
                    className="h-7 min-w-0 flex-[2_1_12rem] rounded-md border border-input bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-ring"
                    onChange={(event) => {
                        setTyped(event.target.value);
                        setProblem(null);
                    }}
                    onPaste={(event) => take(event, event.clipboardData)}
                />
                <input
                    value={said}
                    aria-label="What it is (optional)"
                    placeholder="What it is (optional)"
                    className="h-7 min-w-0 flex-[1_1_8rem] rounded-md border border-input bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-ring"
                    onChange={(event) => setSaid(event.target.value)}
                />
                <Button type="submit" size="sm" variant="secondary" disabled={point.isPending || typed.trim() === ""}>
                    Add
                </Button>
            </form>
            {copying > 0 && <Hint>Keeping a copy of {copying === 1 ? "the file" : `${copying} files`}…</Hint>}
            {problem !== null && (
                <p className="text-xs work-tone-warn" role="status">
                    {problem}
                </p>
            )}
            <InlineError error={point.error ?? unpoint.error} />
        </div>
    );
}
