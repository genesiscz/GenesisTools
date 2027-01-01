import { readFileSync } from "node:fs";
import { isInteractive, suggestCommand, suggestEnumFlag } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { refuseWithoutPerson } from "@genesiscz/utils/cli/person";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { createBoxTable } from "@genesiscz/utils/table";
import { type Command, Option } from "commander";
import { CLIP_PLATFORMS, type ClipChannel, changeChannels, readChannels } from "../lib/channels";
import { checkMovie } from "../lib/check-clip";
import { listClips, readClip } from "../lib/clip";
import { movieOf } from "../lib/clip-context";
import { exportsOf } from "../lib/clip-exports";
import { EXPORT_LOUDNESS, type ExportLoudness } from "../lib/export-loudness";
import { addViews, listPublications, recordPublished } from "../lib/publishers/publications";
import { addChannel, editChannel, findChannel, parseAccount, readViews } from "../lib/publishing";
import type { Platform } from "../lib/rules-check";
import {
    cleanChat,
    exportLoudness,
    profilesDir,
    readsByItself,
    setCleanChat,
    setExportLoudness,
    setProfilesDir,
    setReadsByItself,
    setWholeStreamWords,
    WHOLE_STREAM,
    wholeStreamWords,
} from "../lib/settings";

const SCOPES = ["mixed", "streamer", "client"] as const;

interface AddFlags {
    name?: string;
    scope?: string | boolean;
    streamer?: string;
    client?: string;
    agreement?: string;
    account?: string[];
}

interface CheckFlags {
    channel?: string;
    platform?: string;
    caption?: string;
    captionFile?: string;
    streamer?: string;
    json?: boolean;
}

interface PublishFlags {
    channel?: string;
    platform?: string;
    url?: string;
    submitted?: boolean;
    json?: boolean;
}

interface ViewsFlags {
    refresh?: boolean;
    count?: string;
    platform?: string;
    json?: boolean;
}

const collect = (value: string, all: string[] = []) => [...all, value];

function quiet(flags: { json?: boolean }): boolean {
    return Boolean(flags.json) || isQuietOutput("text");
}

function isPlatform(value: string): value is Platform {
    return CLIP_PLATFORMS.some((platform) => platform === value);
}

function platformFlag(value: string | undefined): Platform | null {
    if (value === undefined) {
        return null;
    }

    if (!isPlatform(value)) {
        throw new Error(`--platform "${value}" is not one of ${CLIP_PLATFORMS.join(", ")}`);
    }

    return value;
}

/** A missing required value: asked in a terminal, else the command to run is printed. */
async function required(value: string | undefined, flag: string, question: string): Promise<string | null> {
    if (value) {
        return value;
    }

    if (isInteractive()) {
        return p.text({ message: question });
    }

    out.log.error(`${flag} is needed: ${suggestCommand("tools clips", { add: [flag, "<value>"] })}`);
    process.exitCode = 1;
    return null;
}

async function channelFlag(value: string | undefined): Promise<ClipChannel | null> {
    const file = readChannels();

    if (value) {
        return findChannel(file, value);
    }

    if (isInteractive() && file.channels.length > 0) {
        const id = await p.select({
            message: "Which channel?",
            options: file.channels.map((channel) => ({ value: channel.id, label: channel.name })),
        });
        return findChannel(file, id);
    }

    out.log.error(`--channel is needed: ${suggestCommand("tools clips", { add: ["--channel", "<id>"] })}`);
    process.exitCode = 1;
    return null;
}

function printChannels(channels: readonly ClipChannel[]): void {
    const table = createBoxTable(["CHANNEL", "NAME", "SCOPE", "ACCOUNTS"]);

    for (const channel of channels) {
        const scope = channel.scope.kind === "mixed" ? "mixed" : `${channel.scope.kind} ${channel.scope.slug}`;
        table.push([channel.id, channel.name, scope, channel.accounts.map((a) => `${a.platform} ${a.url}`).join("\n")]);
    }

    out.println(table.toString());
}

