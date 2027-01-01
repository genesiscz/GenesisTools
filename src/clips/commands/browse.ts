import type { ClipPageSort, ClipRange } from "@app/video/clips/types";
import { CLIP_PAGE_SORTS, CLIP_PROVIDER_IDS, CLIP_RANGES } from "@app/video/clips/types";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { formatDuration } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable } from "@genesiscz/utils/table";
import { type Command, Option } from "commander";
import { readTyped } from "../lib/browse/input";
import { takeInService } from "../lib/browse/service-call";
import { BrowseSources } from "../lib/browse/sources";
import { listTakes } from "../lib/browse/takes";
import { type BrowseSite, browseSiteSchema } from "../lib/browse/types";
import { providerOfUrl } from "../lib/sites";

interface Listing {
    json?: boolean;
    site?: BrowseSite;
}

/** A channel as it is typed: its address, or a name with --site. */
function channelOf(input: string, site: BrowseSite | undefined): { site: BrowseSite; channel: string } {
    const typed = readTyped(input);

    if (typed.kind === "channel") {
        return typed;
    }

    if (typed.kind === "name" && site) {
        return { site, channel: typed.name };
    }

    const asked = providerOfUrl(input);
    throw new Error(
        typed.kind === "name"
            ? `Say the site of "${input}" with --site ${CLIP_PROVIDER_IDS.join("|")}.`
            : `"${input}" is no channel${asked ? "" : " of Twitch or Kick"}. Give its address, or its name and --site.`
    );
}

const asJson = (options: Listing) => Boolean(options.json) || isQuietOutput("text");

const siteOption = () => new Option("--site <site>", "for a name without an address").choices([...CLIP_PROVIDER_IDS]);

export function registerBrowseCommand(program: Command): void {
    const browse = program.command("browse").description("the channels of Twitch and Kick, their clips and streams");

    browse
        .command("find <name>")
        .description("whom the two sites have of this name")
        .option("--json", "print JSON")
        .action(async (name: string, options: Listing) => {
            const found = await new BrowseSources().find(name.toLowerCase());

            if (asJson(options)) {
                out.result(found);
                return;
            }

            const table = createBoxTable(["SITE", "CHANNEL", "NAME", "FOLLOWERS", "LIVE"]);

            for (const head of found.found) {
                table.push([head.site, head.channel, head.name, String(head.followers ?? "?"), head.live ? "yes" : ""]);
            }

            out.println(table.toString());

            for (const { why } of found.missing) {
                out.println(why);
            }
        });

    browse
        .command("clips <channel>")
        .description("one page of the clips that viewers made")
        .addOption(siteOption())
        .addOption(new Option("--range <range>", "time").choices([...CLIP_RANGES]).default("week"))
        .addOption(new Option("--sort <sort>", "order").choices([...CLIP_PAGE_SORTS]).default("views"))
        .option("--cursor <cursor>", "the next page, as the page before names it")
        .option("--json", "print JSON")
        .action(async (input: string, options: Listing & { range: ClipRange; sort: ClipPageSort; cursor?: string }) => {
            const { site, channel } = channelOf(input, options.site && browseSiteSchema.parse(options.site));
            const page = await new BrowseSources().clips({
                site,
                channel,
                range: options.range,
                sort: options.sort,
                cursor: options.cursor ?? null,
            });

            if (asJson(options)) {
                out.result(page);
                return;
            }

            const table = createBoxTable(["VIEWS", "LENGTH", "DAY", "CLIPPED BY", "TITLE", "URL"]);

            for (const clip of page.clips) {
                table.push([
                    String(clip.views),
                    formatDuration(clip.durationSec, "s", "hms"),
                    clip.createdAt.slice(0, 10),
                    clip.creator ?? "",
                    clip.title,
                    clip.url,
                ]);
            }

            out.println(table.toString());

            if (page.partial) {
                out.println(`The order covers the ${page.partial} most watched clips of this time.`);
            }

            if (page.next) {
                out.println(`More: --cursor ${page.next}`);
            }
        });

    browse
        .command("streams <channel>")
        .description("the past streams of a channel")
        .addOption(siteOption())
        .option("--json", "print JSON")
        .action(async (input: string, options: Listing) => {
            const { site, channel } = channelOf(input, options.site);
            const streams = await new BrowseSources().streams(site, channel);

            if (asJson(options)) {
                out.result(streams);
                return;
            }

            const table = createBoxTable(["DAY", "LENGTH", "TITLE", "URL"]);

            for (const stream of streams) {
                table.push([
                    stream.startedAt.slice(0, 10),
                    formatDuration(stream.durationSec, "s", "hms"),
                    stream.locked ? `${stream.title} (${stream.locked})` : stream.title,
                    stream.url,
                ]);
            }

            out.println(table.toString());
        });

    browse
        .command("take <url...>")
        .description("make drafts of clips, or one full video of them, or find the moments of streams")
        .option("--video", "one full video of them, in this order")
        .option("--moments", "find the moments of these streams")
        .action(async (urls: string[], options: { video?: boolean; moments?: boolean }) => {
            const want = options.moments ? "moments" : options.video ? "video" : "clips";
            out.result(await takeInService({ want, items: urls.map((url) => ({ url, title: url })) }));
        });

    browse
        .command("takes")
        .description("what was taken lately, part by part")
        .action(() => {
            out.result(listTakes());
        });
}
