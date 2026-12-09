/**
 * The owner's notices beside the notify rules: a change that somebody else made to an item the owner watches (or to
 * one below it), and a comment that names the owner. Each one reaches a surface as one quiet line. The switches live
 * in the ui_state key "work.notify", nested by surface, so a second surface gets its own pair; the web Settings
 * "Notices" group writes them. The rules of notify.ts stay as they are.
 */
import { z } from "zod/mini";

export const NOTICES_KEY = "work.notify";
export const OWNER_NOTICES = ["watched", "mentioned"] as const;
export type OwnerNotice = (typeof OWNER_NOTICES)[number];

export interface NoticeSwitches {
    /** A change made elsewhere to a watched item, or below a watched epic. */
    watched: boolean;
    /** A comment that names @owner or @me. */
    mentions: boolean;
}

export interface NoticesDoc {
    v: 1;
    surfaces: { widget: NoticeSwitches };
}

/** Mentions reach the widget by default; watched changes do not, because one busy epic can write a line a minute. */
export const DEFAULT_NOTICES: NoticesDoc = { v: 1, surfaces: { widget: { watched: false, mentions: true } } };

const switchesSchema = z.object({
    watched: z.catch(z.boolean(), DEFAULT_NOTICES.surfaces.widget.watched),
    mentions: z.catch(z.boolean(), DEFAULT_NOTICES.surfaces.widget.mentions),
});

const docSchema = z.object({
    v: z.literal(1),
    surfaces: z.catch(
        z.object({ widget: z.catch(switchesSchema, DEFAULT_NOTICES.surfaces.widget) }),
        DEFAULT_NOTICES.surfaces
    ),
});

/** The stored doc, or the defaults for a key nobody wrote or a value no reader knows. */
export function parseNotices(raw: unknown): NoticesDoc {
    const parsed = docSchema.safeParse(raw);
    return parsed.success ? parsed.data : DEFAULT_NOTICES;
}
