/**
 * `tools ai consent`: what was said yes to, and how to take it back. The second client of the `aiUse` actions; no
 * command gives a yes.
 */
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { readConsent } from "@genesiscz/utils/ai/consent/store";
import { refuseWithoutPerson } from "@genesiscz/utils/cli/person";
import { gt } from "@genesiscz/utils/genesis-tools";
import type { ActionOutcome } from "@genesiscz/utils/genesis-tools/actions/define";
import type { ConsentList } from "@genesiscz/utils/genesis-tools/areas/ai-use";
import { createRequestJournal } from "@genesiscz/utils/genesis-tools/areas/person/journal";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";

/** The value of an action that ran; otherwise the reason is said and the command fails. */
function ran<T>(outcome: ActionOutcome<T>): T | null {
    if (outcome.status === "ran") {
        return outcome.value;
    }

    out.log.error(outcome.skipped.map((skip) => skip.reason).join("; ") || "The action could not run.");
    process.exitCode = 1;
    return null;
}

function until(iso: string | null): string {
    return iso ? new Date(iso).toLocaleString() : "no end";
}

/** A late answer lies in the journal until a run of the tool reads it. A list only says so, and saves nothing. */
function askedWord(tool: string, use: string): string {
    const open = readConsent().tools[tool]?.uses[use]?.open;
    const view = open ? createRequestJournal().get(open.request) : null;

    if (view?.outcome.status === "pending") {
        return "asked, not answered yet";
    }

    return view?.outcome.status === "done"
        ? "answered, and no run has used the answer yet"
        : "asked, and the question ended without a yes";
}

function render(list: ConsentList): void {
    out.println(`Told after: ${list.notice.after}`);
    if (list.tools.length === 0) {
        out.println("No tool has asked to use an AI account yet.");
        return;
    }

    for (const tool of list.tools) {
        const pool = tool.pool.map((account) => account.name).join(", ") || "no account chosen";
        out.println(`${tool.title} (${tool.tool}), accounts in turn: ${pool}`);
        for (const use of tool.uses) {
            const detail =
                use.state === "yes"
                    ? `yes until ${until(use.until)}: ${use.accounts.map((account) => account.name).join(", ")}`
                    : use.state === "no"
                      ? `not now, until ${until(use.until)} (for agents and the background)`
                      : use.state === "open"
                        ? askedWord(tool.tool, use.use)
                        : use.state === "over"
                          ? "the yes is over"
                          : "never asked";
            out.println(`  ${use.title} (${use.use}): ${detail}`);
        }
    }
}

export function registerConsentCommands(program: Command): void {
    const consent = program.command("consent").description("What a tool may use AI accounts for, and taking that back");

    consent
        .command("list", { isDefault: true })
        .description("What was said yes to, for each tool and kind of work")
        .option("--json", "Print the list as JSON")
        .action(async (opts: { json?: boolean }) => {
            const list = ran(await gt.aiUse.list({}));
            if (!list) {
                return;
            }

            if (opts.json) {
                out.result(SafeJSON.stringify(list, null, 2));
                return;
            }

            render(list);
        });

    consent
        .command("revoke <tool> [use]")
        .description("Take back a yes, for one kind of work or for the whole tool")
        .action(async (tool: string, use: string | undefined) => {
            const result = ran(await gt.aiUse.takeBack({ tool, ...(use ? { use } : {}) }));
            if (result) {
                out.println(`Took back ${result.taken} ${result.taken === 1 ? "answer" : "answers"}.`);
            }
        });

    consent
        .command("pool <tool> [accounts...]")
        .description("Show or set the accounts of a tool, in the order of their turn (names or ids)")
        .action(async (tool: string, accounts: string[]) => {
            if (accounts.length === 0) {
                const list = ran(await gt.aiUse.list({}));
                const pool = list?.tools.find((entry) => entry.tool === tool)?.pool ?? [];
                if (list) {
                    out.println(pool.map((account) => account.name).join("\n") || "No account chosen.");
                }

                return;
            }

            if (refuseWithoutPerson("Choosing the accounts of a tool")) {
                return;
            }

            const known = (await AiConfigStore.readOnly()).accounts().filter((account) => account.enabled);
            const ids: string[] = [];
            for (const wanted of accounts) {
                const matches = known.filter((account) => account.id === wanted || account.name === wanted);
                if (matches.length !== 1) {
                    out.log.error(
                        matches.length === 0
                            ? `No enabled account is called "${wanted}".`
                            : `"${wanted}" names ${matches.length} accounts, give the id: ${matches.map((a) => a.id).join(", ")}`
                    );
                    process.exitCode = 1;
                    return;
                }

                ids.push(matches[0].id);
            }

            if (ran(await gt.aiUse.setPool({ tool, accounts: ids }))) {
                out.println("Saved.");
            }
        });

    consent
        .command("notice [after]")
        .description("When a use is told: each-run, background or off")
        .action(async (after: string | undefined) => {
            if (after === undefined) {
                const list = ran(await gt.aiUse.list({}));
                if (list) {
                    out.println(list.notice.after);
                }

                return;
            }

            if (after !== "each-run" && after !== "background" && after !== "off") {
                out.log.error(`Unknown value "${after}". Use each-run, background or off.`);
                process.exitCode = 1;
                return;
            }

            if (refuseWithoutPerson("Changing what is told")) {
                return;
            }

            if (ran(await gt.aiUse.setNotice({ after }))) {
                out.println("Saved.");
            }
        });
}
