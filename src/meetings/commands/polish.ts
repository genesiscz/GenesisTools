import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { plainIssues } from "@genesiscz/utils/cli/flag-issues";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { ui } from "@genesiscz/utils/cli/ui";
import { colorizeUnifiedDiff } from "@genesiscz/utils/diff";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import type { Command } from "commander";
import { callerActor } from "../lib/decision-journal";
import { describeMode } from "../lib/engine/modes/resolve";
import { withJob } from "../lib/engine-jobs/gate";
import { FINISH_MODES, type FinishParams, type FinishResult, finishMode, finishParamsSchema } from "../lib/finish";
import { initPolished } from "../lib/polish/adopt";
import { buildPolished, type PolishBuildResult, PolishedModuleUnlinkedError } from "../lib/polish/build";
import { MEETINGS_FINISH_TIMEOUT_MS } from "../lib/service/api";
import { withMeetingsClient } from "../lib/service/client";
import { fail, TOOL, warnOriginal } from "../lib/shared";

const { log } = logger.scoped("meetings-polish");

/** The record `finish` writes to, for `last`, a prefix and a source ref too. */
function finishTarget(ref: string) {
    try {
        return new MeetingStore().resolve(ref);
    } catch (error) {
        log.debug({ error, ref }, "no single meeting for the original-meeting warning");
        return undefined;
    }
}

/** The diff lines `--check` prints; a first build over a hand-written file differs on thousands of lines. */
const DIFF_LINES_SHOWN = 80;

/** The same words `meetings suggest` prints for its mode; the receipt's mode alone when the meeting changed since. */
async function finishModeText(params: FinishParams, result: FinishResult): Promise<string> {
    const resolved = await finishMode(params, { store: new MeetingStore() });
    return resolved.mode === result.mode ? describeMode(resolved) : result.mode;
}

/** A verdict that fails `--check`: the file is behind its sources, edited by hand, missing or from a newer build. */
function checkFails(result: PolishBuildResult): boolean {
    const verdict = result.check?.verdict;
    return (
        result.check?.exists === false || verdict === "stale" || verdict === "hand-edited" || verdict === "unsupported"
    );
}

/** Why the module's `@genesiscz/utils` import does not resolve, and the command that names the fix for that folder. */
function reportUnlinked(dir: string, severity: "warn" | "error"): void {
    out.log[severity](`@genesiscz/utils does not resolve from ${dir} yet, so the .polished.ts cannot load.`);
    out.log.info(
        `${toolCommand("link", "status", "--root", dir)} names the cause and the one install command that fixes it.`
    );
}

function report(result: PolishBuildResult): void {
    for (const warning of result.warnings) {
        out.log.warn(warning);
    }

    const parts = result.parts
        .map((part) => `${part.record}: ${part.lines} lines, ${part.terms} terms, ${part.questions} open questions`)
        .join("; ");

    if (result.mode === "check") {
        const verdict = result.check?.exists === false ? "missing" : (result.check?.verdict ?? "missing");
        const line = `${result.outPath}: ${verdict}. ${result.check?.message ?? ""}`;

        if (checkFails(result)) {
            out.log.error(line);
        } else {
            out.log.success(line);
        }

        if (result.check?.diff) {
            const lines = result.check.diff.split("\n");
            out.println(colorizeUnifiedDiff(lines.slice(0, DIFF_LINES_SHOWN).join("\n")));

            if (lines.length > DIFF_LINES_SHOWN) {
                out.log.info(`… ${lines.length - DIFF_LINES_SHOWN} more diff lines; --json carries the whole diff.`);
            }
        }

        return;
    }

    if (result.outcome === "refused") {
        out.log.error(`${result.outPath}: ${result.check?.message ?? "refused"} Refusing to overwrite it.`);
        out.log.info(
            "Move the hand edit into the .polished.ts (a section's md, an override, a phrase), then build again."
        );
        out.log.info(`It was a mistake: ${toolCommand("meetings polish build", result.file, "--force")}`);
        return;
    }

    const did = {
        written: "written",
        "would-write": "would be written (dry run)",
        unchanged: "is already up to date",
        refused: "refused",
    }[result.outcome ?? "unchanged"];
    out.log.success(`${result.outPath} ${did}. ${parts}`);

    if (result.carried.length > 0) {
        out.log.info(`Kept front matter the build does not write: ${result.carried.join(", ")}.`);
    }
}

