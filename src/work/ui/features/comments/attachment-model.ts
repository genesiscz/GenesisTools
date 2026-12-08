/**
 * Attachments are links and file paths (the owner's decision 3): the ones an item's text, acceptance and comments name.
 * A picture has no place in the store yet, so a pasted screenshot is refused with a note and never sent as text.
 */
import type { Change } from "@genesiscz/utils/work/model/change";

export interface Attachment {
    kind: "link" | "path";
    target: string;
    /** Where the item names it: "Text", "Acceptance", or "Comment by …". */
    from: string;
}

const LINK = /\bhttps?:\/\/[^\s<>()\]]+[^\s<>()\].,;:!?'"]/g;
const PATH = /(?:^|[\s(`"'])((?:~|\.{1,2})?\/(?:[\w.@+-]+\/)*[\w.@+-]+\.[\w]+(?::\d+(?::\d+)?)?)/g;

/** The links and the file paths of one text, in order, each once. */
export function attachmentsIn(text: string, from: string): Attachment[] {
    const out: Attachment[] = [];
    const seen = new Set<string>();
    const add = (kind: Attachment["kind"], target: string): void => {
        if (!seen.has(target)) {
            seen.add(target);
            out.push({ kind, target, from });
        }
    };

    for (const found of text.matchAll(LINK)) {
        add("link", found[0]);
    }

    const withoutLinks = text.replace(LINK, " ");

    for (const found of withoutLinks.matchAll(PATH)) {
        add("path", found[1]);
    }

    return out;
}

/** The links and paths of an item, each once: its text, its acceptance, then its comments, oldest first. */
export function attachmentsOf(input: {
    body?: string;
    acceptance?: string;
    log: readonly Pick<Change, "kind" | "payload">[];
    writerOf?: (index: number) => string;
}): Attachment[] {
    const out: Attachment[] = [];
    const seen = new Set<string>();
    const take = (list: Attachment[]): void => {
        for (const attachment of list) {
            if (!seen.has(attachment.target)) {
                seen.add(attachment.target);
                out.push(attachment);
            }
        }
    };

    take(attachmentsIn(input.body ?? "", "Text"));
    take(attachmentsIn(input.acceptance ?? "", "Acceptance"));
    input.log.forEach((change, index) => {
        const payload: unknown = change.payload;
        const text =
            change.kind === "commented" && typeof payload === "object" && payload !== null
                ? Reflect.get(payload, "text")
                : undefined;

        if (typeof text === "string") {
            const writer = input.writerOf?.(index);
            take(attachmentsIn(text, writer !== undefined ? `Comment by ${writer}` : "Comment"));
        }
    });

    return out;
}

export type TypedAttachment = { kind: "link" | "path"; target: string } | { error: string };

/** What a person typed into "Add a link or a path": a web address, or a path that names a file. */
export function typedAttachment(typed: string): TypedAttachment {
    const text = typed.trim();

    if (text.length === 0) {
        return { error: "Type a web address or a file path." };
    }

    if (/^https?:\/\/\S+$/.test(text)) {
        return { kind: "link", target: text };
    }

    if (/^data:/i.test(text)) {
        return { error: "A picture cannot be kept: the store holds no files yet. Save it and add its path." };
    }

    if (/^(?:~|\.{1,2})?\/\S+$/.test(text) || /^[A-Za-z]:\\\S+$/.test(text)) {
        return { kind: "path", target: text };
    }

    return { error: "This is not a web address (https://…) or a file path (/…, ~/…, ./…)." };
}

/** The comment that records an attachment, so the item's log keeps who added it and when. */
export function attachmentComment(attachment: { kind: "link" | "path"; target: string }, note: string): string {
    const said = note.trim();
    const what = attachment.kind === "link" ? attachment.target : `\`${attachment.target}\``;
    return said.length > 0 ? `Attached ${what}: ${said}` : `Attached ${what}`;
}

/** True when a paste or a drop carries a file (a screenshot), which the store cannot keep. */
export function carriesFile(data: Pick<DataTransfer, "types" | "files"> | null): boolean {
    if (data === null) {
        return false;
    }

    return data.files.length > 0 || Array.from(data.types).includes("Files");
}

export const NO_FILES_NOTE =
    "A screenshot or a file cannot be kept: the store holds no files yet. Save it and paste its path, or paste a link.";
