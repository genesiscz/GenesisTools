import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import type { PostRecord } from "./post-record";
import type { Platform } from "./types";
import type { PublisherVault } from "./vault";

/**
 * The yes of a person to a post that goes out later without him. It lies in the vault and never in a file: every program
 * can write a file below clips/, so a record or a job there says which post is due and never that somebody wants it.
 * It is written only by `startPost`, which the service calls after `refusal` (service/confirmed.ts) and the terminal
 * after `refuseWithoutPerson`. The fingerprint holds the content of the movie, the text, the choices, the account, the
 * site and the time, so a yes fits one post and no other. A cancelled or finished post has none, so an old copy of a
 * record brings nothing back.
 */
const yesSchema = z.object({
    fingerprint: z.string(),
    at: z.string(),
    /** The request that can make the post whole went out for this yes, whatever the record says. */
    last: z.boolean(),
});
export type PostYes = z.infer<typeof yesSchema>;

type Place = { clipId: string; platform: Platform };
const pathOf = ({ clipId, platform }: Place) => `clips/yes/${platform}/${clipId}`;

const save = (vault: PublisherVault, place: Place, yes: PostYes) =>
    vault.set(pathOf(place), SafeJSON.stringify(yes)).then(() => undefined);

export async function giveYes(
    vault: PublisherVault,
    place: Place,
    { fingerprint, at }: Omit<PostYes, "last">
): Promise<void> {
    await save(vault, place, { fingerprint, at, last: false });
}

/** The yes to exactly this post, or null. */
export async function yesTo(vault: PublisherVault, record: PostRecord): Promise<PostYes | null> {
    const text = await vault.get(pathOf(record));
    const yes = text ? yesSchema.safeParse(SafeJSON.parse(text, { strict: true })).data : undefined;
    return yes && yes.fingerprint === record.fingerprint && yes.at === record.plan?.at ? yes : null;
}

/**
 * Written before the last request goes out, and taken back when the site said a clear no to it. A record that says less
 * than its yes was put back by somebody.
 */
export async function markLast(vault: PublisherVault, place: Place, last: boolean): Promise<void> {
    const text = await vault.get(pathOf(place));
    const yes = text ? yesSchema.safeParse(SafeJSON.parse(text, { strict: true })).data : undefined;

    if (yes) {
        await save(vault, place, { ...yes, last });
    }
}

export async function dropYes(vault: PublisherVault, place: Place): Promise<void> {
    await vault.delete(pathOf(place));
}

/** The clock found a due post that nobody approved, or that went out for its yes before. The message is for the person. */
export class NoYesError extends Error {
    constructor(
        message: string,
        /** Its last request went out before, so it may be public. */
        readonly wasSent = false
    ) {
        super(message);
    }
}

export const NO_YES =
    "No click of a person stands behind this post, so nothing was sent. Look at it and send it yourself.";
