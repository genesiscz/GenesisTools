import { existsSync, readFileSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import type { SourceSite } from "./sites";

const lineSchema = z.object({
    offsetSec: z.number(),
    user: z.object({ name: z.string() }).nullable().optional(),
    text: z.string(),
});

/** One sub or one gifted sub; a gift of five is five lines, and the announcement of the five is not counted again. */
const TWITCH_SUB = /^(\S+) (?:subscribed (?:at Tier \d|with Prime)|gifted a Tier \d sub to )/;
const TWITCH_ANONYMOUS = /^An anonymous user gifted a Tier \d sub to /;
/** The account that Twitch sends an anonymous gift from. */
const ANONYMOUS_SENDER = "ananonymousgifter";

function isTwitchSub(text: string, sender: string): boolean {
    // The name must be the sender's own, so a viewer who only writes the sentence does not count. A saved chat keeps no
    // kind of event, so the sender is all that tells a notice from a sentence.
    const from = sender.toLowerCase();
    return (
        (from === ANONYMOUS_SENDER && TWITCH_ANONYMOUS.test(text)) || TWITCH_SUB.exec(text)?.[1].toLowerCase() === from
    );
}

/** What each site's chat replay says about subs: a test of a line, or why there is none. */
const SUBS_BY_SITE: Record<SourceSite, { test: (text: string, sender: string) => boolean } | { missing: string }> = {
    twitch: { test: isTwitchSub },
    kick: { missing: "Kick's chat replay holds only chat messages, no subs or gifts" },
    youtube: { missing: "the YouTube chat replay is not read" },
};

/** The seconds of the subs and gifts in a saved chat file, or the reason why the site has none. */
export function readSubEvents(site: SourceSite, chatPath: string | null): { atSec: number[] } | { missing: string } {
    const support = SUBS_BY_SITE[site];

    if ("missing" in support) {
        return support;
    }

    if (!chatPath || !existsSync(chatPath)) {
        return { missing: "no chat is saved for this recording" };
    }

    const atSec: number[] = [];

    for (const line of readFileSync(chatPath, "utf8").split("\n")) {
        // The words of a sub message, so that hundreds of thousands of ordinary lines are not parsed.
        if (!line.includes(" subscribed ") && !line.includes(" gifted a Tier ")) {
            continue;
        }

        const parsed = lineSchema.safeParse(SafeJSON.parse(line, { strict: true }));

        if (parsed.success && parsed.data.user && support.test(parsed.data.text, parsed.data.user.name)) {
            atSec.push(parsed.data.offsetSec);
        }
    }

    return atSec.length > 0 ? { atSec } : { missing: "this chat replay holds no sub or gift message" };
}
