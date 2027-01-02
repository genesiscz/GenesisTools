import { existsSync, readdirSync } from "node:fs";
import { FileIdentityCache, fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import {
    heldSourceMeetings,
    type MeetingRecord,
    type MeetingStore,
    type PreservedSourceAudio,
} from "@genesiscz/utils/meetings/record";
import type { MeetingSourceId } from "@genesiscz/utils/meetings/sources";
import { savedSourceAudio } from "./source-audio";

/** One source meeting a record holds, with the audio the record says it saved for it. */
interface HeldLink {
    sourceId: string;
    sourceMeetingId: string;
    audio?: Pick<PreservedSourceAudio, "path" | "bytes" | "savedAt">;
}

export interface LinkedRecord {
    recordId: string;
    /** What the record says it saved; whether the file is still there is the caller's question (`present`). */
    audio?: HeldLink["audio"];
}

/** More than the records one pass reads (102 on 2026-12-30), or each would be dropped before its next use. */
const LIMIT = 20_000;

/** The links of each record this process read, kept while its file has the same identity. */
const cache = new FileIdentityCache<HeldLink[]>({ limit: LIMIT });

function linksOf(record: MeetingRecord): HeldLink[] {
    return heldSourceMeetings(record).map((held) => {
        const saved = savedSourceAudio(record, held);
        return {
            ...held,
            ...(saved ? { audio: { path: saved.path, bytes: saved.bytes, savedAt: saved.savedAt } } : {}),
        };
    });
}

/**
 * Which records hold each of a source's meetings, and the audio they saved for it. The watcher asks this on every look,
 * and reading the records for it parsed all of them (110 MB, 0.35 s of CPU every 15 s on 2026-12-30). Here a record is
 * read again only when its file changed: the identity is taken anew for each record on each call, and before the read.
 */
export function sourceLinks(store: MeetingStore, sourceId: MeetingSourceId): Map<string, LinkedRecord[]> {
    const index = new Map<string, LinkedRecord[]>();

    if (!existsSync(store.root)) {
        return index;
    }

    // Newest folder first, as `store.list()` reads them.
    const folders = readdirSync(store.root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((a, b) => b.localeCompare(a));

    for (const recordId of folders) {
        const path = store.path(recordId);
        // A folder without a record (a folder of sound, a store file) is no miss worth a log line on every look.
        const identity = existsSync(path) ? fileIdentity(path) : null;

        if (!identity) {
            continue;
        }

        let links = cache.get(path, identity);

        if (!links) {
            const record = store.read(recordId);
            // A record that does not validate is logged once and holds nothing until its file changes.
            links = record ? linksOf(record) : [];
            cache.set(path, identity, links);
        }

        for (const link of links) {
            if (link.sourceId !== sourceId) {
                continue;
            }

            const linked: LinkedRecord = { recordId, ...(link.audio ? { audio: link.audio } : {}) };
            const list = index.get(link.sourceMeetingId);

            if (list) {
                list.push(linked);
            } else {
                index.set(link.sourceMeetingId, [linked]);
            }
        }
    }

    return index;
}