function registerChannels(program: Command): void {
    const channels = program
        .command("channels")
        .description("the channels that clips go to")
        .option("--json", "print as JSON")
        .action((flags: { json?: boolean }) => {
            const file = readChannels();

            if (quiet(flags)) {
                out.result(file.channels);
                return;
            }

            printChannels(file.channels);
        });

    channels
        .command("add <id>")
        .description("add a channel")
        .option("--name <name>", "the name a person reads")
        .option("--scope [scope]", "mixed, streamer (one streamer) or client")
        .option("--streamer <slug>", "the streamer of a streamer channel")
        .option("--client <slug>", "the client of a client channel")
        .option("--agreement <text>", "the agreement with the client")
        .option("--account <platform=url>", "an account of the channel (repeatable)", collect)
        .action(async (id: string, flags: AddFlags) => {
            const scope = typeof flags.scope === "string" ? flags.scope : undefined;

            if (!SCOPES.some((s) => s === scope)) {
                out.log.error(suggestEnumFlag("tools clips", "--scope", [...SCOPES]));
                process.exitCode = 1;
                return;
            }

            const name = await required(flags.name, "--name", "Name of the channel");

            if (!name) {
                return;
            }

            let value: ClipChannel["scope"];

            if (scope === "streamer") {
                const slug = await required(flags.streamer, "--streamer", "Which streamer (slug)?");

                if (!slug) {
                    return;
                }

                value = { kind: "streamer", slug };
            } else if (scope === "client") {
                const slug = await required(flags.client, "--client", "Which client (slug)?");
                const agreement = slug ? await required(flags.agreement, "--agreement", "What was agreed?") : null;

                if (!slug || !agreement) {
                    return;
                }

                value = { kind: "client", slug, agreement };
            } else {
                value = { kind: "mixed" };
            }

            const accounts = (flags.account ?? []).map((account) => parseAccount(account, CLIP_PLATFORMS));
            changeChannels((file) => addChannel(file, { id, name, scope: value, accounts }));
            out.println(`Added the channel ${id}`);
        });

    channels
        .command("edit <id>")
        .description("change a channel's name or accounts")
        .option("--name <name>", "a new name")
        .option("--account <platform=url>", "add or replace an account (repeatable)", collect)
        .option("--remove-account <platform>", "remove an account (repeatable)", collect)
        .action((id: string, flags: { name?: string; account?: string[]; removeAccount?: string[] }) => {
            changeChannels((file) =>
                editChannel(file, id, {
                    name: flags.name,
                    accounts: flags.account?.map((account) => parseAccount(account, CLIP_PLATFORMS)),
                    removeAccounts: flags.removeAccount,
                })
            );
            out.println(`Changed the channel ${id}`);
        });
}

function registerCheck(program: Command): void {
    program
        .command("check <clip>")
        .description("check a clip (its id) or an exported movie against the programme's rules before it goes out")
        .option("--channel <id>", "the channel it goes to")
        .option("--platform <platform>", "only this platform (default: the channel's accounts)")
        .option("--caption <text>", "the caption it is posted with")
        .option("--caption-file <path>", "the caption from a file")
        .option("--streamer <slug>", "the streamer (default: the clip's or the channel's)")
        .option("--json", "print the findings as JSON")
        .action(async (movieInput: string, flags: CheckFlags) => {
            // The programme sees the finished movie, so that one is read when the clip has it.
            const clip = listClips().find(({ id }) => id === movieInput);
            const movie = (clip && exportsOf(clip.id)[0]) ?? movieOf(movieInput);
            const channel = await channelFlag(flags.channel);

            if (!channel) {
                return;
            }

            const platform = platformFlag(flags.platform);
            const caption = flags.captionFile ? readFileSync(flags.captionFile, "utf8") : (flags.caption ?? "");
            const result = await withInterrupt(
                (signal) => checkMovie({ movie, channel, platform, caption, streamer: flags.streamer, signal }),
                { handleTermination: true }
            );

            if (result.verdict === "refused") {
                process.exitCode = 1;
            }

            if (quiet(flags)) {
                out.result(result);
                return;
            }

            for (const finding of result.findings) {
                out.println(`${finding.status.toUpperCase().padEnd(8)}${finding.message}`);
            }

            out.println(
                `\n${result.verdict.toUpperCase()}${result.suggestedCaption ? `. Caption to start from: ${result.suggestedCaption}` : ""}`
            );
        });
}

