import { resolve } from "node:path";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { WATCH_DRIVER_IDS, WATCH_DRIVERS } from "@genesiscz/utils/fs/watch-driver/registry";
import { DEFAULT_RELEASE_IDLE_MS } from "@genesiscz/utils/genesis-tools/worktree/service";
import { callWorktreeSnapshot, requestServiceStart } from "@genesiscz/utils/genesis-tools/worktree/thin-client";
import { out } from "@genesiscz/utils/logger";
import { formatTable } from "@genesiscz/utils/table";
import type { Command } from "commander";

const DEADLINE_MS = 3_000;

export function registerWorktreeCommand(program: Command): void {
    const worktree = program
        .command("worktree")
        .description("The Git status of worktrees that the GenesisTools service keeps current with a file watcher");

    worktree
        .command("snapshot <root>")
        .description("Ask the service for the Git status of one worktree (the first call opens the watch: opening)")
        .option("--driver [id]", `the watch driver: ${WATCH_DRIVER_IDS.join(", ")}`, "watchman")
        .option("--since <mark>", "the mark of an earlier answer, to get the paths that changed since")
        .option("--json", "print the answer as JSON")
        .action(async (root: string, options: { driver: string | boolean; since?: string; json?: boolean }) => {
            const driver = await pickEnumFlag({
                tool: toolCommand("genesis-tools", "worktree", "snapshot"),
                subcommand: ["worktree", "snapshot"],
                flag: "--driver",
                given: options.driver,
                values: WATCH_DRIVER_IDS,
                fallback: "watchman",
            });
            if (!driver) {
                return;
            }

            const call = await callWorktreeSnapshot(
                { root: resolve(root), driver, ...(options.since ? { since: options.since } : {}) },
                { deadlineMs: DEADLINE_MS }
            );

            if (!call.ok && call.reason === "no-service") {
                requestServiceStart({ cooldownMs: 0 });
            }

            if (options.json) {
                out.result(call.ok ? call.result : { state: "unavailable", reason: call.reason });
                return;
            }

            if (!call.ok) {
                out.println(
                    `no answer: ${call.reason}${call.reason === "no-service" ? " (a start was requested)" : ""}`
                );
                return;
            }

            const result = call.result;

            if (result.state !== "ok") {
                out.println(`unavailable: ${result.reason}`);
                return;
            }

            out.println(`${result.source}, ${result.entries.length} entries, head ${result.head ?? "none"}`);
            out.println(
                formatTable(
                    result.entries.map((entry) => [`${entry.index}${entry.worktree}`, entry.path]),
                    ["status", "path"]
                )
            );
            if (options.since) {
                out.println(
                    result.changed === null
                        ? "Changed paths unavailable for this mark."
                        : formatTable(
                              result.changed.map((change) => [change.exists ? "present" : "removed", change.path]),
                              ["change", "path"]
                          )
                );
            }
            out.println(`mark: ${result.mark}`);
        });

    worktree
        .command("release")
        .description(
            "End the file watches GenesisTools added that no process used for a while, or whose folder is gone; a watch another program added or subscribes to stays"
        )
        .option(
            "--idle-minutes <n>",
            "how long a watch must have been unused",
            String(DEFAULT_RELEASE_IDLE_MS / 60_000)
        )
        .option("--dry-run", "list what would end, and end nothing")
        .option("--json", "print the outcome per driver as JSON")
        .action(async (options: { idleMinutes: string; dryRun?: boolean; json?: boolean }) => {
            const minutes = Number(options.idleMinutes);

            if (!Number.isInteger(minutes) || minutes < 0) {
                process.exitCode = 1;
                out.println(`--idle-minutes takes a whole number of minutes, 0 or more, not ${options.idleMinutes}`);
                return;
            }

            const outcomes = [];

            for (const id of WATCH_DRIVER_IDS) {
                const driver = await WATCH_DRIVERS[id].load();

                try {
                    outcomes.push({
                        driver: id,
                        ...(await driver.release({ idleMs: minutes * 60_000, dryRun: options.dryRun ?? false })),
                    });
                } finally {
                    await driver.dispose();
                }
            }

            if (outcomes.some((outcome) => !outcome.ok)) {
                process.exitCode = 1;
            }

            if (options.json) {
                out.result(outcomes);
                return;
            }

            const rows = outcomes.flatMap((outcome) => {
                if (!outcome.ok) {
                    return [[outcome.driver, "failed", outcome.detail]];
                }

                return [
                    ...outcome.released.map((item) => [
                        outcome.driver,
                        options.dryRun ? `would end (${item.reason})` : `ended (${item.reason})`,
                        item.root,
                    ]),
                    ...outcome.kept.map((item) => [outcome.driver, `kept (${item.reason})`, item.root]),
                    ...outcome.forgotten.map((root) => [outcome.driver, "no longer watched", root]),
                ];
            });
            out.println(
                rows.length === 0
                    ? "GenesisTools holds no watch of its own."
                    : formatTable(rows, ["driver", "outcome", "root"])
            );
        });

    worktree
        .command("watchers")
        .description("List the worktrees the running service watches; opens no root")
        .option("--json", "print the list as JSON")
        .action(async (options: { json?: boolean }) => {
            const { callRunningService } = await import("@genesiscz/utils/genesis-tools/service/clients");
            const call = await callRunningService("worktree.watchers", {}, DEADLINE_MS);

            if (!call.called) {
                // A failure in both forms: a --json caller gets a parseable answer, and the exit status says it failed.
                process.exitCode = 1;

                if (options.json) {
                    out.result({ running: false, error: "no service is running" });
                    return;
                }

                out.println("no service is running");
                return;
            }

            if (options.json) {
                out.result(call.value);
                return;
            }

            const rows = Array.isArray(call.value)
                ? call.value.map((row: unknown) => {
                      const fields = typeof row === "object" && row !== null ? row : {};
                      const text = (key: string) => {
                          const value = Object.entries(fields).find(([name]) => name === key)?.[1];
                          return typeof value === "string" ? value : "";
                      };
                      return [text("driver"), text("root"), text("lastAnswerAt") || "never"];
                  })
                : [];
            out.println(formatTable(rows, ["driver", "root", "last answer"]));
        });
}
