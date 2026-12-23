import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { VoiceSample } from "@genesiscz/utils/meetings/voice-library";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";
import type { JournalEntry } from "./decision-actions";
import type { VoicePrintChange } from "./voice-samples";

const { log } = logger.scoped("meetings-owed-follows");
const LOCK_WAIT_MS = 30_000;

const owedSchema = z.array(
    z.object({
        entry: z.custom<JournalEntry>((value) => typeof value === "object" && value !== null),
        removed: z.array(z.custom<VoiceSample>()),
        added: z.number(),
        absent: z.array(z.custom<VoicePrintChange>()).optional(),
    })
);

/**
 * A follow-up of a decision (`followSamples`) that failed. The decision is saved and nothing else would look again: a
 * meeting whose voices are not saved gets no run by itself. So it is written down until a later decision or a retry
 * pays it.
 */
export type OwedFollow = z.output<typeof owedSchema>[number];

const owedDir = () => toolDataDir("meetings-cache", "voice-follow");
const owedFile = () => join(owedDir(), "owed.json");

export function owedFollows(): OwedFollow[] {
    if (!existsSync(owedFile())) {
        return [];
    }

    try {
        return owedSchema.parse(SafeJSON.parse(readFileSync(owedFile(), "utf8"), { strict: true }));
    } catch (error) {
        log.warn({ error }, "the owed follow-ups do not read");
        return [];
    }
}

async function change(edit: (owed: OwedFollow[]) => OwedFollow[]): Promise<void> {
    await withFileLock(
        join(owedDir(), "owed.lock"),
        async () => {
            atomicWriteFileSync(owedFile(), SafeJSON.stringify(edit(owedFollows()), { strict: true }), { mode: 0o600 });
        },
        LOCK_WAIT_MS
    );
}

export async function oweFollow(follow: OwedFollow): Promise<void> {
    await change((owed) => [...owed.filter((one) => one.entry.token !== follow.entry.token), follow]);
}

export async function paidFollow(token: string): Promise<void> {
    await change((owed) => owed.filter((one) => one.entry.token !== token));
}
