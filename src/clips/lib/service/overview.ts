import { existsSync, readdirSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { type CandidatesFile, readCandidates } from "../candidates";
import { readChannels } from "../channels";
import { type Clip, listClips } from "../clip";
import { nameOf } from "../clip-name";
import { clipsDir, transcriptPathFor } from "../paths";
import { draftRows } from "../prepare/rows";
import { readProfile, type StreamerProfile } from "../profiles";
import { type Proposal, readProposals } from "../proposals";
import { listPublications } from "../publishers/publications";
import { profilesDir } from "../settings";
import { streamTitle } from "../stream-title";
import type { Overview } from "./protocol";

const { log } = logger.scoped("clips-service");

/** One unreadable file must not empty the whole window: it is logged and left out. */
function readOr<T>(read: () => T, fallback: T, what: string): T {
    try {
        return read();
    } catch (error) {
        log.warn({ error, what }, "a clips file does not read");
        return fallback;
    }
}

function recordings(): CandidatesFile[] {
    const root = clipsDir("vods");

    if (!existsSync(root)) {
        return [];
    }

    return readdirSync(root)
        .flatMap((id) => readOr(() => readCandidates(id) ?? null, null, id) ?? [])
        .sort((a, b) => b.foundAt.localeCompare(a.foundAt));
}

async function profiles(slugs: ReadonlySet<string>): Promise<Map<string, StreamerProfile | null>> {
    const dir = await profilesDir();
    const found = new Map<string, StreamerProfile | null>([...slugs].map((slug) => [slug, null]));

    if (!dir || !existsSync(dir)) {
        return found;
    }

    for (const file of readdirSync(dir).filter((name) => name.endsWith(".json"))) {
        const slug = file.slice(0, -".json".length);
        const profile = readOr(() => readProfile(dir, slug), null, file);

        if (profile) {
            found.set(slug, profile);
        }
    }

    return found;
}

function countProposals(proposals: readonly Proposal[]) {
    const count = (state: Proposal["state"]) => proposals.filter((item) => item.state === state).length;
    return { proposed: count("proposed"), accepted: count("accepted"), dropped: count("dropped") };
}

function clipRow(clip: Clip): Overview["clips"][number] {
    const file = readOr(() => readProposals(clip.movie), undefined, clip.id);
    return {
        id: clip.id,
        title: nameOf(clip),
        streamer: clip.streamer,
        durationSec: clip.durationSec,
        movie: clip.movie,
        createdAt: clip.createdAt,
        fromSec: clip.source.url ? clip.source.fromSec : null,
        proposals: countProposals(file?.proposals ?? []),
    };
}

export function hasWords(movie: string): boolean {
    return existsSync(transcriptPathFor(movie));
}

export async function buildOverview(): Promise<Overview> {
    const clips = listClips();
    const vods = recordings();
    const known = new Set([...clips, ...vods.map((file) => file.vod)].flatMap((item) => item.streamer ?? []));
    const streamers = [...(await profiles(known))].map(([slug, profile]) => {
        const own = vods.filter((file) => file.vod.streamer === slug);
        return {
            slug,
            name: profile?.name ?? slug,
            verdict: profile?.verdict ?? null,
            program: profile?.program ?? null,
            recordings: own.length,
            candidates: own.flatMap((file) => file.candidates.filter((item) => item.state === "new")).length,
            clips: clips.filter((clip) => clip.streamer === slug).length,
        };
    });
    const channels = readChannels();

    return {
        streamers: streamers.sort((a, b) => a.name.localeCompare(b.name)),
        channels: channels.channels,
        publications: listPublications(),
        recordings: vods.map(({ vod, candidates, foundAt }) => {
            const count = (state: CandidatesFile["candidates"][number]["state"]) =>
                candidates.filter((item) => item.state === state).length;
            return {
                id: vod.id,
                url: vod.url,
                title: streamTitle(vod.title),
                streamer: vod.streamer,
                site: vod.site,
                durationSec: vod.durationSec,
                spikes: candidates.length - count("dropped"),
                candidates: { new: count("new"), kept: count("kept"), dropped: count("dropped") },
                foundAt,
            };
        }),
        clips: clips.map(clipRow),
        drafts: readOr(draftRows, [], "drafts"),
    };
}
