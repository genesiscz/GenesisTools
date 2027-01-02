import { readFileSync } from "node:fs";
import { suggestEnumFlag } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { refuseWithoutPerson } from "@genesiscz/utils/cli/person";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import type { Command } from "commander";
import { CLIP_PLATFORMS, readChannels } from "../lib/channels";
import { LIVE_POSTING, type PostingDeps } from "../lib/publishers/deps";
import { type PostPreview, type PostRequest, previewPost } from "../lib/publishers/post-preview";
import { listPosts, type PostRecord } from "../lib/publishers/post-record";
import { finishByHand, forgetPost, refreshPosts, startPost } from "../lib/publishers/posting";
import { DISCLOSURES, type Platform } from "../lib/publishers/types";
import { findChannel } from "../lib/publishing";
import { registerPlanCommands } from "./plans";
import { allLines, DISCLOSURE_LABELS, localTime, parseTime, previewLines, recordLines } from "./post-lines";

interface PostFlags {
    channel?: string;
    to?: string | true;
    by?: string;
    caption?: string;
    captionFile?: string;
    cover?: string;
    at?: string;
    title?: string;
    tags?: string;
    ai?: string;
    disclosure?: string | true;
    set?: string[];
    preview?: boolean;
    json?: boolean;
}

interface PostsFlags {
    refresh?: boolean;
    platform?: string;
    link?: string;
    forget?: boolean;
    json?: boolean;
}

const quiet = (flags: { json?: boolean }) => Boolean(flags.json) || isQuietOutput("text");
const collect = (value: string, all: string[] = []) => [...all, value];

/** Moved to the shared CLI helpers; the other commands of this folder import it from here. */
export { refuseWithoutPerson };

function platformsOf(value: string | true | undefined): Platform[] | null {
    const names = typeof value === "string" ? value.split(",").map((name) => name.trim()) : [];
    const known = CLIP_PLATFORMS.filter((platform) => names.includes(platform));

    if (names.length === 0 || known.length !== new Set(names).size) {
        out.log.error(suggestEnumFlag("tools clips", "--to", [...CLIP_PLATFORMS]));
        process.exitCode = 1;
        return null;
    }

    return known;
}

/** `way=direct` is for every site, `tiktok.way=direct` for one. */
export function settingsFor(platform: Platform, given: readonly string[]): Record<string, string> {
    const settings: Record<string, string> = {};

    for (const item of given) {
        const at = item.indexOf("=");
        const parts = item.slice(0, Math.max(0, at)).split(".");
        const [name, only] = [...parts].reverse();

        if (!name || parts.length > 2 || (only !== undefined && !CLIP_PLATFORMS.some((known) => known === only))) {
            throw new Error(
                `--set "${item}" is not <choice>=<value> or <platform>.<choice>=<value>, with a platform of ${CLIP_PLATFORMS.join(", ")}`
            );
        }

        if (!only || only === platform) {
            settings[name] = item.slice(at + 1);
        }
    }

    return settings;
}

/** Asks for what nobody has chosen yet; false when nothing was open. */
async function askOpenChoices(preview: PostPreview, request: PostRequest): Promise<boolean> {
    let asked = false;

    if (preview.disclosure === null) {
        const options = DISCLOSURES.map((value) => ({ value, label: DISCLOSURE_LABELS[value] }));
        request.disclosure = await p.select({ message: "How is the post labelled?", options });
        asked = true;
    }

    for (const field of preview.fields.filter((item) => item.value === null)) {
        const free = field.options.filter((option) => !option.blocked);

        if (free.length > 0) {
            const options = free.map((option) => ({ value: option.id, label: option.label }));
            const answer = await p.select({ message: field.label, options });
            request.settings = { ...request.settings, [field.id]: answer };
            asked = true;
        }
    }

    return asked;
}

/** Shows the post until a person says yes to exactly what is on the screen; null when the person stops. */
async function confirmPost(deps: PostingDeps, request: PostRequest): Promise<PostPreview | null> {
    for (;;) {
        const { preview } = await withInterrupt((signal) => previewPost(deps, request, signal), {
            handleTermination: true,
        });

        if (await askOpenChoices(preview, request)) {
            continue;
        }

        out.println(`\n${previewLines(preview).join("\n")}\n`);
        const now = preview.resumes ? "Go on with the stopped upload" : `Send it to ${preview.publisherTitle} now`;
        const byHand = "Copy the caption, show the file and open the page";
        const planned = preview.at ? `Plan it for ${localTime(preview.at)}` : null;
        const go = { value: "go", label: planned ?? (preview.posts ? now : byHand) };
        const action = await p.select({
            message: preview.ready ? "Is this right?" : "This cannot be posted as it is",
            options: [
                { value: "stop", label: "Stop, send nothing" },
                { value: "caption", label: "Change the caption" },
                ...(preview.ready ? [go] : []),
            ],
            initialValue: "stop",
        });

        if (action === "stop") {
            return null;
        }

        if (action === "go") {
            return preview;
        }

        request.caption = await p.editor({ message: "The caption", initialValue: preview.caption });
    }
}

