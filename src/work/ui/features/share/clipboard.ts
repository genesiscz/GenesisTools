/** The clipboard and the download of the copy actions, with a short "Copied" state for the button that ran it (W2-30). */
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

/** Writes the text; a refusal of the browser is said once, never thrown. */
export async function copyText(text: string, note?: string): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(text);

        if (note !== undefined) {
            toast(note);
        }

        return true;
    } catch (error) {
        console.debug("[work share] the clipboard refused", error);
        toast.error("The browser did not allow the copy.");
        return false;
    }
}

/** Saves the text as a file through the browser's download. */
export function downloadText(name: string, type: string, text: string): void {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
}

const COPIED_MS = 1500;

/** The id of the last copy that worked, for 1.5 s; the button shows a check and the words "Copied" meanwhile. */
export function useCopied(): [string | null, (id: string, text: string, note?: string) => Promise<void>] {
    const [copied, setCopied] = useState<string | null>(null);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    useEffect(() => () => clearTimeout(timer.current), []);

    const copy = useCallback(async (id: string, text: string, note?: string): Promise<void> => {
        if (!(await copyText(text, note))) {
            return;
        }

        clearTimeout(timer.current);
        setCopied(id);
        timer.current = setTimeout(() => setCopied(null), COPIED_MS);
    }, []);

    return [copied, copy];
}