function registerPublish(program: Command): void {
    program
        .command("publish <clip>")
        .description("record by hand that a clip was published (nothing is posted)")
        .option("--channel <id>", "the channel it went to")
        .option("--platform <platform>", "tiktok, instagram, youtube, x or facebook")
        .option("--url <url>", "the public link")
        .option("--submitted", "the link was sent to the programme")
        .option("--json", "print the publication as JSON")
        .action(async (clipId: string, flags: PublishFlags) => {
            readClip(clipId);
            const channel = await channelFlag(flags.channel);
            const platform = platformFlag(flags.platform);

            if (!channel) {
                return;
            }

            if (!platform) {
                out.log.error(suggestEnumFlag("tools clips", "--platform", [...CLIP_PLATFORMS]));
                process.exitCode = 1;
                return;
            }

            if (flags.url && !URL.canParse(flags.url)) {
                throw new Error(`--url "${flags.url}" is not a link`);
            }

            const publication = recordPublished({
                clipId,
                channelId: channel.id,
                platform,
                url: flags.url ?? null,
                submitted: Boolean(flags.submitted),
                now: new Date().toISOString(),
            });

            if (quiet(flags)) {
                out.result(publication);
                return;
            }

            out.println(
                `Recorded ${clipId} on ${platform}${publication.url ? `: ${publication.url}` : " (no link yet)"}`
            );
        });
}

async function refreshViews(clipId: string | undefined): Promise<void> {
    const targets = listPublications().filter((p) => p.url && (!clipId || p.clipId === clipId));

    for (const target of targets) {
        const url = target.url;

        if (!url) {
            continue;
        }

        let count: number | null = null;

        try {
            count = await withInterrupt((signal) => readViews(url, signal), { handleTermination: true });
        } catch (error) {
            out.log.warn(`${url}: ${error instanceof Error ? error.message : String(error)}`);
        }

        if (count === null) {
            out.log.warn(
                `No view count for ${target.clipId} on ${target.platform}; type it: ${toolCommand("clips views")} ${target.clipId} --platform ${target.platform} --count <n>`
            );
            continue;
        }

        const views = count;
        addViews(target, views, new Date().toISOString());
    }
}

function registerViews(program: Command): void {
    program
        .command("views [clip]")
        .description("the views of published clips; --refresh reads them, --count records them by hand")
        .option("--refresh", "read the count of every public link again")
        .option("--count <n>", "record this count for one clip and platform")
        .option("--platform <platform>", "the platform of --count")
        .option("--json", "print as JSON")
        .action(async (clipId: string | undefined, flags: ViewsFlags) => {
            if (flags.count !== undefined) {
                const count = Number(flags.count);
                const platform = platformFlag(flags.platform);

                if (!clipId || !platform || !Number.isInteger(count) || count < 0) {
                    throw new Error(`Use: ${toolCommand("clips views")} <clip> --platform <platform> --count <n>`);
                }

                addViews({ clipId, platform }, count, new Date().toISOString());
            }

            if (flags.refresh) {
                await refreshViews(clipId);
            }

            const rows = listPublications().filter((entry) => !clipId || entry.clipId === clipId);

            if (quiet(flags)) {
                out.result(rows);
                return;
            }

            const table = createBoxTable(["CLIP", "CHANNEL", "PLATFORM", "VIEWS", "READ", "LINK"]);

            for (const row of rows) {
                const last = row.views.at(-1);
                table.push([
                    row.clipId,
                    row.channelId,
                    row.platform,
                    last?.count ?? "",
                    last?.at.slice(0, 10) ?? "",
                    row.url ?? "",
                ]);
            }

            out.println(table.toString());
        });
}

