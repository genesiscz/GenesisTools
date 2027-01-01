import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { formatRelativeTime } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import { createBoxTable, truncateDisplay } from "@genesiscz/utils/table";
import type { Command } from "commander";
import type { ChannelProfile } from "./types";

function renderProfile(profile: ChannelProfile): void {
    const facts: Array<[string, string | number | null]> = [
        ["Name", profile.displayName],
        ["Page", profile.url],
        ["Followers", profile.followers?.toLocaleString("en-US") ?? null],
        ["Verified", profile.verified === null ? null : profile.verified ? "yes" : "no"],
        ["Created", profile.createdAt?.slice(0, 10) ?? null],
        [
            profile.live ? "Live since" : "Last stream",
            profile.lastStreamAt ? formatRelativeTime(new Date(profile.lastStreamAt)) : null,
        ],
        ["Title", profile.lastTitle],
        ["Viewers, 30 days", profile.avgViewers30d],
        ["Hours, 30 days", profile.hoursStreamed30d],
        ["Panels", profile.panels.length || null],
        ["Chat commands", profile.commands.length || null],
        ["Chat rules", profile.chatRules],
        ["Profile text", profile.description],
    ];
    const table = createBoxTable(["", profile.channel]);

    for (const [name, value] of facts) {
        if (value !== null) {
            table.push([name, truncateDisplay(escapeTerminalControls(String(value)).replace(/\s+/g, " "), 90)]);
        }
    }

    out.println(table.toString());

    if (profile.links.length > 0) {
        const links = createBoxTable(["LINK", "URL"]);

        for (const link of profile.links) {
            links.push([
                truncateDisplay(escapeTerminalControls(link.label), 30),
                truncateDisplay(escapeTerminalControls(link.url), 90),
            ]);
        }

        out.println(links.toString());
    }

    for (const { source, error } of profile.failed) {
        out.log.warn(escapeTerminalControls(`${source} could not be read: ${error}`));
    }
}

/** `tools video <site> channel <name>`, the same for every site. */
export function registerChannelCommand({
    root,
    label,
    read,
}: {
    root: Command;
    label: string;
    read: (input: string, signal: AbortSignal) => Promise<ChannelProfile>;
}): void {
    root.command("channel <channel>")
        .description(
            `Show what a ${label} channel says about itself: profile text, followers, last stream, links, panels, chat rules and the public commands of its chat bots`
        )
        .option("--json", "Print the profile as JSON, with the full texts and commands")
        .action(async (input: string, flags: { json?: boolean }) => {
            const profile = await withInterrupt((signal) => read(input, signal), { handleTermination: true });

            if (flags.json) {
                out.result(profile);
                return;
            }

            renderProfile(profile);
        });
}
