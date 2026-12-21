import { formatDateTime } from "@genesiscz/utils/date";
import { logger } from "@genesiscz/utils/logger";
import { teamsHtmlToMarkdown } from "../html-to-markdown";
import { isImageAttachment } from "../media";
import type { Attachment, ExportedMessage, ThreadExport } from "../types";
import { sizeMarkdownImages } from "./image-embed";
import { reactionsLine } from "./reaction";
import { describeSystemEvent, isRawTeamsId, type NameOf, namesInSystemEvent } from "./system-event";
import { messageCountLabel } from "./thread";

const log = logger.scoped("ms-teams").log;

/**
 * One invisible line per exported message. A speaker burst shares one `##` heading, so headings
 * undercount; `tools ms-teams show --out` counts these markers to refuse a shrinking export.
 */
export const MESSAGE_MARKER = "<!-- msg -->";

export function renderMarkdown(thread: ThreadExport): string {
    const lines: string[] = [];
    const { conversation, messages } = thread;
    lines.push(`# ${conversation.title}`);
    lines.push("");
    lines.push(
        `${conversation.type} · ${messageCountLabel(conversation)} · cached ${conversation.cachedFrom ?? "—"} → ${conversation.cachedTo ?? "—"}`
    );
    lines.push("");
    lines.push(`_${conversation.completenessNote}_`);
    lines.push("");

    const nameOf = knownNames(thread);

    if (conversation.members.length > 0) {
        const named = conversation.members.map((m) => nameOf(m.mri)).filter((name): name is string => name !== null);
        const unnamed = conversation.members.length - named.length;
        const rest = unnamed > 0 ? `${named.length > 0 ? " and " : ""}${unnamed} more (no name in the cache)` : "";
        lines.push(`Members: ${named.join(", ")}${rest}`);
        lines.push("");
    }

    let previous: ExportedMessage | undefined;

    for (const message of messages) {
        if (message.system) {
            const when = formatDateTime(message.time, { absolute: "datetime" });
            lines.push(MESSAGE_MARKER);
            lines.push(`*${when} · ${describeSystemEvent(message, nameOf)}*`);
            lines.push("");
            previous = undefined;

            continue;
        }

        if (!continuesSpeakerBurst(previous, message)) {
            const when = formatDateTime(message.time, { absolute: "datetime" });
            const who = message.from.displayName + (message.isFromMe ? " (me)" : "");
            lines.push(`## ${when} · ${who}`);
            lines.push("");
        }

        lines.push(MESSAGE_MARKER);

        if (message.replyTo) {
            lines.push(`> reply to ${message.replyTo.from}: ${message.replyTo.excerpt}`);
            lines.push("");
        }

        const body = messageBodyMarkdown(message);

        if (body) {
            lines.push(body);
        } else if (message.attachments.length === 0 && !message.deletedAt) {
            lines.push("_(no text)_");
        }

        if (message.deletedAt) {
            if (body) {
                lines.push("");
            }

            lines.push("_(deleted in Teams)_");
        }

        if (message.reactions.length > 0) {
            lines.push("");
            lines.push(reactionsLine(message.reactions));
        }

        for (const attachment of message.attachments) {
            if (attachmentShownInMarkdown(body, attachment)) {
                continue;
            }

            const href = attachment.localPath ?? attachment.url;

            if (!href) {
                continue;
            }

            lines.push("");

            if (attachment.localPath && isImageAttachment(attachment)) {
                lines.push(`![${attachment.name}](${href})`);
            } else if (isImageAttachment(attachment)) {
                // The remote address needs a Teams sign-in, so a link to it opens nothing.
                lines.push(
                    `_🖼️ ${attachment.name}: the image is not in the Teams cache of this Mac. Open the message in Teams, then export again._`
                );
            } else {
                lines.push(`[${attachment.name}](${href})`);
            }
        }

        lines.push("");
        previous = message;
    }

    return sizeMarkdownImages(`${lines.join("\n").trim()}\n`);
}

/** A display name per person id, from every place the export has one; a raw id is never a name. */
function knownNames(thread: ThreadExport): NameOf {
    const names = new Map<string, string>();
    const learn = (mri: string, displayName: string) => {
        if (mri && displayName && !isRawTeamsId(displayName) && !names.has(mri)) {
            names.set(mri, displayName);
        }
    };

    for (const member of thread.conversation.members) {
        learn(member.mri, member.displayName);
    }

    for (const message of thread.messages) {
        if (message.system) {
            for (const [mri, displayName] of namesInSystemEvent(message.html)) {
                learn(mri, displayName);
            }
        } else {
            learn(message.from.mri, message.from.displayName);
        }
    }

    return (mri) => (mri ? (names.get(mri) ?? null) : null);
}

const SPEAKER_BURST_MS = 60 * 60 * 1000;

function continuesSpeakerBurst(previous: ExportedMessage | undefined, message: ExportedMessage): boolean {
    if (!previous) {
        return false;
    }

    if (speakerKey(previous) !== speakerKey(message)) {
        return false;
    }

    const gapMs = Date.parse(message.time) - Date.parse(previous.time);

    if (!Number.isFinite(gapMs) || gapMs < 0 || gapMs >= SPEAKER_BURST_MS) {
        return false;
    }

    return true;
}

function speakerKey(message: ExportedMessage): string {
    if (message.isFromMe) {
        return "me";
    }

    if (message.from.mri) {
        return message.from.mri;
    }

    return message.from.displayName;
}

function messageBodyMarkdown(message: ExportedMessage): string {
    if (message.html?.trim()) {
        try {
            const converted = teamsHtmlToMarkdown(message.html, message.attachments);

            if (converted) {
                return converted;
            }
        } catch (err) {
            log.debug({ err, messageId: message.id }, "[ms-teams] html to markdown failed");
        }
    }

    return message.text.trim();
}

function attachmentShownInMarkdown(markdown: string, attachment: Attachment): boolean {
    if (attachment.localPath && markdown.includes(attachment.localPath)) {
        return true;
    }

    if (attachment.itemId && markdown.includes(attachment.itemId)) {
        return true;
    }

    // A remote inline image (no localPath, no AMS itemId) is already in the
    // body by its URL; listing it again below would duplicate it.
    if (attachment.url && markdown.includes(attachment.url)) {
        return true;
    }

    return false;
}
