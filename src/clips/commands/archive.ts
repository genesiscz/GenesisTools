import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { listYoutubeVideos, YOUTUBE_TABS, type YoutubeTab } from "@app/video/lib/youtube/list";
import { isInteractive, suggestCommand } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { z } from "zod";
import {
    countByMonth,
    hasEntry,
    loadEntries,
    type Match,
    search,
    setTranscriptsDir,
    transcriptsDir,
} from "../lib/archive";
import { ArchiveRefused, archiveVideo, refusalOf } from "../lib/archive-fetch";
import { profilesDir } from "../lib/settings";
import { youtubeVideoId } from "../lib/sites";

interface AddFlags {
    url?: string;
    limit: string;
    tab: string;
    pause: string;
    json?: boolean;
}

interface FindFlags {
    all?: boolean;
    limit?: string;
    json?: boolean;
}

const quiet = (flags: { json?: boolean }) => Boolean(flags.json) || isQuietOutput("text");

function wholeNumber(flag: string, value: string, least: number): number {
    const number = Number(value);

    if (!Number.isInteger(number) || number < least) {
        throw new Error(`${flag} "${value}" is not a whole number of at least ${least}`);
    }

    return number;
}

const profileLinks = z.object({
    platforms: z.array(z.object({ platform: z.string(), url: z.string() })).default([]),
});

/** The streamer's YouTube channel from the profile, when the profile folder names one. */
async function channelFromProfile(streamer: string): Promise<string | null> {
    const dir = await profilesDir();
    const path = dir ? join(dir, `${streamer}.json`) : null;

    if (!path || !existsSync(path)) {
        return null;
    }

    const parsed = profileLinks.safeParse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));
    return parsed.success ? (parsed.data.platforms.find((item) => item.platform === "youtube")?.url ?? null) : null;
}

async function sourceUrl(streamer: string, given: string | undefined): Promise<string | null> {
    const known = given ?? (await channelFromProfile(streamer));

    if (known) {
        return known;
    }

    if (isInteractive()) {
        const answer = await p.text({ message: "YouTube channel or video URL" });
        return p.isCancel(answer) || !answer ? null : answer;
    }

    out.error(`No YouTube channel is known for ${streamer}. Run:`);
    out.error(suggestCommand("tools clips", { add: ["--url", "<channel or video url>"] }));
    process.exitCode = 1;
    return null;
}

async function videoUrls(url: string, tab: YoutubeTab, limit: number, signal: AbortSignal): Promise<string[]> {
    const id = youtubeVideoId(url);

    if (id) {
        return [`https://www.youtube.com/watch?v=${id}`];
    }

    try {
        const listed = await listYoutubeVideos({ channel: url, tab, limit, exact: false, signal });

        if (!listed.hasTab) {
            throw new Error(`${listed.channelUrl} has no ${tab} tab`);
        }

        return listed.videos.map((video) => video.url);
    } catch (error) {
        throw refusalOf(error) ?? error;
    }
}

async function add(streamer: string, flags: AddFlags): Promise<void> {
    const tab = YOUTUBE_TABS.find((item) => item === flags.tab);

    if (!tab) {
        throw new Error(`--tab "${flags.tab}" is not one of ${YOUTUBE_TABS.join(", ")}`);
    }

    const limit = wholeNumber("--limit", flags.limit, 1);
    const pauseSec = wholeNumber("--pause", flags.pause, 1);
    const url = await sourceUrl(streamer, flags.url);

    if (!url) {
        return;
    }

    const result = { added: 0, had: 0, withoutCaptions: 0, refused: false };

    try {
        await withInterrupt(async (signal) => {
            const urls = await videoUrls(url, tab, limit, signal);
            let asked = 0;

            for (const video of urls) {
                if (hasEntry(streamer, `youtube-${youtubeVideoId(video)}`)) {
                    result.had += 1;
                    continue;
                }

                if (asked > 0) {
                    await new Promise((done) => setTimeout(done, pauseSec * 1000));
                }

                signal.throwIfAborted();
                asked += 1;
                const saved = await archiveVideo({ streamer, url: video, signal });
                result[saved ? "added" : "withoutCaptions"] += 1;

                if (!quiet(flags)) {
                    out.println(`${saved ? "added      " : "no captions"} ${video}`);
                }
            }
        });
    } catch (error) {
        if (!(error instanceof ArchiveRefused)) {
            throw error;
        }

        result.refused = true;
        out.error(error.message);
        process.exitCode = 1;
    }

    if (quiet(flags)) {
        out.result(result);
        return;
    }

    out.println(`${result.added} added, ${result.had} already there, ${result.withoutCaptions} without captions`);
}