/** After a post by hand: the link, so that the views and the submission find it. */
async function askLink(record: PostRecord): Promise<PostRecord> {
    const url = await p.text({
        message: "The public link of the post (empty: not posted yet, or later)",
        validate: (value) => (!value || URL.canParse(value) ? undefined : "That is not a link"),
    });

    if (url) {
        return finishByHand(record.clipId, record.platform, url);
    }

    const posted = await p.confirm({ message: "Is it posted already?", initialValue: false });
    return posted ? finishByHand(record.clipId, record.platform, null) : record;
}

async function postOne(deps: PostingDeps, request: PostRequest): Promise<void> {
    const preview = await confirmPost(deps, request);

    if (!preview) {
        out.println("Nothing was sent.");
        return;
    }

    const spinner = p.spinner();
    spinner.start(`${preview.publisherTitle}: preparing`);
    let record: PostRecord;

    try {
        record = await withInterrupt(
            (signal) =>
                startPost(
                    deps,
                    { ...request, caption: preview.caption, fingerprint: preview.fingerprint },
                    {
                        signal,
                        progress: (fraction, message) =>
                            spinner.message(fraction === null ? message : `${message} ${Math.round(fraction * 100)} %`),
                    }
                ),
            { handleTermination: true }
        );
    } catch (error) {
        spinner.stop(`${preview.publisherTitle}: stopped`);
        throw error;
    }

    spinner.stop(preview.publisherTitle);
    out.println((await recordLines(record)).join("\n"));

    if (record.state === "planned") {
        out.println(
            `Nothing was sent. ${toolCommand("daemon")} must run at that time: ${toolCommand("daemon status")}. See: ${toolCommand("clips plans")}`
        );
        return;
    }

    if (!preview.posts) {
        record = await askLink(record);
        out.println((await recordLines(record))[0] ?? "");
    }

    for (const finding of preview.findings.filter((item) => item.rule === "submit")) {
        out.println(`Do not forget: ${finding.message}`);
    }
}

function requestsOf(
    clipId: string,
    platforms: readonly Platform[],
    channelId: string,
    flags: PostFlags
): PostRequest[] {
    const { disclosure } = flags;
    const label = DISCLOSURES.find((item) => item === disclosure);

    if (disclosure !== undefined && !label) {
        throw new Error(suggestEnumFlag("tools clips", "--disclosure", [...DISCLOSURES]));
    }

    const coverSec = flags.cover === undefined ? undefined : Number(flags.cover);

    if (coverSec !== undefined && !(coverSec >= 0)) {
        throw new Error(`--cover "${flags.cover}" is no second of the clip`);
    }

    const caption = flags.captionFile ? readFileSync(flags.captionFile, "utf8").trim() : flags.caption;
    const at = flags.at === undefined ? undefined : parseTime(flags.at);
    const tags = flags.tags?.split(",").flatMap((tag) => tag.trim() || []);
    return platforms.map((platform) => ({
        clipId,
        channelId,
        platform,
        publisher: flags.by,
        caption,
        title: flags.title,
        tags,
        at,
        madeByAi: flags.ai ? { made: true, reason: flags.ai } : undefined,
        disclosure: label,
        coverSec,
        settings: settingsFor(platform, flags.set ?? []),
    }));
}

