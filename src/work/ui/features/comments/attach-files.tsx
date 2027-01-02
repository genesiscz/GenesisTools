/** The copy of pasted and dropped files to an item, with what is said while it runs and when a file is not taken. */

import { failureWords, InlineError } from "@app/work/ui/components/Failure";
import { Hint } from "@app/work/ui/features/detail/parts";
import { workKeys } from "@app/work/ui/lib/hooks";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@ui/vitrinka/atoms/button";
import { useSyncExternalStore } from "react";
import { dismissUploads, startUpload, uploadsOf, watchUploads } from "./attachment-model";
import { uploadAttachment } from "./attachment-upload";

export function useAttachFiles(item: string) {
    const client = useQueryClient();
    // Held by item outside the component: another item never gets these files, and a closed editor loses none.
    const held = useSyncExternalStore(
        watchUploads,
        () => uploadsOf(item),
        () => uploadsOf(item)
    );

    const upload = async (files: File[]): Promise<File[]> => {
        const sent = await startUpload(item, files, (file) => uploadAttachment(item, file));

        // A file that failed says nothing about what the store kept, so everything is read again either way.
        void client.invalidateQueries({ queryKey: workKeys.all });
        return sent;
    };

    return { ...held, upload, dismiss: () => dismissUploads(item) };
}

type Attach = ReturnType<typeof useAttachFiles>;

function Copying({ count }: { count: number }) {
    return count > 0 ? <Hint>Keeping a copy of {count === 1 ? "the file" : `${count} files`}…</Hint> : null;
}

/** Under an editor: what is on its way. The failures and their Retry stand once, under Attachments. */
export function AttachNote({ attach }: { attach: Attach }) {
    return (
        <>
            <Copying count={attach.copying} />
            {attach.refused.length + attach.unsent.length > 0 && (
                <Hint>A file was not kept. It is listed under Attachments.</Hint>
            )}
        </>
    );
}

export function AttachStatus({ attach }: { attach: Attach }) {
    const { copying, refused, unsent, error, upload, dismiss } = attach;

    return (
        <>
            <Copying count={copying} />
            {refused.map((one, index) => (
                <InlineError
                    key={`${index}:${one.file.name}`}
                    typed={false}
                    error={`${one.file.name}: ${failureWords(one.error)}`}
                />
            ))}
            {unsent.length > 0 && (
                <InlineError
                    typed={false}
                    error={`${unsent.map((file) => file.name).join(", ")}: ${failureWords(error, "saved", false)}`}
                    onRetry={() => void upload(unsent)}
                />
            )}
            {refused.length + unsent.length > 0 && (
                <Button size="sm" variant="ghost" className="self-start" onClick={dismiss}>
                    Dismiss
                </Button>
            )}
        </>
    );
}