/** `<streamer> <words...>`, or `--all <words...>`. */
function target(args: string[], all: boolean | undefined): { streamer: string | null; query: string } {
    const [streamer, words] = all ? [null, args] : [args[0] ?? null, args.slice(1)];

    if (words.length === 0) {
        throw new Error("Give a streamer (or --all) and the words to look for");
    }

    return { streamer, query: words.join(" ") };
}

const whenOf = (match: Match) =>
    match.entry.date ? `${match.entry.date}${match.entry.dateOf === "clip" ? " (clipped)" : ""}` : "date unknown";

function runSearch(args: string[], flags: FindFlags): void {
    const { streamer, query } = target(args, flags.all);
    const matches = search(loadEntries(streamer), query);
    const limit = wholeNumber("--limit", flags.limit ?? "20", 1);

    if (quiet(flags)) {
        out.result(
            matches.slice(0, limit).map(({ entry, text, before, after, sec, link, times }) => ({
                streamer: entry.streamer,
                date: entry.date,
                dateOf: entry.dateOf,
                title: entry.title,
                sec,
                link,
                before,
                text,
                after,
                times,
            }))
        );
        return;
    }

    for (const match of matches.slice(0, limit)) {
        out.println(`${whenOf(match)}  ${streamer ? "" : `${match.entry.streamer}  `}${match.entry.title ?? ""}`);
        out.println(`  ${match.link}`);

        if (match.before) {
            out.println(`    ${match.before}`);
        }

        out.println(`  > ${match.text}`);

        if (match.after) {
            out.println(`    ${match.after}`);
        }
    }

    out.println(`${matches.length} places${matches.length > limit ? `, ${limit} shown (--limit)` : ""}`);
}

function runCount(args: string[], flags: FindFlags): void {
    const { streamer, query } = target(args, flags.all);
    const months = countByMonth(search(loadEntries(streamer), query));

    if (quiet(flags)) {
        out.result(months);
        return;
    }

    const table = createBoxTable(["MONTH", "TIMES", "RECORDINGS"]);

    for (const row of months) {
        table.push([row.month ?? "date unknown", row.times, row.recordings]);
    }

    out.println(table.toString());
    out.println(`${months.reduce((sum, row) => sum + row.times, 0)} times in all`);
}

function runStatus(flags: { json?: boolean }): void {
    const by = new Map<string, { recordings: number; dated: number; first: string; last: string }>();

    for (const { streamer, date } of loadEntries(null)) {
        const row = by.get(streamer) ?? { recordings: 0, dated: 0, first: "", last: "" };
        row.recordings += 1;

        if (date) {
            row.dated += 1;
            row.first = row.first && row.first < date ? row.first : date;
            row.last = row.last > date ? row.last : date;
        }

        by.set(streamer, row);
    }

    const rows = [...by].map(([streamer, row]) => ({ streamer, ...row })).sort((a, b) => b.recordings - a.recordings);
    const source = transcriptsDir();

    if (quiet(flags)) {
        out.result({ transcriptsDir: source, streamers: rows });
        return;
    }

    const table = createBoxTable(["STREAMER", "RECORDINGS", "DATED", "FIRST", "LAST"]);

    for (const row of rows) {
        table.push([row.streamer, row.recordings, row.dated, row.first, row.last]);
    }

    out.println(table.toString());
    out.println(
        `transcripts that already exist: ${source ?? `no folder set (${toolCommand("clips archive source")} <folder>)`}`
    );
}

export function registerArchiveCommand(program: Command): void {
    const archive = program.command("archive").description("what each streamer said, with date, recording and second");

    archive
        .command("add <streamer>")
        .description("save the captions of the newest videos of a channel (never a transcription)")
        .option("--url <url>", "a YouTube channel or video; default is the one in the streamer's profile")
        .option("--limit <n>", "how many of the newest videos", "10")
        .option("--tab <tab>", `${YOUTUBE_TABS.join(", ")}`, "videos")
        .option("--pause <seconds>", "wait between videos", "5")
        .option("--json", "print as JSON")
        .action(add);

    archive
        .command("search <args...>")
        .description("every place where the words were said: search <streamer> <words>, or search --all <words>")
        .option("--all", "search every streamer")
        .option("--limit <n>", "how many places to show", "20")
        .option("--json", "print as JSON")
        .action(runSearch);

    archive
        .command("count <args...>")
        .description("how often per month: count <streamer> <words>, or count --all <words>")
        .option("--all", "count over every streamer")
        .option("--json", "print as JSON")
        .action(runCount);

    archive
        .command("status")
        .description("what the archive holds per streamer")
        .option("--json", "print as JSON")
        .action(runStatus);

    archive
        .command("source <folder>")
        .description("the folder of transcripts that already exist; it is only read")
        .action(async (folder: string) => {
            await setTranscriptsDir(resolve(folder));
            out.println(`transcriptsDir: ${resolve(folder)}`);
        });
}
