import { TaskSessionStore } from "@app/task/lib/session-store";
import { isInteractive, suggestCommand } from "@genesiscz/utils/cli/executor";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import type { Command } from "commander";

export function registerCleanCommand(program: Command): void {
    program
        .command("clean")
        .description("Remove session log files (--session <name> for one, --all for all)")
        .option("--session <name>", "Remove a single session by its exact name")
        .option("--all", "Remove all sessions")
        .action(async (opts: { all?: boolean; session?: string }) => {
            const globalOpts = program.opts<{ session?: string }>();
            const store = new TaskSessionStore();

            if (opts.all) {
                const names = await store.listSessionNames();

                if (names.length === 0) {
                    out.printlnErr("No sessions to clean.");
                    return;
                }

                if (isInteractive()) {
                    const confirmed = await p.confirm({
                        message: `Delete all ${names.length} task sessions?`,
                        cancel: "back",
                    });

                    if (p.isCancel(confirmed) || !confirmed) {
                        out.printlnErr("Cancelled.");
                        return;
                    }
                }

                for (const name of names) {
                    await store.deleteSession(name);
                }

                out.printlnErr(`Removed ${names.length} session(s).`);
                return;
            }

            let session = opts.session ?? globalOpts.session;
            if (!session) {
                if (!isInteractive()) {
                    out.printlnErr("error: --session or --all required in non-interactive mode.");
                    out.printlnErr(suggestCommand("tools task", { add: ["clean", "--session", "my-session"] }));
                    process.exit(1);
                }

                const names = await store.listSessionNames();
                if (names.length === 0) {
                    out.printlnErr("No sessions to clean.");
                    return;
                }

                const picked = await p.select({
                    message: "Select session to clean",
                    options: names.map((n) => ({ value: n, label: n })),
                    cancel: "back",
                });

                if (p.isCancel(picked)) {
                    out.printlnErr("Cancelled.");
                    return;
                }

                session = picked;
            } else {
                try {
                    session = (await store.resolveNamedSession(session, { exactOnly: true })).session;
                } catch (err) {
                    out.printlnErr(`error: ${err instanceof Error ? err.message : String(err)}`);
                    await out.flush();
                    process.exit(1);
                }
            }

            await store.deleteSession(session);
            out.printlnErr(`Removed session: ${session}`);
        });
}
