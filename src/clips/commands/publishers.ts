import { suggestEnumFlag } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import type { Command } from "commander";
import { CLIP_PLATFORMS } from "../lib/channels";
import { connectAccount, disconnectAccount, listPublishers, type PublisherRow } from "../lib/publishers/accounts";
import { LIVE_POSTING } from "../lib/publishers/deps";
import { PUBLISHERS } from "../lib/publishers/registry";
import type { ConnectMethod, Platform } from "../lib/publishers/types";
import { refuseWithoutPerson } from "./post";

const quiet = (flags: { json?: boolean }) => Boolean(flags.json) || isQuietOutput("text");

function rowLines(row: PublisherRow): string[] {
    const { capabilities: can, connections } = row;
    const accounts = connections.map(
        ({ channelId, handle, name, platform, connectedAt }) =>
            `  ${channelId}: ${handle ? `@${handle}` : name} on ${platform}, since ${connectedAt.slice(0, 10)}`
    );
    const none = row.connectMethods.length > 0 ? ["  no account is connected"] : [];
    return [
        `${row.id}  ${row.title} (${row.platforms.join(", ")})`,
        `  ${can.posts ? "uploads the file itself" : "prepares everything, and you post it on the site"}`,
        ...(can.review ? [`  ${can.review}`] : []),
        ...(accounts.length > 0 ? accounts : none),
    ];
}

export async function pickMethod(
    methods: readonly ConnectMethod[],
    wanted: string | undefined
): Promise<ConnectMethod> {
    // A name that no method has never picks another one, also when there is only one.
    if (wanted !== undefined && !methods.some((method) => method.id === wanted)) {
        throw new Error(`No login method "${wanted}". Use one of: ${methods.map((method) => method.id).join(", ")}`);
    }

    const named = methods.find((method) => method.id === wanted) ?? (methods.length === 1 ? methods[0] : undefined);

    if (named) {
        return named;
    }

    const id = await p.select({
        message: "How do you sign in?",
        options: methods.map((method) => ({ value: method.id, label: method.title, hint: method.about })),
    });
    return methods.find((method) => method.id === id) ?? methods[0];
}

/** Secrets are typed here and never given as a flag: a flag stays in the shell history and in the process list. */
async function askValues(method: ConnectMethod, saved: readonly string[]): Promise<Record<string, string>> {
    const values: Record<string, string> = {};

    for (const field of method.fields) {
        if (field.ofApp && saved.includes(field.id)) {
            continue;
        }

        const message = field.help ? `${field.label} (${field.help})` : field.label;
        const validate = (value: string | undefined) =>
            value?.trim() || field.optional ? undefined : "This is needed";
        values[field.id] = field.secret ? await p.password({ message, validate }) : await p.text({ message, validate });
    }

    return values;
}

interface ConnectFlags {
    channel: string;
    platform?: string;
    method?: string;
    newApp?: boolean;
}

async function connect(id: string | undefined, flags: ConnectFlags): Promise<void> {
    const withLogin = PUBLISHERS.filter((item) => item.connectMethods.length > 0);
    const publisher = withLogin.find((item) => item.id === id);

    if (!publisher) {
        out.log.error(`Name one of: ${withLogin.map((item) => item.id).join(", ")}`);
        process.exitCode = 1;
        return;
    }

    const platform: Platform | undefined = flags.platform
        ? publisher.platforms.find((item) => item === flags.platform)
        : publisher.platforms[0];

    if (!platform) {
        out.log.error(suggestEnumFlag("tools clips", "--platform", [...publisher.platforms]));
        process.exitCode = 1;
        return;
    }

    if (refuseWithoutPerson("Connecting an account")) {
        return;
    }

    const row = (await listPublishers(LIVE_POSTING)).find((item) => item.id === publisher.id);
    const saved = flags.newApp ? [] : (row?.savedAppFields ?? []);

    if (saved.length === 0) {
        p.note(publisher.setup.map((step, index) => `${index + 1}. ${step}`).join("\n"), "Once, at the site");
    }

    const method = await pickMethod(publisher.connectMethods, flags.method);
    const values = await askValues(method, saved);
    const account = await withInterrupt(
        (signal) =>
            connectAccount(
                LIVE_POSTING,
                { publisher: publisher.id, channelId: flags.channel, platform, method: method.id, values },
                { signal, say: (message) => p.log.info(message) }
            ),
        { handleTermination: true }
    );
    out.println(
        `Connected ${account.connection?.name ?? account.url} (${account.url}) to the channel ${flags.channel}`
    );
}

export function registerPublisherCommands(program: Command): void {
    const publishers = program
        .command("publishers")
        .description("the ways to post, and which accounts are connected (reads saved data only)")
        .option("--json", "print as JSON")
        .action(async (flags: { json?: boolean }) => {
            const rows = await listPublishers(LIVE_POSTING);

            if (quiet(flags)) {
                out.result(rows);
                return;
            }

            out.println(rows.map((row) => rowLines(row).join("\n")).join("\n\n"));
        });

    publishers
        .command("setup <publisher>")
        .description("what you do once at the site before an account can be connected")
        .action((id: string) => {
            const publisher = PUBLISHERS.find((item) => item.id === id);

            if (!publisher) {
                throw new Error(`No publisher ${id}. Publishers: ${PUBLISHERS.map((item) => item.id).join(", ")}`);
            }

            const steps = publisher.setup.map((step, index) => `${index + 1}. ${step}`);
            out.println(steps.length > 0 ? steps.join("\n") : `${publisher.title} needs nothing`);
        });

    publishers
        .command("connect [publisher]")
        .description("sign a channel's account in; the login goes into the vault")
        .requiredOption("--channel <id>", "the channel that owns the account")
        .option("--platform <platform>", "when the publisher serves several sites")
        .option("--method <method>", "the way to sign in (default: asked)")
        .option("--new-app", "type the app's key and secret again")
        .action(connect);

    publishers
        .command("disconnect <platform>")
        .description("forget the login of a channel's account")
        .requiredOption("--channel <id>", "the channel that owns the account")
        .action(async (value: string, flags: { channel: string }) => {
            const platform = CLIP_PLATFORMS.find((item) => item === value);

            if (!platform) {
                throw new Error(`"${value}" is not one of ${CLIP_PLATFORMS.join(", ")}`);
            }

            if (refuseWithoutPerson("Disconnecting an account")) {
                return;
            }

            const done = await disconnectAccount(LIVE_POSTING, { channelId: flags.channel, platform });
            out.println(done ? `Forgot the ${platform} login of ${flags.channel}` : "No login was saved");
        });
}
