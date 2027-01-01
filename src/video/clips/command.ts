import { mkdirSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { mapPool } from "@genesiscz/utils/async";
import { parseNonNegativeInt } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { parseSince } from "@genesiscz/utils/date";
import {
    formatBytes,
    formatCount,
    formatDuration,
    formatRelativeTime,
    formatTimecode,
    parseDuration,
    parseTimecode,
    requireDuration,
} from "@genesiscz/utils/format";
import { logger, out } from "@genesiscz/utils/logger";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import { createBoxTable, formatDotStatus, truncateDisplay } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { registerChannelCommand } from "../channel/command";
import { chatFileName, downloadChat, recordLiveChat } from "./chat";
import { pickChatSource } from "./chat-sources";
import { type ClipFileState, checkClipFiles, repairClipFiles, sayCheck } from "./check";
import { type ClipDownloadRow, downloadClips } from "./download";
import { regularFileBytes } from "./files";
import {
    CLIPS_MANIFEST_FILE,
    type ClipsManifest,
    findOverlaps,
    type ManifestClip,
    providerSection,
    readManifest,
    recordClips,
    recordVods,
    updateManifestFile,
    visitOverlaps,
} from "./manifest";
import { liveProgressReporter, progressReporter } from "./progress";
import { CLIP_PROVIDERS } from "./providers";
import {
    CHAT_SOURCE_IDS,
    CLIP_PROVIDER_IDS,
    CLIP_RANGES,
    type Clip,
    type ClipProvider,
    type ClipRange,
    type Vod,
} from "./types";
import { downloadVodPart } from "./vod";

interface ListFlags {
    sort?: string | boolean;
    range?: string | boolean;
    limit: string;
    since?: string;
    json?: boolean;
}

interface DownloadFlags extends ListFlags {
    quality?: string;
    outDir: string;
    jobs: string;
    force?: boolean;
}

interface VodFlags {
    clip?: string;
    pad: string;
    from?: string;
    to?: string;
    quality?: string;
    outDir: string;
    jobs: string;
    force?: boolean;
    progress?: boolean;
    json?: boolean;
}

interface ChatFlags {
    from?: string;
    to?: string;
    out?: string;
    jobs: string;
    force?: boolean;
    progress?: boolean;
    json?: boolean;
    source?: string;
    chatFile?: string;
}

interface CheckFlags {
    jobs: string;
    json?: boolean;
}

interface ManifestFlags {
    backfill?: boolean;
    jobs: string;
    json?: boolean;
}

function isRange(value: string): value is ClipRange {
    return CLIP_RANGES.some((range) => range === value);
}

function command(provider: ClipProvider, ...words: string[]): string {
    return toolCommand("video", provider.id, ...words);
}

/** The flag wins, then the page URL's own `sort` and `range`, then the provider's defaults. */
async function listFilters({
    provider,
    subcommand,
    flags,
    fromUrl,
}: {
    provider: ClipProvider;
    subcommand: string;
    flags: ListFlags;
    fromUrl: { sort?: string; range?: ClipRange };
}): Promise<{ sort: string; range: ClipRange; limit: number; since?: Date } | null> {
    const tool = command(provider, subcommand);
    const sort = await pickEnumFlag({
        tool,
        subcommand: [provider.id, subcommand],
        flag: "--sort",
        given: flags.sort,
        values: provider.sorts,
        fallback: fromUrl.sort ?? provider.sorts[0],
        accepts: (value): value is string => provider.sorts.includes(value),
    });

    if (!sort) {
        return null;
    }

    const range = await pickEnumFlag({
        tool,
        subcommand: [provider.id, subcommand],
        flag: "--range",
        given: flags.range,
        values: CLIP_RANGES,
        fallback: fromUrl.range ?? provider.defaultRange,
        accepts: isRange,
    });

    if (!range) {
        return null;
    }

    const limit = parseNonNegativeInt(flags.limit, "--limit");

    if (flags.since === undefined) {
        return { sort, range, limit };
    }

    const since = parseSinceFlag(flags.since);

    if (!since) {
        out.log.error(`--since "${flags.since}" is neither a duration (12h, 90m, 2d) nor a time (HH:MM, an ISO date)`);
        process.exitCode = 1;
        return null;
    }

    return { sort, range, limit, since };
}

/** `12h`, `90m`, `2d` count back from now; `HH:MM` and ISO dates name the instant. Null for no valid instant. */
function parseSinceFlag(value: string): Date | null {
    const at = parseSince(value);

    if (at) {
        return Number.isFinite(at.getTime()) ? at : null;
    }

    const ms = parseDuration(value);
    const since = new Date(Date.now() - ms);
    return ms > 0 && Number.isFinite(since.getTime()) ? since : null;
}

/** A clip that could not be fetched, as one terminal line: the input and the site's message are not ours. */
export function unresolvedLine({ input, error }: { input: string; error: string }): string {
    return escapeTerminalControls(`${input}: ${error}`);
}

function renderClipTable(clips: Clip[]): void {
    const table = createBoxTable(["#", "CLIP", "TITLE", "LENGTH", "VIEWS", "AGE", "CLIPPED BY"]);

    for (const [index, clip] of clips.entries()) {
        table.push([
            String(index + 1),
            truncateDisplay(escapeTerminalControls(clip.id), 32),
            truncateDisplay(escapeTerminalControls(clip.title), 40),
            formatDuration(clip.durationSec, "s"),
            String(clip.views),
            formatRelativeTime(new Date(clip.createdAt), { compact: true }),
            truncateDisplay(escapeTerminalControls(clip.creator ?? ""), 20),
        ]);
    }

    out.println(table.toString());
}

async function runList(provider: ClipProvider, input: string, flags: ListFlags): Promise<void> {
    const target = provider.parseTarget(input);

    if (target.kind !== "channel") {
        const next = target.kind === "clip" ? "download" : "download-vod";
        out.log.error(
            `"${input}" is one ${target.kind}, not a channel. Download it: ${command(provider, next, input)}`
        );
        process.exitCode = 1;
        return;
    }

    const filters = await listFilters({ provider, subcommand: "list-clips", flags, fromUrl: target });

    if (!filters) {
        return;
    }

    const clips = await withInterrupt((signal) => provider.listClips({ channel: target.channel, ...filters, signal }), {
        handleTermination: true,
    });

    if (flags.json) {
        out.result({ provider: provider.id, channel: target.channel, ...filters, clips });
        return;
    }

    if (clips.length === 0) {
        out.log.warn(`${target.channel} has no clips for sort ${filters.sort}, range ${filters.range}.`);
        return;
    }

    renderClipTable(clips);
    const since = filters.since ? `, since ${filters.since.toLocaleString("en-GB")}` : "";
    const reached = clips.length === filters.limit ? `, --limit ${filters.limit} reached` : "";
    out.log.info(
        `${clips.length} clips of ${target.channel} (sort ${filters.sort}, range ${filters.range}${since}${reached}).`
    );
    out.log.info(
        `Download them: ${command(provider, "download", target.channel, "--sort", filters.sort, "--range", filters.range, "--limit", String(filters.limit), ...(flags.since ? ["--since", flags.since] : []))}`
    );
}

/** Every clip the arguments name: clip URLs and ids one each, channels and clips pages through the list. */
async function resolveClips({
    provider,
    inputs,
    flags,
    signal,
}: {
    provider: ClipProvider;
    inputs: string[];
    flags: DownloadFlags;
    signal: AbortSignal;
}): Promise<{ clips: Clip[]; unresolved: Array<{ input: string; error: string }> } | null> {
    const clips: Clip[] = [];
    const unresolved: Array<{ input: string; error: string }> = [];
    const seen = new Set<string>();

    for (const input of inputs) {
        const target = provider.parseTarget(input);
        let found: Clip[];

        if (target.kind === "clip") {
            try {
                found = [await provider.fetchClip(target.id, signal)];
            } catch (error) {
                signal.throwIfAborted();
                logger.warn({ error, provider: provider.id, input }, "Clip could not be fetched");
                unresolved.push({ input, error: error instanceof Error ? error.message : String(error) });
                continue;
            }
        } else if (target.kind === "vod") {
            out.log.error(`"${input}" is a VOD. Cut it: ${command(provider, "download-vod", input)}`);
            process.exitCode = 1;
            return null;
        } else {
            const filters = await listFilters({ provider, subcommand: "download", flags, fromUrl: target });

            if (!filters) {
                return null;
            }

            found = await provider.listClips({ channel: target.channel, ...filters, signal });
        }

        for (const clip of found) {
            if (!seen.has(clip.id)) {
                seen.add(clip.id);
                clips.push(clip);
            }
        }
    }

    return { clips, unresolved };
}

/** Places the rows' clips in their VODs, merges rows and VODs into the folder's manifest and writes it. */
async function updateManifest({
    provider,
    dir,
    rows,
    jobs,
    signal,
}: {
    provider: ClipProvider;
    dir: string;
    rows: ClipDownloadRow[];
    jobs: number;
    signal: AbortSignal;
}): Promise<ClipsManifest> {
    // A manifest that does not parse fails here, before the requests, and is never overwritten.
    readManifest(dir);
    const { sources, vods } = await provider.placeClips({ clips: rows.map((row) => row.clip), jobs, signal });
    return updateManifestFile({
        dir,
        signal,
        change: (manifest) => {
            const section = providerSection(manifest, provider.id);
            // VODs first: a clip of a VOD whose playlist is closed now is placed from the playlist start recorded before.
            recordVods(section, vods);
            recordClips({ section, rows, sources, rebaseOnPlaylistStart: provider.clipTimesFromPlaylist });
        },
    });
}

function reportManifest(provider: ClipProvider, dir: string, manifest: ClipsManifest): void {
    const clips = CLIP_PROVIDER_IDS.flatMap((id) => Object.values(manifest.providers[id]?.clips ?? {}));
    const placed = clips.filter((clip) => clip.source?.vodOffsetSec != null).length;
    let duplicates = 0;
    visitOverlaps(manifest, (overlap) => {
        if (overlap.duplicate) {
            duplicates++;
        }
    });
    out.log.info(
        `Manifest ${join(dir, CLIPS_MANIFEST_FILE)}: ${clips.length} clips, ${placed} placed in their VOD, ${duplicates} duplicate pairs. Show it: ${command(provider, "manifest", dir)}`
    );
}

function publicRow(row: ClipDownloadRow, manifest: ClipsManifest) {
    return {
        provider: row.clip.provider,
        id: row.clip.id,
        title: row.clip.title,
        channel: row.clip.channel,
        createdAt: row.clip.createdAt,
        durationSec: row.clip.durationSec,
        page: row.clip.pageUrl,
        output: row.output,
        status: row.status,
        bytes: row.bytes,
        quality: row.quality,
        source: manifest.providers[row.clip.provider]?.clips[row.clip.id]?.source ?? null,
        ...(row.error ? { error: row.error } : {}),
    };
}

async function runDownload(provider: ClipProvider, inputs: string[], flags: DownloadFlags): Promise<void> {
    const outDir = resolve(flags.outDir);
    const jobs = Math.max(1, parseNonNegativeInt(flags.jobs, "--jobs"));

    if (!provider.clipQualities && !["best", "worst", "source"].includes((flags.quality ?? "best").toLowerCase())) {
        out.log.error(
            `${provider.label} serves each clip in one quality, the stream's own. --quality ${flags.quality} works for VOD cuts: ${command(provider, "download-vod", "--clip", "<clip url>", "--quality", flags.quality ?? "")}`
        );
        process.exitCode = 1;
        return;
    }

    await withInterrupt(
        async (signal) => {
            const resolved = await resolveClips({ provider, inputs, flags, signal });

            if (!resolved) {
                return;
            }

            const { clips, unresolved } = resolved;

            if (unresolved.length > 0) {
                process.exitCode = 1;

                if (!flags.json) {
                    for (const { input, error } of unresolved) {
                        out.log.error(unresolvedLine({ input, error }));
                    }
                }
            }

            if (clips.length === 0) {
                if (flags.json) {
                    out.result({ manifest: join(outDir, CLIPS_MANIFEST_FILE), clips: [], failed: unresolved });
                    return;
                }

                out.log.warn("No clips to download.");
                return;
            }

            mkdirSync(outDir, { recursive: true });
            // A manifest that does not parse fails before any media is written or replaced.
            readManifest(outDir);
            const spinner = flags.json ? null : out.spinner();
            spinner?.start(`Downloading ${clips.length} clips to ${outDir}`);
            const rows = await downloadClips({
                provider,
                clips,
                quality: flags.quality,
                outDir,
                jobs,
                force: Boolean(flags.force),
                signal,
                onRow: (row, done) =>
                    spinner?.message(
                        `${done}/${clips.length}: ${row.status} ${escapeTerminalControls(row.clip.title)}`
                    ),
            });
            const failed = rows.filter((row) => row.status === "failed");

            if (failed.length > 0) {
                process.exitCode = 1;
            }

            spinner?.message(`Reading where ${rows.length} clips sit in their VODs`);
            const manifest = await updateManifest({ provider, dir: outDir, rows, jobs, signal });

            if (flags.json) {
                out.result({
                    manifest: join(outDir, CLIPS_MANIFEST_FILE),
                    clips: rows.map((row) => publicRow(row, manifest)),
                    failed: unresolved,
                });
                return;
            }

            const saved = rows.filter((row) => row.status === "saved");
            spinner?.stop(
                `${saved.length} saved, ${rows.length - saved.length - failed.length} already there, ${failed.length} failed`
            );
            const table = createBoxTable(["STATUS", "TITLE", "QUALITY", "SIZE", "FILE"]);

            for (const row of rows) {
                const dot =
                    row.status === "saved"
                        ? formatDotStatus("ok", "saved")
                        : row.status === "exists"
                          ? formatDotStatus("dim", "exists")
                          : formatDotStatus("err", "failed");
                table.push([
                    dot,
                    truncateDisplay(escapeTerminalControls(row.clip.title), 36),
                    row.quality ?? "",
                    row.bytes ? formatBytes(row.bytes) : "",
                    row.error ? truncateDisplay(escapeTerminalControls(row.error), 60) : basename(row.output),
                ]);
            }

            out.println(table.toString());
            reportManifest(provider, outDir, manifest);
        },
        { handleTermination: true }
    );
}

/** Rows for the provider's clip files already in `dir`, each clip read again from the site. */
export async function rowsFromFiles({
    provider,
    dir,
    jobs,
    signal,
}: {
    provider: ClipProvider;
    dir: string;
    jobs: number;
    signal: AbortSignal;
}): Promise<ClipDownloadRow[]> {
    // Only real, non-empty files: a folder or an empty placeholder with a clip's name is no saved clip.
    const files = readdirSync(dir).filter(
        (name) => provider.clipIdFromFileName(name) !== null && regularFileBytes(join(dir, name)) > 0
    );
    const rows: ClipDownloadRow[] = [];
    // Several files can hold one clip in different qualities: they share one request.
    const requests = new Map<string, Promise<Clip>>();
    await mapPool({
        items: files,
        jobs,
        signal,
        task: async (name) => {
            const id = provider.clipIdFromFileName(name) ?? "";

            try {
                const request = requests.get(id) ?? provider.fetchClip(id, signal);
                requests.set(id, request);
                const clip = await request;
                rows.push({
                    clip,
                    output: join(dir, name),
                    status: "exists",
                    bytes: regularFileBytes(join(dir, name)),
                    quality: null,
                });
            } catch (error) {
                signal.throwIfAborted();
                logger.warn({ error, provider: provider.id, file: name }, "Clip of a file is not readable");
                const reason = error instanceof Error ? error.message : String(error);
                out.log.warn(`${unresolvedLine({ input: name, error: reason })}; left out`);
            }
        },
    });
    // Requests finish in any order; the file order makes a rerun record the same file last.
    return rows.sort((a, b) => a.output.localeCompare(b.output));
}

function offsetCell(clip: ManifestClip): string {
    const source = clip.source;

    if (source?.vodOffsetSec == null || source.vodEndOffsetSec == null) {
        return "";
    }

    const mark = source.offsetFrom === "stream-start" ? "~" : "";
    return `${mark}${formatTimecode(source.vodOffsetSec)}-${formatTimecode(source.vodEndOffsetSec)}`;
}

function renderManifest(manifest: ClipsManifest): number {
    const duplicateOf = new Map<string, string>();
    const insideOf = new Map<string, string>();

    visitOverlaps(manifest, (overlap) => {
        if (overlap.duplicate) {
            duplicateOf.set(`${overlap.provider}:${overlap.b.id}`, overlap.a.id);
        } else if (overlap.containedId) {
            insideOf.set(
                `${overlap.provider}:${overlap.containedId}`,
                overlap.containedId === overlap.a.id ? overlap.b.id : overlap.a.id
            );
        }
    });

    let count = 0;

    for (const providerId of CLIP_PROVIDER_IDS) {
        const section = manifest.providers[providerId];
        const clips = Object.values(section?.clips ?? {});
        count += clips.length;
        const byStream = Map.groupBy(clips, (clip) => clip.source?.streamId ?? "");

        for (const [streamId, group] of [...byStream].sort(([a], [b]) => b.localeCompare(a))) {
            const vod = section?.vods[streamId];
            const head = vod
                ? `${escapeTerminalControls(vod.title)} (${vod.startedAt.slice(0, 16).replace("T", " ")} UTC, ${vod.access}) ${vod.pageUrl ?? ""}`
                : streamId
                  ? `Stream ${streamId} (not in the channel's VOD list)`
                  : "No stream known";
            out.println(`${CLIP_PROVIDERS[providerId].label}: ${head}`);
            const table = createBoxTable(["IN VOD", "STREAM TIME", "TITLE", "LENGTH", "NOTE", "FILE"]);
            const sorted = group.sort(
                (a, b) =>
                    (a.source?.vodOffsetSec ?? 0) - (b.source?.vodOffsetSec ?? 0) ||
                    a.createdAt.localeCompare(b.createdAt)
            );

            for (const clip of sorted) {
                const identity = `${providerId}:${clip.id}`;
                const twin = duplicateOf.get(identity);
                table.push([
                    offsetCell(clip),
                    clip.source?.startAt ? new Date(clip.source.startAt).toLocaleTimeString("en-GB") : "",
                    truncateDisplay(escapeTerminalControls(clip.title), 36),
                    formatDuration(clip.durationSec, "s"),
                    twin
                        ? `same as ${twin.slice(-6)}`
                        : insideOf.has(identity)
                          ? `inside ${insideOf.get(identity)?.slice(-6)}`
                          : clip.status === "failed"
                            ? "failed"
                            : "",
                    truncateDisplay(clip.file ?? "", 40),
                ]);
            }

            out.println(table.toString());
        }
    }

    out.log.info(
        `${count} clips, ${duplicateOf.size} duplicates of another clip, ${insideOf.size} inside a longer clip. "~" marks an offset counted from the stream start (the VOD playlist is closed), a few seconds off.`
    );
    return count;
}

async function runManifest(provider: ClipProvider, dirInput: string, flags: ManifestFlags): Promise<void> {
    const dir = resolve(dirInput);
    const jobs = Math.max(1, parseNonNegativeInt(flags.jobs, "--jobs"));
    let manifest = readManifest(dir);

    if (flags.backfill) {
        manifest = await withInterrupt(
            async (signal) => {
                const spinner = flags.json ? null : out.spinner();
                spinner?.start(`Reading the ${provider.label} clips of the files in ${dir}`);
                const rows = await rowsFromFiles({ provider, dir, jobs, signal });
                spinner?.message(`Reading where ${rows.length} clips sit in their VODs`);
                const updated = await updateManifest({ provider, dir, rows, jobs, signal });
                spinner?.stop(`${rows.length} ${provider.label} clip files recorded`);
                return updated;
            },
            { handleTermination: true }
        );
    }

    if (flags.json) {
        out.result({ path: join(dir, CLIPS_MANIFEST_FILE), manifest, overlaps: findOverlaps(manifest) });
        return;
    }

    if (renderManifest(manifest) === 0) {
        out.log.warn(
            `${join(dir, CLIPS_MANIFEST_FILE)} lists no clips. Record the files here: ${command(provider, "manifest", dirInput, "--backfill")}`
        );
    }
}

async function runCheck({
    provider,
    dirInput,
    repair,
    flags,
}: {
    provider: ClipProvider;
    dirInput: string;
    /** `clips repair`; without it nothing changes. */
    repair: boolean;
    flags: CheckFlags;
}): Promise<void> {
    const dir = resolve(dirInput);
    const jobs = Math.max(1, parseNonNegativeInt(flags.jobs, "--jobs"));
    const { files, unrecorded } = await withInterrupt(
        async (signal) => {
            const spinner = flags.json ? null : out.spinner();
            spinner?.start(`Reading the ${provider.label} clips in ${dir}`);
            const checked = await (repair ? repairClipFiles : checkClipFiles)({
                provider,
                dir,
                jobs,
                signal,
                onFile: (row, done, total) =>
                    spinner?.message(`${done}/${total}: ${escapeTerminalControls(row.title)}`),
            });
            spinner?.stop(`${checked.files.length} ${provider.label} clip files read`);
            return checked;
        },
        { handleTermination: true }
    );
    const found = files.filter((row) => row.state !== "whole");
    const count = (state: ClipFileState) => files.filter((row) => row.state === state).length;
    const open = count("holes") + count("kept") + count("unreadable");

    if (open > 0) {
        process.exitCode = 1;
    }

    if (flags.json) {
        out.result({ dir, read: files.length, whole: count("whole"), files: found, unrecorded });
        return;
    }

    if (found.length > 0) {
        const table = createBoxTable(["TITLE", "FILE", "FOUND"]);

        for (const row of found) {
            table.push([
                truncateDisplay(escapeTerminalControls(row.title), 32),
                row.file,
                escapeTerminalControls(sayCheck(row)),
            ]);
        }

        out.println(table.toString());
    }

    const parts = [
        `${count("whole")} whole`,
        ...(repair ? [`${count("repaired")} loaded again`, `${count("kept")} kept with holes`] : []),
        ...(repair ? [] : [`${count("holes")} with holes`]),
        ...(count("unreadable") > 0 ? [`${count("unreadable")} cannot be read`] : []),
        ...(count("gone") > 0 ? [`${count("gone")} not in the folder`] : []),
    ];
    out.log.info(`${parts.join(", ")}.`);

    if (count("holes") > 0) {
        out.log.info(`Load them again: ${command(provider, "clips", "repair", dirInput)}`);
    }

    if (unrecorded.length > 0) {
        out.log.warn(
            `${unrecorded.length} clip files are not in the manifest, so nobody read them. Record them first: ${command(provider, "manifest", dirInput, "--backfill")}`
        );
    }
}

/** `1:02:03`, `62:03`, plain seconds or a duration (`90m`, `2h`), as seconds into the VOD. */
function parseOffsetFlag(flag: string, value: string): number {
    const timecode = parseTimecode(value);

    if (timecode !== null) {
        return timecode;
    }

    const ms = parseDuration(value);

    if (ms > 0) {
        return ms / 1000;
    }

    throw new Error(`${flag} "${value}" is neither a timecode (1:02:03, 62:03, 3723) nor a duration (90m, 2h)`);
}

async function clipFromInput(provider: ClipProvider, input: string, signal: AbortSignal): Promise<Clip> {
    const target = provider.parseTarget(input);

    if (target.kind !== "clip") {
        throw new Error(`--clip "${input}" is not a ${provider.label} clip URL or clip id`);
    }

    return provider.fetchClip(target.id, signal);
}

async function vodFromInput(provider: ClipProvider, input: string, signal: AbortSignal): Promise<Vod> {
    const target = provider.parseTarget(input);

    if (target.kind !== "vod") {
        throw new Error(`"${input}" is not a ${provider.label} VOD URL or VOD id`);
    }

    return provider.fetchVod(target.id, signal);
}

async function runDownloadVod(provider: ClipProvider, input: string | undefined, flags: VodFlags): Promise<void> {
    if (!input && !flags.clip) {
        out.log.error(`Name a VOD or a clip: ${command(provider, "download-vod", "--clip", "<clip url>")}`);
        process.exitCode = 1;
        return;
    }

    if (flags.clip && (flags.from !== undefined || flags.to !== undefined)) {
        out.log.error("--clip sets the range itself (the clip plus --pad); leave out --from and --to");
        process.exitCode = 1;
        return;
    }

    let padSec: number;
    let fromFlag: number | null;
    let toFlag: number | null;

    try {
        padSec = requireDuration(flags.pad) / 1000;
        fromFlag = flags.from !== undefined ? parseOffsetFlag("--from", flags.from) : null;
        toFlag = flags.to !== undefined ? parseOffsetFlag("--to", flags.to) : null;
    } catch (error) {
        out.log.error(
            error instanceof Error
                ? error.message.replace(/^Invalid duration/, "--pad: invalid duration")
                : String(error)
        );
        process.exitCode = 1;
        return;
    }

    const outDir = resolve(flags.outDir);
    const jobs = Math.max(1, parseNonNegativeInt(flags.jobs, "--jobs"));

    await withInterrupt(
        async (signal) => {
            const clip = flags.clip ? await clipFromInput(provider, flags.clip, signal) : null;
            const vod = input
                ? await vodFromInput(provider, input, signal)
                : clip
                  ? await provider.vodOfClip(clip, signal)
                  : null;

            if (!vod) {
                throw new Error("Name a VOD or pass --clip");
            }

            if (clip && clip.streamId !== vod.streamId) {
                throw new Error(
                    `Clip ${clip.id} was cut from stream ${clip.streamId ?? "(none named)"}, and the VOD ${vod.id} records stream ${vod.streamId}; leave out [vod] to cut the clip's own VOD`
                );
            }

            const playback = await provider.vodPlayback({ vod, quality: flags.quality, signal });
            let fromSec = fromFlag ?? 0;
            let toSec = toFlag ?? playback.durationSec;

            if (clip) {
                const placed = await provider.placeClips({ clips: [clip], jobs: 1, signal, vod: { vod, playback } });
                const source = placed.sources.get(clip.id);

                if (source?.vodOffsetSec == null || source.vodEndOffsetSec == null) {
                    throw new Error(`The place of clip ${clip.id} in its VOD is unknown`);
                }

                fromSec = Math.max(0, source.vodOffsetSec - padSec);
                toSec = source.vodEndOffsetSec + padSec;
            }

            toSec = Math.min(toSec, playback.durationSec);

            if (toSec <= fromSec) {
                throw new Error(
                    `The range ${formatTimecode(fromSec)}-${formatTimecode(toSec)} is empty or past the VOD's end (${formatTimecode(playback.durationSec)})`
                );
            }

            mkdirSync(outDir, { recursive: true });
            readManifest(outDir);
            const reporter = progressReporter({
                title: `Cutting ${formatTimecode(fromSec)}-${formatTimecode(toSec)} of ${escapeTerminalControls(vod.title)} (${playback.variantName})`,
                json: Boolean(flags.json),
                progress: Boolean(flags.progress),
            });
            const result = await downloadVodPart({
                vod,
                playback,
                fromSec,
                toSec,
                outDir,
                force: Boolean(flags.force),
                fetchPlaylist: provider.fetchPlaylist,
                jobs,
                signal,
                onProgress: reporter.report,
            });
            const file = basename(result.output);
            const part = {
                file,
                vodId: vod.id,
                streamId: vod.streamId,
                vodPageUrl: vod.pageUrl,
                fromSec,
                toSec,
                quality: playback.variantName,
                bytes: result.bytes,
                savedAt: new Date().toISOString(),
                clipId: clip?.id ?? null,
            };
            await updateManifestFile({
                dir: outDir,
                signal,
                change: (manifest) => {
                    const section = providerSection(manifest, provider.id);
                    recordVods(section, [{ vod, playback }]);
                    section.vodParts[file] = (result.status === "exists" ? section.vodParts[file] : undefined) ?? part;
                },
            });

            if (flags.json) {
                out.result({ ...part, status: result.status, output: result.output, holes: result.holes });
                return;
            }

            reporter.stop(result.status === "saved" ? "Cut saved" : "Cut already there");
            out.log.info(`${result.output} (${formatBytes(result.bytes)})`);

            if (result.holes === null) {
                out.log.warn("Whether this cut has holes was not written down: cut it again with --force to check");
            }

            for (const hole of result.holes ?? []) {
                const span = `${formatTimecode(hole.fromSec)}-${formatTimecode(hole.toSec)}`;
                const why = {
                    lost: `is missing: ${provider.label} no longer has these parts`,
                    muted: `has no sound: ${provider.label} muted it`,
                    gap: "is missing in the file, although every part was loaded: the stream broke off there",
                }[hole.kind];
                out.log.warn(`${span} ${why}`);
            }
        },
        { handleTermination: true }
    );
}

async function runDownloadChat(provider: ClipProvider, input: string, flags: ChatFlags): Promise<void> {
    const jobs = Math.max(1, parseNonNegativeInt(flags.jobs, "--jobs"));
    const fromSec = flags.from === undefined ? 0 : parseOffsetFlag("--from", flags.from);
    const toFlag = flags.to === undefined ? null : parseOffsetFlag("--to", flags.to);

    await withInterrupt(
        async (signal) => {
            const vod = await vodFromInput(provider, input, signal);
            const refusal = await provider.refusal(vod, signal);

            if (refusal) {
                throw new Error(refusal);
            }

            const toSec = Math.min(toFlag ?? vod.durationSec, vod.durationSec);
            const isRanged = flags.from !== undefined || flags.to !== undefined;

            if (vod.live && isRanged) {
                throw new Error("A running stream is written down from its start: --from and --to work after it ends");
            }

            if (!vod.live && toSec <= fromSec) {
                throw new Error(
                    `The range ${formatTimecode(fromSec)}-${formatTimecode(toSec)} is empty or past the VOD's end (${formatTimecode(vod.durationSec)})`
                );
            }

            const recording = {
                vod,
                file: flags.chatFile ? resolve(flags.chatFile) : undefined,
                span: isRanged ? { fromSec, toSec } : undefined,
            };
            const prefer = await pickEnumFlag({
                tool: toolCommand("video", provider.id),
                subcommand: ["download-chat", input],
                flag: "--source",
                given: flags.source,
                values: CHAT_SOURCE_IDS,
            });

            if (prefer === null) {
                return;
            }

            const { source, why } = await pickChatSource(recording, { prefer, signal });
            out.log.info(`Chat from ${source.title}: ${why}`);

            if (vod.live) {
                const output = resolve(flags.out ?? chatFileName({ vod, fromSec: 0, toSec: vod.durationSec }));
                mkdirSync(dirname(output), { recursive: true });
                const reporter = liveProgressReporter({
                    title: `Live chat of ${escapeTerminalControls(vod.title)}`,
                    json: Boolean(flags.json),
                    progress: Boolean(flags.progress),
                });
                const saved = await recordLiveChat({
                    recording,
                    source,
                    output,
                    force: Boolean(flags.force),
                    lookUp: () => provider.fetchVod(vod.id, signal),
                    signal,
                    onProgress: reporter.report,
                });
                reporter.stop(`${saved.messages} messages`);

                if (flags.json) {
                    out.result({ provider: provider.id, vodId: vod.id, vodPageUrl: vod.pageUrl, ...saved });
                    return;
                }

                out.println(
                    saved.status === "exists"
                        ? `${saved.output} is there already and was not replaced. What was recorded stays beside it in .live; --force replaces the file.`
                        : `${saved.messages} messages written to ${saved.output}`
                );
                return;
            }

            const output = resolve(flags.out ?? chatFileName({ vod, fromSec, toSec }));
            mkdirSync(dirname(output), { recursive: true });
            const reporter = progressReporter({
                title: `Chat ${formatTimecode(fromSec)}-${formatTimecode(toSec)} of ${escapeTerminalControls(vod.title)}`,
                json: Boolean(flags.json),
                progress: Boolean(flags.progress),
            });
            const result = await downloadChat({
                recording,
                source,
                fromSec,
                toSec,
                output,
                force: Boolean(flags.force),
                jobs,
                signal,
                onProgress: reporter.report,
            });

            if (flags.json) {
                out.result({
                    provider: provider.id,
                    vodId: vod.id,
                    vodPageUrl: vod.pageUrl,
                    fromSec,
                    toSec,
                    ...result,
                });
                return;
            }

            reporter.stop(result.status === "saved" ? "Chat saved" : "Chat already there");
            out.log.info(`${result.output} (${formatCount(result.messages, "message")}, ${formatBytes(result.bytes)})`);
        },
        { handleTermination: true }
    );
}

async function runVods(provider: ClipProvider, channelInput: string, flags: { json?: boolean }): Promise<void> {
    const target = provider.parseTarget(channelInput);

    if (target.kind !== "channel") {
        out.log.error(`"${channelInput}" is not a ${provider.label} channel`);
        process.exitCode = 1;
        return;
    }

    const vods = await withInterrupt((signal) => provider.listVods(target.channel, signal), {
        handleTermination: true,
    });

    if (flags.json) {
        out.result({ provider: provider.id, channel: target.channel, vods });
        return;
    }

    const table = createBoxTable(["STARTED", "TITLE", "LENGTH", "ACCESS", "VOD"]);

    for (const vod of vods) {
        table.push([
            new Date(vod.startedAt).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" }),
            truncateDisplay(escapeTerminalControls(vod.title), 44),
            vod.live ? "live" : formatTimecode(vod.durationSec),
            vod.access === "public" ? formatDotStatus("ok", "public") : formatDotStatus("dim", vod.access),
            vod.pageUrl ?? "",
        ]);
    }

    out.println(table.toString());
    out.log.info(
        `${vods.length} VODs. Cut a part: ${command(provider, "download-vod", "<VOD url>", "--from", "1:00:00", "--to", "1:05:00")}`
    );
}

function filterOptions(provider: ClipProvider, subcommand: Command): Command {
    return subcommand
        .option(
            "--sort [value]",
            `${provider.sorts.join(", ")} (default: the page URL's sort, else ${provider.sorts[0]})`
        )
        .option(
            "--range [value]",
            `${CLIP_RANGES.join(", ")} (default: the page URL's range, else ${provider.defaultRange})`
        )
        .option("--limit <n>", "Most clips taken from each channel, 0 for all", "20")
        .option(
            "--since <when>",
            "Only clips made since then: a duration back from now (12h, 90m, 2d), HH:MM or an ISO date"
        )
        .option("--json", "Print the result as JSON");
}

/** `tools video <provider> list-clips|download|channel|vods|download-vod|download-chat|clips check|repair|manifest`, the same for every provider. */
export function registerClipCommands(program: Command, provider: ClipProvider): void {
    const root = program.command(provider.id).description(`List and download ${provider.label} clips and VODs`);

    filterOptions(
        provider,
        root
            .command("list-clips <channel>")
            .description(
                `List a channel's clips. <channel> is a name, a channel page or a clips page such as ${provider.exampleClipsUrl}`
            )
    ).action(async (input: string, flags: ListFlags) => {
        await runList(provider, input, flags);
    });

    filterOptions(
        provider,
        root
            .command("download <targets...>")
            .description(
                `Download clips as MP4 (ffmpeg -c copy, no re-encode). A target is a clip URL or id, or a channel or clips page, which downloads the clips list-clips shows for it. A clip already saved is skipped. The folder's ${CLIPS_MANIFEST_FILE} records each clip with its title, URL and place in its VOD.`
            )
            .option(
                "--quality <name>",
                provider.clipQualities
                    ? "best (default), worst, a height such as 720p, or a name such as 720p60. A clip without it fails and names the qualities it has."
                    : `best (default). ${provider.label} serves each clip in the stream's own quality only.`
            )
            .option("--out-dir <dir>", "Folder for the MP4 files", ".")
            .option("--jobs <n>", "Clips downloaded at once", "3")
            .option("--force", "Download a clip again even when its file exists")
    ).action(async (inputs: string[], flags: DownloadFlags) => {
        await runDownload(provider, inputs, flags);
    });

    registerChannelCommand({
        root,
        label: provider.label,
        read: async (input, signal) => {
            const target = provider.parseTarget(input);

            if (target.kind !== "channel") {
                throw new Error(`"${input}" is not a ${provider.label} channel`);
            }

            return provider.readChannel(target.channel, signal);
        },
    });

    root.command("vods <channel>")
        .description("List a channel's streams and their VODs, with each VOD's access")
        .option("--json", "Print the result as JSON")
        .action(async (channel: string, flags: { json?: boolean }) => {
            await runVods(provider, channel, flags);
        });

    root.command("download-vod [vod]")
        .description(
            `Cut a VOD, or a part of it, into an MP4 (ffmpeg -c copy). [vod] is a VOD URL or id; with --clip it may be left out, and the cut is the clip's moment in its VOD plus --pad on each side. A cut of 10 minutes or more is saved in parts first: run the same command again to go on with a stopped one. The cut is recorded in the folder's ${CLIPS_MANIFEST_FILE}.`
        )
        .option("--clip <clip>", "Cut the VOD around this clip (a clip URL or id)")
        .option("--pad <duration>", "With --clip: extra time before and after the clip", "30s")
        .option("--from <time>", "Start, into the VOD: 1:02:03, 62:03, seconds or 90m")
        .option("--to <time>", "End, into the VOD (default: the VOD's end)")
        .option("--quality <name>", "best (default), worst, a height such as 720p, or a variant name such as 720p60")
        .option("--out-dir <dir>", "Folder for the MP4", ".")
        .option("--jobs <n>", "Parts of a long cut fetched at once", "6")
        .option("--force", "Cut again even when the file exists")
        .option("--progress", "With --json: one JSON line per progress step on stderr")
        .option("--json", "Print the result as JSON")
        .action(async (vod: string | undefined, flags: VodFlags) => {
            await runDownloadVod(provider, vod, flags);
        });

    root.command("download-chat <vod>")
        .description(
            "Save the chat replay of a finished stream, or a part of it, as JSON lines: one message per line with its second in the VOD, the user, the text and the emotes. Run the same command again to go on with a stopped one."
        )
        .option("--from <time>", "Start, into the VOD: 1:02:03, 62:03, seconds or 90m")
        .option("--to <time>", "End, into the VOD (default: the VOD's end)")
        .option("--out <file>", "The file to write (default: named after the VOD, in this folder)")
        .option("--jobs <n>", "Stretches of the chat read at once", "4")
        .option(
            "--source [id]",
            `Where the chat comes from (${CHAT_SOURCE_IDS.join(", ")}; default: the fastest that fits)`
        )
        .option("--chat-file <file>", "A saved chat or a TwitchDownloader JSON file to read instead")
        .option("--force", "Save it again even when the file exists")
        .option("--progress", "With --json: one JSON line per progress step on stderr")
        .option("--json", "Print where it was saved, and how many messages, as JSON")
        .action(async (vod: string, flags: ChatFlags) => {
            await runDownloadChat(provider, vod, flags);
        });

    const clips = root.command("clips").description("Look after the clips that are already saved");

    clips
        .command("check <dir>")
        .description(
            `Read every ${provider.label} clip that the folder's ${CLIPS_MANIFEST_FILE} names, and list the files that miss a part of their picture or sound. It exits with 1 when there are any, and changes nothing.`
        )
        .option("--jobs <n>", "Files at once", "3")
        .option("--json", "Print what was found as JSON")
        .action(async (dir: string, flags: CheckFlags) => {
            await runCheck({ provider, dirInput: dir, repair: false, flags });
        });

    clips
        .command("repair <dir>")
        .description(
            `Load each ${provider.label} clip with missing parts again beside the old file, check it, and only then put it in its place; a clip that the site no longer has keeps its file. It also brings the sizes in ${CLIPS_MANIFEST_FILE} up to date.`
        )
        .option("--jobs <n>", "Files at once", "3")
        .option("--json", "Print what was found as JSON")
        .action(async (dir: string, flags: CheckFlags) => {
            await runCheck({ provider, dirInput: dir, repair: true, flags });
        });

    root.command("manifest <dir>")
        .description(
            `Show a download folder's ${CLIPS_MANIFEST_FILE}: the clips by VOD with their time in the VOD and the duplicates. --backfill records the ${provider.label} clip files already in the folder.`
        )
        .option(
            "--backfill",
            `Read every ${provider.label} clip file in the folder again and record it with its VOD time`
        )
        .option("--jobs <n>", "Requests at once", "2")
        .option("--json", "Print the manifest and the overlaps as JSON")
        .action(async (dir: string, flags: ManifestFlags) => {
            await runManifest(provider, dir, flags);
        });
}

/** Every provider's command tree. */
export function registerAllClipCommands(program: Command): void {
    for (const id of CLIP_PROVIDER_IDS) {
        registerClipCommands(program, CLIP_PROVIDERS[id]);
    }
}
