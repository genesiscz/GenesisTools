/** The copy of pasted and dropped files to an item, with what is said while it runs and when a file is not taken. */

import { failureWords, InlineError } from "@app/work/ui/components/Failure";
import { Hint } from "@app/work/ui/features/detail/parts";
import { workKeys } from "@app/work/ui/lib/hooks";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { type SendResult, sendFiles } from "./attachment-model";
import { uploadAttachment } from "./attachment-upload";

export function useAttachFiles(item: string) {
    const client = useQueryClient();
    const [copying, setCopying] = useState(0);
    const [failed, setFailed] = useState<SendResult | null>(null);

    const upload = async (files: File[]): Promise<File[]> => {
        setFailed(null);
        setCopying((count) => count + files.length);

        const result = await sendFiles(files, async (file) => {
            await uploadAttachment(item, file);
        });

        // A file that failed says nothing about what the store kept, so everything is read again either way.
        void client.invalidateQueries({ queryKey: workKeys.all });

        if (result.unsent.length > 0 || result.refused.length > 0) {
            setFailed(result);
        }

        setCopying((count) => count - files.length);
        return result.sent;
    };

    return { upload, copying, failed };
}

export function AttachStatus({ attach }: { attach: ReturnType<typeof useAttachFiles> }) {
    const { copying, failed, upload } = attach;

    return (
        <>
            {copying > 0 && <Hint>Keeping a copy of {copying === 1 ? "the file" : `${copying} files`}…</Hint>}
            {failed?.refused.map(({ file, error }) => (
                <InlineError key={file.name} typed={false} error={`${file.name}: ${failureWords(error)}`} />
            ))}
            {failed !== null && failed.unsent.length > 0 && (
                <InlineError typed={false} error={failed.error} onRetry={() => void upload(failed.unsent)} />
            )}
        </>
    );
}
