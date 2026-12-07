import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { availableTransparentWriter, type TransparentWriter } from "@genesiscz/utils/compress/transparent";
import type { TransparentAlgorithm } from "@genesiscz/utils/compress/transparent-native";
import { formatBytes } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { type TransparentOptions as Options, runTransparentPaths } from "../lib/transparent";

const ALGORITHMS = ["zlib", "lzvn", "lzfse"] as const;
const PRESETS = ["agents"] as const;
async function writerFor(value: string | boolean | undefined, mode: string): Promise<TransparentWriter | null> {
    if (value === undefined) {
        return availableTransparentWriter();
    }

    const selected = await pickEnumFlag({
        tool: toolCommand("compress", "transparent", mode),
        subcommand: ["transparent", mode],
        flag: "--algorithm",
        given: value,
        values: ALGORITHMS,
        fallback: availableTransparentWriter().algorithm,
        accepts: (input: string): input is TransparentAlgorithm => ALGORITHMS.includes(input as TransparentAlgorithm),
    });
    return selected === null ? null : availableTransparentWriter(selected);
}

export function registerTransparentCommands(program: Command): void {
    const transparent = program
        .command("transparent")
        .description("APFS compression at the same path; plan is read-only, apply preserves and verifies every file");
    const modes = [
        ["plan", transparent.command("plan")],
        ["apply", transparent.command("apply")],
    ] as const;
    for (const [mode, command] of modes) {
        command
            .argument("[paths...]", "folders to scan or single files; default agent preset")
            .option(
                "--root <dir>",
                "additional root (repeatable)",
                (value: string, previous: string[]) => [...previous, value],
                []
            )
            .option(
                "--mirror <from=to>",
                "explicit clone partner hint (repeatable)",
                (value: string, previous: string[]) => [...previous, value],
                []
            )
            .option("--preset [name]", "agents: configured harness roots")
            .option("--older <duration>", "minimum file age, defaults to configured 3d")
            .option("--min-kb <n>", "minimum logical size, defaults to configured 64 KiB")
            .option("--ext <list>", "comma-separated text extensions")
            .option(
                "--algorithm [algorithm]",
                "zlib, lzvn, lzfse; default LZFSE with afsctool, actual ditto codec otherwise"
            )
            .option("--on-battery", "explicitly permit apply on battery")
            .option("--json", "machine-readable result")
            .action(async (paths: string[], options: Options) => {
                const preset = await pickEnumFlag({
                    tool: toolCommand("compress", "transparent", mode),
                    subcommand: ["transparent", mode],
                    flag: "--preset",
                    given: options.preset,
                    values: PRESETS,
                });
                if (preset === null) {
                    return;
                }

                const writer = await writerFor(options.algorithm, mode);
                if (!writer) {
                    return;
                }

                const result = await runTransparentPaths({
                    paths,
                    options: { ...options, preset },
                    apply: mode === "apply",
                    writer,
                });
                if (options.json) {
                    out.result(result);
                } else {
                    out.println(
                        `${mode === "plan" ? "Dry run" : "Apply"}: ${result.files} files, ${formatBytes(result.inputBytes)} allocated, ${result.writer}/${result.algorithm}`
                    );
                    out.println(
                        `Left out: ${result.discoveryFiltered} at discovery (small or another type), ${Object.entries(
                            result.skips
                        )
                            .map(([reason, count]) => `${count} ${reason}`)
                            .join(", ")}`
                    );
                    if (result.skips["too-big"] > 0) {
                        out.println(`${formatBytes(result.tooBigBytes)} too big: ${result.tooBigReason}`);
                    }

                    if (result.budget.skippedLoad) {
                        out.println(
                            `Load average ${result.budget.load?.toFixed(2)} is above --max-load ${result.budget.maxLoad}: nothing was walked or changed.`
                        );
                    }

                    if ("deferred" in result && result.deferred.files > 0) {
                        out.println(
                            `Stopped at --max-gb: ${result.deferred.files} files (${formatBytes(result.deferred.bytes)} allocated) wait for the next run.`
                        );
                    }

                    if (mode === "plan") {
                        const table = createBoxTable(["FILE", "ALLOCATED", "CLONE PARTNERS"]);
                        for (const candidate of result.candidates.slice(0, 100)) {
                            table.push([
                                candidate.path,
                                formatBytes(candidate.alloc),
                                candidate.partners?.join("\n") || "none known",
                            ]);
                        }

                        out.println(table.toString());
                        if (result.candidates.length > 100) {
                            out.println(`Showing 100 of ${result.candidates.length}; --json includes every candidate.`);
                        }
                    } else if ("savedBytes" in result) {
                        out.println(
                            `${formatBytes(result.savedBytes)} conservative saving; ${formatBytes(result.outputBytes)} allocated after.`
                        );
                        if (result.skippedBattery) {
                            out.println("Battery power: apply skipped. --on-battery explicitly overrides.");
                        }

                        for (const outcome of result.outcomes.filter((item) => item.status !== "compressed")) {
                            out.println(`${outcome.status}: ${outcome.path}${outcome.note ? `: ${outcome.note}` : ""}`);
                        }
                    }
                }
                if (result.failed) {
                    process.exitCode = 1;
                }
            });
        if (mode === "apply") {
            command
                .option("--max-load <n>", "do nothing while the 1-minute load average is above n")
                .option(
                    "--max-gb <n>",
                    "stop after n GiB of allocated input in this run; the rest waits for the next run"
                );
        }
    }
}