export function registerPolishCommands(program: Command): void {
    program
        .command("finish <meeting>")
        .description("Finish a meeting from local evidence and return a recoverable receipt")
        .option(
            "--intent <id>",
            "the ID of an earlier attempt, to repeat it after an interruption; a new one is made without it"
        )
        .option(
            "--mode [mode]",
            "automatic or three-pass for this call; without it the meeting's saved mode, its project's, then automatic"
        )
        .option("--review <file>", "blind observations as JSON, for three-pass mode")
        .option("--json", "print the full receipt, including any review packet")
        .action(
            async (ref: string, opts: { intent?: string; mode?: string | true; review?: string; json?: boolean }) => {
                const intent = opts.intent ?? crypto.randomUUID();
                const mode = await pickEnumFlag({
                    tool: TOOL,
                    subcommand: ["finish", ref, "--intent", intent],
                    flag: "--mode",
                    given: opts.mode,
                    values: FINISH_MODES,
                });
                if (mode === null) {
                    return;
                }

                const review = opts.review
                    ? SafeJSON.parse(await Bun.file(opts.review).text(), { strict: true })
                    : undefined;
                const input = { ref, intent, mode, review };
                const parsed = finishParamsSchema.safeParse(input);

                if (!parsed.success) {
                    const flags = { intent: "--intent", mode: "--mode" };
                    fail(plainIssues({ error: parsed.error, input, flags }));
                    return;
                }

                const params = parsed.data;
                const actor = callerActor();
                if (actor.kind === "agent") {
                    warnOriginal(finishTarget(ref), actor);
                }
                if (!opts.intent) {
                    // Before the call: an interrupted run has no receipt, and the same attempt needs this ID.
                    ui.dim(`If this is interrupted, run it again with --intent ${params.intent}`);
                }

                await withInterrupt(async (signal) => {
                    const result = await withMeetingsClient((client) =>
                        client.call("meeting.finish", params, { signal, timeoutMs: MEETINGS_FINISH_TIMEOUT_MS })
                    );
                    if (opts.json) {
                        out.result(SafeJSON.stringify(withJob(result), { strict: true }, 2));
                        return;
                    }

                    out.result(
                        [
                            `${result.ref} — ${result.status}`,
                            `Mode: ${await finishModeText(params, result)}.`,
                            ...(result.document ? [result.document.path] : []),
                            ...result.reasons,
                            ...(result.summary ? [result.summary.text] : []),
                            ...(result.packet ? ["Rerun with --json to read the blind review packet."] : []),
                        ].join("\n")
                    );
                });
            }
        );

    const polish = program
        .command("polish")
        .description("The polished meeting file: build it from its .polished.ts and the live records");

    polish
        .command("build")
        .argument("<file>", "the meeting's .polished.ts (export default defineMeetingsPolished({ … }))")
        .description(
            "Write the polished markdown from the .polished.ts and the records: transcripts with suggestions applied, speaker and term diffs, lines per person, open questions"
        )
        .option(
            "--check",
            "write nothing; report clean, stale, hand-edited or missing, with the diff (exit 1 unless clean)"
        )
        .option("--dry-run", "render and compare, write nothing")
        .option("--force", "overwrite the markdown even when it was edited by hand")
        .option("--json", "print the result as JSON")
        .action(async (file: string, opts: { check?: boolean; dryRun?: boolean; force?: boolean; json?: boolean }) => {
            try {
                const result = await buildPolished({
                    file,
                    mode: opts.check ? "check" : opts.dryRun ? "dry-run" : "write",
                    force: opts.force,
                });

                if (opts.json) {
                    out.result(SafeJSON.stringify(withJob(result), null, 2));
                } else {
                    report(result);
                }

                if (result.outcome === "refused" || (result.mode === "check" && checkFails(result))) {
                    process.exitCode = 1;
                }
            } catch (error) {
                if (error instanceof PolishedModuleUnlinkedError) {
                    reportUnlinked(error.dir, "error");
                    process.exitCode = 1;
                    return;
                }

                fail(error);
            }
        });

    polish
        .command("init")
        .description(
            "Write a NEW .polished.ts, once, from a draft polished JSON or from a polished markdown that has none (written by hand); every field is mapped, kept or reported"
        )
        .requiredOption("--from <file>", "the draft (<name>.polished.json) or the markdown (<name>.polished.md)")
        .option("--out <file>", "the .polished.ts to write (default: the --from path with .ts)")
        .option(
            "--record <id...>",
            "markdown: the meeting record of each part, in order, when its front matter and play links name none"
        )
        .option(
            "--all-links",
            "markdown: also make tokens of the play links of an older meeting id or another time form (6:07); the first build rewrites them to the record id"
        )
        .option("--json", "print the result as JSON")
        .action(async (opts: { from: string; out?: string; record?: string[]; allLinks?: boolean; json?: boolean }) => {
            try {
                const result = await initPolished({
                    from: opts.from,
                    ...(opts.out ? { out: opts.out } : {}),
                    ...(opts.record?.length ? { records: opts.record } : {}),
                    ...(opts.allLinks ? { allLinks: true } : {}),
                });

                if (opts.json) {
                    out.result(SafeJSON.stringify(result, null, 2));
                } else {
                    out.log.success(`Created ${result.path}.`);
                    out.log.info(`Mapped: ${result.report.mapped.join(", ") || "nothing"}.`);

                    if (result.report.kept.length > 0) {
                        out.log.warn(`Kept under extras, not rendered: ${result.report.kept.join(", ")}.`);
                    }

                    for (const note of result.report.notes) {
                        out.log.info(note);
                    }
                }

                if (result.unlinkedDir) {
                    reportUnlinked(result.unlinkedDir, "warn");
                }

                out.log.info(`Then: ${toolCommand("meetings polish build", result.path)}`);
            } catch (error) {
                fail(error);
            }
        });
}