function registerPost(program: Command): void {
    program
        .command("post <clip>")
        .description("post a finished clip after a person has looked at it and said yes")
        .option("--channel <id>", "the channel it goes to")
        .option("--to [platforms]", "tiktok, instagram, youtube, x, facebook, separated by commas")
        .option("--by <publisher>", "the way: manual posts by hand also on a connected account")
        .option("--caption <text>", "the caption (default: made from the title, the credit and the programme's tags)")
        .option("--caption-file <path>", "the caption from a file")
        .option("--title <text>", "the title, for a site that has one (YouTube)")
        .option("--tags <words>", "words for search, separated by commas (default: the caption's hashtags)")
        .option("--at <time>", 'post later: "2026-12-29 18:00". YouTube keeps it; else this Mac posts it')
        .option("--cover <second>", "the frame that stands for the clip (default: the first)")
        .option("--disclosure [label]", "none, own-brand or paid; a programme that pays needs one of them")
        .option("--ai <what>", "AI made or changed what is seen or heard, such as a generated voice")
        .option("--set <choice=value>", "a choice of the site, such as tiktok.way=direct (repeatable)", collect)
        .option("--preview", "show what would go out, and send nothing")
        .option("--json", "with --preview: print it as JSON")
        .action(async (clipId: string, flags: PostFlags) => {
            const platforms = platformsOf(flags.to);

            if (!platforms) {
                return;
            }

            if (!flags.channel) {
                const known = readChannels().channels.map((channel) => channel.id);
                throw new Error(
                    `--channel is missing. Channels: ${known.join(", ") || `none yet (${toolCommand("clips channels add")})`}`
                );
            }

            findChannel(readChannels(), flags.channel);
            const requests = requestsOf(clipId, platforms, flags.channel, flags);

            if (flags.preview) {
                const previews = await withInterrupt(
                    async (signal) => {
                        const all: PostPreview[] = [];

                        for (const request of requests) {
                            all.push((await previewPost(LIVE_POSTING, request, signal)).preview);
                        }

                        return all;
                    },
                    { handleTermination: true }
                );

                if (quiet(flags)) {
                    out.result(previews);
                } else {
                    out.println(previews.map((preview) => previewLines(preview).join("\n")).join("\n\n"));
                }

                if (previews.some((preview) => !preview.ready)) {
                    process.exitCode = 1;
                }

                return;
            }

            if (
                refuseWithoutPerson(
                    "A post",
                    "--preview shows what would go out. The person runs the command without it."
                )
            ) {
                return;
            }

            for (const request of requests) {
                try {
                    await postOne(LIVE_POSTING, request);
                } catch (error) {
                    // The next site has nothing to do with this one's fault.
                    out.log.error(`${request.platform}: ${error instanceof Error ? error.message : String(error)}`);
                    process.exitCode = 1;
                }
            }
        });
}

function onePlatform(clipId: string, value: string | undefined): Platform {
    const open = listPosts(clipId);
    const platform = CLIP_PLATFORMS.find(
        (item) => item === (value ?? (open.length === 1 ? open[0]?.platform : undefined))
    );

    if (!platform) {
        throw new Error(
            `--platform is needed: ${open.map((post) => post.platform).join(", ") || "no post of this clip yet"}`
        );
    }

    return platform;
}

function registerPosts(program: Command): void {
    program
        .command("posts [clip]")
        .description("what happened to the posts; it reads the saved state only")
        .option("--refresh", "ask the sites (sends nothing, but may renew a login)")
        .option("--platform <platform>", "the site of --link or --forget")
        .option("--link <url>", "the public link of a post that you finished by hand")
        .option("--forget", "you looked, and the clip is not on the site: it may be posted again")
        .option("--json", "print as JSON")
        .action(async (clipId: string | undefined, flags: PostsFlags) => {
            if (flags.link !== undefined || flags.forget) {
                if (flags.link !== undefined && flags.forget) {
                    throw new Error("--link says that the post is out, --forget that it is not. Give one of them.");
                }

                if (!clipId) {
                    throw new Error(`Name the clip: ${toolCommand("clips posts")} <clip> --link <url>`);
                }

                const platform = onePlatform(clipId, flags.platform);

                if (flags.link !== undefined) {
                    if (!URL.canParse(flags.link)) {
                        throw new Error(`--link "${flags.link}" is not a link`);
                    }

                    await finishByHand(clipId, platform, flags.link);
                } else {
                    if (refuseWithoutPerson("Giving up a post")) {
                        return;
                    }

                    const sure = await p.confirm({
                        message: `Did you look on ${platform}, and the clip is not there (also not as a draft)? If the first try comes after all, a new post puts it there twice.`,
                        initialValue: false,
                    });

                    if (!sure) {
                        return;
                    }

                    await forgetPost(clipId, platform);
                }
            }

            const posts = flags.refresh
                ? await withInterrupt((signal) => refreshPosts(LIVE_POSTING, { clipId, signal }), {
                      handleTermination: true,
                  })
                : listPosts(clipId);

            if (quiet(flags)) {
                out.result(posts);
                return;
            }

            out.println(posts.length > 0 ? (await allLines(posts)).join("\n") : "No posts yet");
        });
}

export function registerPostCommands(program: Command): void {
    registerPost(program);
    registerPosts(program);
    registerPlanCommands(program);
}
