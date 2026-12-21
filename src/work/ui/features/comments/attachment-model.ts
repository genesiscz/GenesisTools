/**
 * Attachments are pointers of the item (ADR 0059): a link (kind "url"), a file path (kind "file"), and a pasted or
 * dropped file that the web door copied into the store's folder (kind "file", its target the stored copy). The links
 * and paths that the text, acceptance and comments only name are listed beside them.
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

    // A link becomes spaces of its own length, so both finds keep their place in the text.
    const withoutLinks = text.replace(LINK, (link) => " ".repeat(link.length));
    const links = [...text.matchAll(LINK)].map((found) => ({ at: found.index, kind: "link" as const, to: found[0] }));
    const paths = [...withoutLinks.matchAll(PATH)].map((found) => ({
        at: found.index + found[0].indexOf(found[1]),
        kind: "path" as const,
        to: found[1],
    }));

    for (const { kind, to } of [...links, ...paths].sort((a, b) => a.at - b.at)) {
        add(kind, to);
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
        return { error: "Paste or drop the picture itself: the store keeps a copy of a file, not its text." };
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
    "A comment holds text only. Paste or drop the screenshot or file into Attachments, which keeps a copy of it.";

/** The pointer kinds the Attachments section shows; the other pointers (PRs, commits) stay under Pointers. */
export const ATTACHMENT_KINDS: readonly string[] = ["url", "file"];

/** The pointer of a typed link or path. */
export function pointerOf(typed: { kind: "link" | "path"; target: string }): { kind: "url" | "file"; target: string } {
    return { kind: typed.kind === "link" ? "url" : "file", target: typed.target };
}

/** The address the dashboard serves a stored copy at, or undefined for a file outside the store's folder. */
export function storedFileUrl(item: string, target: string): string | undefined {
    const folder = `/attachments/${item}/`;
    const normal = target.replaceAll("\\", "/");
    const at = normal.lastIndexOf(folder);

    if (at < 0) {
        return undefined;
    }

    const file = normal.slice(at + folder.length);
    return file.length === 0 || file.includes("/")
        ? undefined
        : `/api/work/attachment/${item}/${encodeURIComponent(file)}`;
}

const PICTURE = /\.(png|jpe?g|gif|webp|avif|bmp)$/i;

export function isPicture(target: string, mime?: string): boolean {
    return mime?.startsWith("image/") === true || PICTURE.test(target);
}

/** The files a paste or a drop carries; a pasted screenshot has no name, so it gets one with its time. */
export function filesOf(data: Pick<DataTransfer, "files"> | null, now: Date = new Date()): File[] {
    if (data === null) {
        return [];
    }

    return Array.from(data.files).map((file) =>
        file.name.length > 0 && file.name !== "image.png"
            ? file
            : new File(
                  [file],
                  `screenshot-${now.toISOString().slice(0, 19).replaceAll(":", "-")}.${file.type.split("/")[1] ?? "png"}`,
                  {
                      type: file.type,
                  }
              )
    );
}
