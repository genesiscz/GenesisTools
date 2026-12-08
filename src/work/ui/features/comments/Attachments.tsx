/**
 * The links and file paths of an item (M1-22, decision 3): the ones its text, acceptance and comments name, and a field
 * that adds one as a comment, so the log keeps who added it. A pasted screenshot is refused with a note: the store
 * has no place for a file yet.
 */

import { actorLabel } from "@app/work/ui/features/detail/model";
import { CopyButton } from "@app/work/ui/features/detail/Outside";
import { Hint, InlineError } from "@app/work/ui/features/detail/parts";
import { useWorkWrite } from "@app/work/ui/lib/hooks";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { Button } from "@ui/vitrinka/atoms/button";
import { useMemo, useState } from "react";
import { attachmentComment, attachmentsOf, carriesFile, NO_FILES_NOTE, typedAttachment } from "./attachment-model";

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

export function Attachments({ data }: { data: ShowResult }) {
    const list = useAttachments(data);
    const comment = useWorkWrite("comment");
    const [typed, setTyped] = useState("");
    const [said, setSaid] = useState("");
    const [problem, setProblem] = useState<string | null>(null);

    const add = (): void => {
        const read = typedAttachment(typed);

        if ("error" in read) {
            setProblem(read.error);
            return;
        }

        setProblem(null);
        comment.mutate(
            {
                params: { ref: data.item.id, text: attachmentComment(read, said) },
                call: { project: data.item.project },
            },
            {
                onSuccess: () => {
                    setTyped("");
                    setSaid("");
                },
            }
        );
    };

    return (
        <div className="flex flex-col gap-2" data-section="attachments">
            {list.length === 0 ? (
                <Hint>No links or file paths yet. Add one below, or name it in the text or a comment.</Hint>
            ) : (
                <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[0.8125rem]">
                    {list.map((attachment) => (
                        <li
                            key={attachment.target}
                            className="flex min-w-0 items-center gap-2"
                            data-attachment={attachment.kind}
                        >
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
                                <span className="min-w-0 truncate font-mono text-xs" title={attachment.target}>
                                    {attachment.target}
                                </span>
                            )}
                            {attachment.kind === "path" && (
                                <CopyButton text={attachment.target} label="Copy the path" />
                            )}
                            <span className="ml-auto flex-none truncate text-[0.6875rem] text-muted-foreground">
                                {attachment.from}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
            <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(event) => {
                    event.preventDefault();
                    add();
                }}
            >
                <input
                    value={typed}
                    aria-label="A link or a file path"
                    placeholder="https://… or /path/to/file.ts:12"
                    className="h-7 min-w-0 flex-[2_1_12rem] rounded-md border border-input bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-ring"
                    onChange={(event) => {
                        setTyped(event.target.value);
                        setProblem(null);
                    }}
                    onPaste={(event) => {
                        if (carriesFile(event.clipboardData)) {
                            event.preventDefault();
                            setProblem(NO_FILES_NOTE);
                        }
                    }}
                    onDrop={(event) => {
                        if (carriesFile(event.dataTransfer)) {
                            event.preventDefault();
                            setProblem(NO_FILES_NOTE);
                        }
                    }}
                />
                <input
                    value={said}
                    aria-label="What it is (optional)"
                    placeholder="What it is (optional)"
                    className="h-7 min-w-0 flex-[1_1_8rem] rounded-md border border-input bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-ring"
                    onChange={(event) => setSaid(event.target.value)}
                />
                <Button type="submit" size="sm" variant="secondary" disabled={comment.isPending || typed.trim() === ""}>
                    Add
                </Button>
            </form>
            {problem !== null && (
                <p className="text-xs work-tone-warn" role="status">
                    {problem}
                </p>
            )}
            <InlineError error={comment.error} />
        </div>
    );
}
