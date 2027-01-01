/**
 * The attachments of an item (M1-22, ADR 0059): its link and file pointers, a field that adds a link or a path as a
 * pointer, and a paste or a drop of a screenshot or a file, which the web door copies into the store's folder. The
 * links and paths that the text, acceptance and comments only name are listed below them.
 */

import { BackendLink } from "@app/work/ui/components/BackendLink";
import { InlineError, retryOf } from "@app/work/ui/components/Failure";
import { useKeptText } from "@app/work/ui/features/detail/drafts";
import { useEditPlaces } from "@app/work/ui/features/detail/edit-place";
import { actorLabel } from "@app/work/ui/features/detail/model";
import { CopyButton } from "@app/work/ui/features/detail/Outside";
import { DETAIL_LIST, DETAIL_ROW, Hint, MiddleText } from "@app/work/ui/features/detail/parts";
import { useWorkWrite } from "@app/work/ui/lib/hooks";
import { invalidateWritten } from "@app/work/ui/lib/subjects";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { Pointer } from "@genesiscz/utils/work/model/item";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { useQueryClient } from "@tanstack/react-query";
import { Button, IconButton } from "@ui/vitrinka/atoms/button";
import { Tooltip } from "@ui/vitrinka/atoms/tooltip";
import { MessageSquare, Pencil, X } from "lucide-react";
import { type ClipboardEvent, type DragEvent, type ReactNode, useMemo, useState } from "react";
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

/** A row's link: its words cut to the row, the whole address in the shared tooltip on hover and keyboard focus. */
function RowLink({ href, target, children }: { href: string; target: string; children: ReactNode }) {
    return (
        <Tooltip label={<span className="block max-w-[min(36rem,80vw)] break-all">{target}</span>}>
            <a href={href} target="_blank" rel="noreferrer noopener" className="work-link min-w-0 truncate">
                {children}
            </a>
        </Tooltip>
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
                <RowLink href={pointer.target} target={pointer.target}>
                    {meta.label ?? pointer.target.replace(/^https?:\/\//, "")}
                </RowLink>
            ) : stored !== undefined ? (
                <RowLink href={stored} target={pointer.target}>
                    {name}
                </RowLink>
            ) : (
                <BackendLink target={pointer.target} className="flex min-w-0">
                    <MiddleText text={pointer.target} className="font-mono text-xs" />
                </BackendLink>
            )}
            <CopyButton text={pointer.target} label={link ? "Copy the link" : "Copy the path"} />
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

/**
 * A link or a path that the item only names. Its end says where ("In the text"), and a pen opens that place's editor
 * with it in view; a comment of someone else, which this person cannot edit, is shown instead.
 */
function NamedRow({
    attachment,
    action,
}: {
    attachment: Attachment;
    /** Absent outside an item detail, where no editor is at hand. */
    action?: { edits: boolean; onPress: () => void };
}) {
    const link = attachment.kind === "link";

    return (
        <li
            className={cn(DETAIL_ROW, "items-center")}
            data-attachment={attachment.kind}
            data-named=""
            data-place={attachment.place.kind}
        >
            <span className="w-10 flex-none text-xs text-muted-foreground">{link ? "Link" : "Path"}</span>
            {link ? (
                <RowLink href={attachment.target} target={attachment.target}>
                    {attachment.target.replace(/^https?:\/\//, "")}
                </RowLink>
            ) : (
                <BackendLink target={attachment.target} relative className="flex min-w-0">
                    <MiddleText text={attachment.target} className="font-mono text-xs" />
                </BackendLink>
            )}
            <CopyButton text={attachment.target} label={link ? "Copy the link" : "Copy the path"} />
            <span className="ml-auto flex flex-none items-center gap-0.5">
                <span className="max-w-40 truncate text-[0.6875rem] text-muted-foreground" title={attachment.from}>
                    {attachment.from}
                </span>
                {action !== undefined && (
                    <IconButton
                        size="sm"
                        aria-label={
                            action.edits ? `Edit it ${attachment.from.toLowerCase()}` : "Show the comment that names it"
                        }
                        icon={action.edits ? <Pencil className="size-3.5" /> : <MessageSquare className="size-3.5" />}
                        onClick={action.onPress}
                    />
                )}
            </span>
        </li>
    );
}

export function Attachments({ data }: { data: ShowResult }) {
    const named = useAttachments(data);
    const places = useEditPlaces();
    // The comments this person may edit: their own, not deleted. Another's comment is shown instead of edited.
    const ownLines = useMemo(
        () =>
            new Set(
                data.log
                    .filter((change) => change.kind === "commented" && change.actor.kind === "owner")
                    .filter((change) => Reflect.get(Object(change.payload), "deleted") !== true)
                    .map((change) => String(change.seq))
            ),
        [data.log]
    );
    const point = useWorkWrite("point");
    const unpoint = useWorkWrite("unpoint");
    const client = useQueryClient();
    // A link or a path typed before a close or a reload is still in the field.
    const [typed, setTyped, clearTyped] = useKeptText(data.item.id, "attach");
    const [said, setSaid, clearSaid] = useKeptText(data.item.id, "attach-note");
    const [problem, setProblem] = useState<string | null>(null);
    const [copying, setCopying] = useState(0);
    // Files whose copy failed, kept so Retry sends them again; the line says what failed in the app's words.
    const [unsent, setUnsent] = useState<{ files: File[]; error: unknown } | null>(null);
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
                    clearTyped();
                    clearSaid();
                },
            }
        );
    };

    const upload = async (files: File[]): Promise<void> => {
        setProblem(null);
        setUnsent(null);
        setCopying((count) => count + files.length);
        const kept: File[] = [];

        try {
            for (const one of files) {
                invalidateWritten(client, await uploadAttachment(item, one));
                kept.push(one);
            }
        } catch (error) {
            // A file that failed says nothing about what the store kept, so everything is read again.
            invalidateWritten(client);
            setUnsent({ files: files.filter((one) => !kept.includes(one)), error });
        } finally {
            setCopying((count) => count - files.length);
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
                            <NamedRow
                                key={attachment.target}
                                attachment={attachment}
                                action={
                                    places === null
                                        ? undefined
                                        : {
                                              edits:
                                                  attachment.place.kind !== "comment" ||
                                                  ownLines.has(attachment.place.line),
                                              onPress: () => {
                                                  places.ask({ place: attachment.place, target: attachment.target });
                                              },
                                          }
                                }
                            />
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
                <Button
                    type="submit"
                    size="sm"
                    variant="secondary"
                    reason={
                        point.isPending ? "Adding…" : typed.trim() === "" ? "Type a link or a path first" : undefined
                    }
                >
                    Add
                </Button>
            </form>
            {copying > 0 && <Hint>Keeping a copy of {copying === 1 ? "the file" : `${copying} files`}…</Hint>}
            {problem !== null && (
                <p className="text-xs work-tone-warn" role="status">
                    {problem}
                </p>
            )}
            {unsent !== null && (
                <InlineError
                    typed={false}
                    error={unsent.error}
                    onRetry={() => {
                        void upload(unsent.files);
                    }}
                />
            )}
            <InlineError
                typed={false}
                error={point.error ?? unpoint.error}
                onRetry={point.error !== null ? retryOf(point) : retryOf(unpoint)}
            />
        </div>
    );
}
