/**
 * Attachments are pointers of the item (ADR 0059): a link (kind "url"), a file path (kind "file"), and a pasted or
 * dropped file that the web door copied into the store's folder (kind "file", its target the stored copy). The links
 * and paths that the text, acceptance and comments only name are listed beside them.
 */
import { serverBase } from "@app/work/ui/lib/connection";
import type { Change } from "@genesiscz/utils/work/model/change";
import { WORK_ROUTES } from "@genesiscz/utils/work/remote/routes";
import { UploadRefusal } from "./attachment-upload";

/** Where an item names a link or a path: its text, its acceptance, or one comment (by its journal line). */
export type AttachmentPlace =
    | { kind: "body" }
    | { kind: "acceptance" }
    | { kind: "comment"; line: string; writer?: string };

export interface Attachment {
    kind: "link" | "path";
    target: string;
    /** Where the item names it, in words: "In the text", "In the acceptance", or "In a comment by …". */
    from: string;
    /** The place itself, so a control can open the editor that holds it. */
    place: AttachmentPlace;
}

/** The words for a place: "In the text", "In the acceptance", "In a comment by …". */
export function placeWords(place: AttachmentPlace): string {
    if (place.kind === "comment") {
        return place.writer !== undefined ? `In a comment by ${place.writer}` : "In a comment";
    }

    return place.kind === "body" ? "In the text" : "In the acceptance";
}

const LINK = /\bhttps?:\/\/[^\s<>()\]]+[^\s<>()\].,;:!?'"]/g;
const PATH = /(?:^|[\s(`"'])((?:~|\.{1,2})?\/(?:[\w.@+-]+\/)*[\w.@+-]+\.[\w]+(?::\d+(?::\d+)?)?)/g;

/** The links and the file paths of one text, in order, each once. */
export function attachmentsIn(text: string, place: AttachmentPlace): Attachment[] {
    const from = placeWords(place);
    const out: Attachment[] = [];
    const seen = new Set<string>();
    const add = (kind: Attachment["kind"], target: string): void => {
        if (!seen.has(target)) {
            seen.add(target);
            out.push({ kind, target, from, place });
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
    log: readonly (Pick<Change, "kind" | "payload"> & Partial<Pick<Change, "seq">>)[];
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

    take(attachmentsIn(input.body ?? "", { kind: "body" }));
    take(attachmentsIn(input.acceptance ?? "", { kind: "acceptance" }));
    input.log.forEach((change, index) => {
        const payload: unknown = change.payload;
        const text =
            change.kind === "commented" && typeof payload === "object" && payload !== null
                ? Reflect.get(payload, "text")
                : undefined;

        if (typeof text === "string") {
            const writer = input.writerOf?.(index);
            const line = String(change.seq ?? index);
            take(attachmentsIn(text, { kind: "comment", line, ...(writer !== undefined ? { writer } : {}) }));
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
        : `${serverBase()}${WORK_ROUTES.attachment.path(item, file)}`;
}

const PICTURE = /\.(png|jpe?g|gif|webp|avif|bmp)$/i;

export function isPicture(target: string, mime?: string): boolean {
    return mime?.startsWith("image/") === true || PICTURE.test(target);
}

export interface SendResult {
    sent: File[];
    /** Files that were refused for good, each with why. */
    refused: { file: File; error: unknown }[];
    /** Files worth another try, and the failure that stopped them. */
    unsent: File[];
    error: unknown;
}

/** The copies of one item: how many files are on their way, and those that did not go. In the page's memory only. */
export interface ItemUploads extends Omit<SendResult, "sent"> {
    copying: number;
}

const NO_UPLOADS: ItemUploads = { copying: 0, refused: [], unsent: [], error: null };
const uploads = new Map<string, ItemUploads>();
const uploadWatchers = new Set<() => void>();
/** Raised by `forgetUploads`: a copy begun before it writes nothing here. */
let uploadsOwner = 0;

export function uploadsOf(item: string): ItemUploads {
    return uploads.get(item) ?? NO_UPLOADS;
}

export function watchUploads(notify: () => void): () => void {
    uploadWatchers.add(notify);
    return () => uploadWatchers.delete(notify);
}

function uploadsChanged(): void {
    for (const notify of uploadWatchers) {
        notify();
    }
}

function setUploads(item: string, next: ItemUploads): void {
    uploads.set(item, next);
    uploadsChanged();
}

/** Sends a batch for one item. It adds its failures to the item's list and takes its own files out on success. */
export async function startUpload(item: string, files: File[], send: (file: File) => Promise<void>): Promise<File[]> {
    const owner = uploadsOwner;
    const own = new Set(files);
    const held = uploadsOf(item);
    setUploads(item, {
        copying: held.copying + files.length,
        refused: held.refused.filter(({ file }) => !own.has(file)),
        unsent: held.unsent.filter((file) => !own.has(file)),
        error: held.error,
    });
    const result = await sendFiles(files, send);

    if (owner === uploadsOwner) {
        const now = uploadsOf(item);
        setUploads(item, {
            copying: now.copying - files.length,
            refused: [...now.refused, ...result.refused],
            unsent: [...now.unsent, ...result.unsent],
            error: result.unsent.length > 0 ? result.error : now.error,
        });
    }

    return result.sent;
}

/** Drops the item's failed files; a copy that runs goes on. */
export function dismissUploads(item: string): void {
    setUploads(item, { ...NO_UPLOADS, copying: uploadsOf(item).copying });
}

/** Another person in this tab: the files of the one who left go. */
export function forgetUploads(): void {
    uploadsOwner += 1;
    uploads.clear();
    uploadsChanged();
}

/** Sends the files one by one. A refused file is passed over; any other failure stops, and the rest wait for a retry. */
export async function sendFiles(files: File[], send: (file: File) => Promise<void>): Promise<SendResult> {
    const result: SendResult = { sent: [], refused: [], unsent: [], error: null };

    for (const [index, file] of files.entries()) {
        try {
            await send(file);
            result.sent.push(file);
        } catch (error) {
            if (error instanceof UploadRefusal) {
                result.refused.push({ file, error });
                continue;
            }

            result.unsent = files.slice(index);
            result.error = error;
            break;
        }
    }

    return result;
}

/** The files a paste means to attach. A paste that has words of its own beside them stays a text paste. */
export function pastedFiles(data: Pick<DataTransfer, "files" | "getData">): File[] {
    const words = data.getData("text/plain").trim();
    const named = Array.from(data.files).some((file) => file.name === words);
    return words === "" || named ? filesOf(data) : [];
}

/** Takes the files of a paste or a drop over from the editor under it, which would drop them without a word. */
export function takeFiles(
    event: { preventDefault(): void; stopPropagation(): void },
    files: File[],
    attach: (files: File[]) => void
): void {
    if (files.length === 0) {
        return;
    }

    event.preventDefault();
    event.stopPropagation();
    attach(files);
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