interface ConfigFlags {
    profilesDir?: string;
    cleanChat?: string;
    exportLoudness?: ExportLoudness;
    reader?: string;
    streamWords?: string | boolean;
    json?: boolean;
}

function registerConfig(program: Command): void {
    program
        .command("config")
        .description("the settings of clips")
        .option("--profiles-dir <folder>", "the folder of streamer profiles (<slug>.json) with programme rules")
        .option("--clean-chat <on|off>", "keep swearing out of chat on screen too (slurs never show)")
        .option(
            "--reader <on|off>",
            "let Claude read the words of each recording that clips are prepared from (your plan)"
        )
        .addOption(
            new Option(
                "--export-loudness <mode>",
                "apps: every export is as loud as the apps play a post (-14 LUFS); as-is: as it was rendered"
            ).choices(EXPORT_LOUDNESS)
        )
        .option(
            "--stream-words [mode]",
            `who writes down a whole stream that has no words (${WHOLE_STREAM.join(", ")}); only a person changes it`
        )
        .option("--json", "print as JSON")
        .action(async (flags: ConfigFlags) => {
            // Every value is checked before the first one is saved.
            if (flags.cleanChat !== undefined && flags.cleanChat !== "on" && flags.cleanChat !== "off") {
                throw new Error("--clean-chat takes on or off");
            }

            if (flags.reader !== undefined && flags.reader !== "on" && flags.reader !== "off") {
                throw new Error("--reader takes on or off");
            }

            let streamWords: (typeof WHOLE_STREAM)[number] | undefined;

            if (flags.streamWords !== undefined) {
                const what = "Who writes down a whole stream";

                // The flag without a value asks, and an agent is refused before it sees the question.
                if (flags.streamWords === true && isInteractive() && refuseWithoutPerson(what)) {
                    return;
                }

                const picked = await pickEnumFlag({
                    tool: "tools clips",
                    flag: "--stream-words",
                    given: flags.streamWords,
                    values: WHOLE_STREAM,
                    subcommand: ["config"],
                });

                if (!picked || (flags.streamWords !== true && refuseWithoutPerson(what))) {
                    return;
                }

                streamWords = picked;
            }

            if (flags.profilesDir) {
                await setProfilesDir(flags.profilesDir);
            }

            if (flags.cleanChat !== undefined) {
                await setCleanChat(flags.cleanChat === "on");
            }

            if (flags.exportLoudness) {
                await setExportLoudness(flags.exportLoudness);
            }

            if (streamWords) {
                await setWholeStreamWords(streamWords);
            }

            if (flags.reader !== undefined) {
                await setReadsByItself(flags.reader === "on");
            }

            const settings = {
                profilesDir: await profilesDir(),
                cleanChat: await cleanChat(),
                exportLoudness: await exportLoudness(),
                reader: await readsByItself(),
                streamWords: await wholeStreamWords(),
            };

            if (quiet(flags)) {
                out.result(settings);
                return;
            }

            out.println(`profilesDir: ${settings.profilesDir ?? "not set (no programme rules are known)"}`);
            out.println(
                `reader: ${settings.reader ? "on (Claude reads the words of each recording that clips are prepared from)" : `off (${toolCommand("clips read")} <recording> starts it)`}`
            );
            out.println(
                `streamWords: ${settings.streamWords === "by-itself" ? "by-itself (the app writes down a stream that has no words)" : "button (a press on the page of the recording starts it)"}`
            );
            out.println(`cleanChat: ${settings.cleanChat ? "on (no swearing from chat on screen)" : "off"}`);
            out.println(
                `exportLoudness: ${settings.exportLoudness}${settings.exportLoudness === "apps" ? " (every export at -14 LUFS)" : " (as it was rendered)"}`
            );
        });
}

export function registerPublishingCommands(program: Command): void {
    registerChannels(program);
    registerCheck(program);
    registerPublish(program);
    registerViews(program);
    registerConfig(program);
}
