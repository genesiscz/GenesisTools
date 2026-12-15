import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { copyRichToClipboard, readClipboardTypes } from "@genesiscz/utils/clipboard";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import pc from "picocolors";
import {
    buildRichCopy,
    RICH_PROFILE_NAMES,
    type RichCopy,
    type RichProfileName,
    richProfile,
    SectionNotFoundError,
} from "./index";

interface CopyFlags {
    for?: string | boolean;
    section?: string;
    excludeSection: string[];
    out?: string;
    json?: boolean;
}

interface RichCopyCommandOptions {
    /** The command line of the tool the command hangs under (`toolCommand("markdown")`), for its suggestions. */
    tool: string;
    /** A fixed target, for a tool about one app; without it the command takes `--for`. */
    profile?: RichProfileName;
}

function collect(value: string, previous: string[]): string[] {
    return [...previous, value];
}

/** The `copy` command: markdown to the clipboard as rich text that survives a paste into one app. */
export function registerRichCopyCommand(program: Command, options: RichCopyCommandOptions): void {
    const command = program
        .command("copy")
        .description(
            options.profile
                ? `Copy markdown to the clipboard as rich text for ${options.profile}`
                : "Copy markdown to the clipboard as rich text for an app (Teams, mail, any HTML editor)"
        )
        .argument("[file]", "the markdown file; - or none reads stdin")
        .option(
            "--section <heading>",
            "keep only the body under this heading, up to the next heading of the same or a higher level"
        )
        .option("--exclude-section <heading>", "drop this heading and its body; repeatable", collect, [])
        .option("--out <file>", "write the HTML to this file instead of the clipboard")
        .option("--json", "print what was copied as JSON");

    if (!options.profile) {
        command.option("--for [app]", `the app you paste into: ${RICH_PROFILE_NAMES.join(", ")} (default html)`);
    }

    command.action(async (file: string | undefined, flags: CopyFlags) => {
        const name =
            options.profile ??
            (await pickEnumFlag<RichProfileName>({
                tool: options.tool,
                subcommand: ["copy"],
                flag: "--for",
                given: flags.for,
                values: RICH_PROFILE_NAMES,
                fallback: "html",
            }));

        if (!name) {
            return;
        }

        const markdown = await readMarkdown(file);

        if (markdown === null) {
            out.printlnErr(`Give a markdown file, or pipe markdown in: ${options.tool} copy Note.md`);
            process.exitCode = 1;
            return;
        }

        const profile = richProfile(name);
        let copy: RichCopy;

        try {
            copy = buildRichCopy({
                markdown,
                profile,
                section: flags.section,
                excludeSections: flags.excludeSection,
            });
        } catch (error) {
            if (error instanceof SectionNotFoundError) {
                const headings = error.available.map((heading) => `  ${"#".repeat(heading.depth)} ${heading.text}`);
                out.printlnErr([`No heading "${error.heading}". The headings are:`, ...headings].join("\n"));
                process.exitCode = 1;
                return;
            }

            throw error;
        }

        const htmlBytes = Buffer.byteLength(copy.html);
        let clipboardTypes: string[] | undefined;

        if (flags.out) {
            await Bun.write(flags.out, copy.html);
        } else {
            await copyRichToClipboard(copy, {
                silent: flags.json,
                label: `${profile.name}, ${htmlBytes} bytes of HTML`,
            });
            clipboardTypes = await readClipboardTypes();
        }

        if (flags.json) {
            out.result({
                profile: profile.name,
                confirmedBy: profile.confirmedBy ?? null,
                section: flags.section ?? null,
                excludedSections: flags.excludeSection,
                htmlBytes,
                textBytes: Buffer.byteLength(copy.text),
                out: flags.out ?? null,
                clipboardTypes: clipboardTypes ?? null,
            });
            return;
        }

        if (flags.out) {
            out.printlnErr(pc.green(`✓ Wrote ${flags.out} (${profile.name}, ${htmlBytes} bytes of HTML)`));
        }

        if (!profile.confirmedBy) {
            out.printlnErr(
                pc.yellow(
                    `No real paste confirmed the ${profile.name} profile yet. Check the result before you send it.`
                )
            );
        }
    });
}

async function readMarkdown(file: string | undefined): Promise<string | null> {
    if (file && file !== "-") {
        return Bun.file(file).text();
    }

    if (process.stdin.isTTY) {
        return null;
    }

    return Bun.stdin.text();
}
