import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { ui } from "@genesiscz/utils/cli/ui";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { type DictionaryScope, MeetingsConfigStore, resolveDictionary } from "@genesiscz/utils/meetings/config";
import { readCorrections } from "@genesiscz/utils/meetings/corrections";
import { MEETING_SOURCE_IDS } from "@genesiscz/utils/meetings/sources";
import { createBoxTable, truncateDisplay } from "@genesiscz/utils/table";
import { ABBR_EXPANSIONS, type DictionaryEntry, dictionaryEntrySchema } from "@genesiscz/utils/transcribe/dictionary";
import type { Command } from "commander";
import pc from "picocolors";
import { suggestDictionary } from "../lib/dictionary-suggest";
import { withMeetingsClient } from "../lib/service/client";
import { fail, TOOL } from "../lib/shared";
import { isMeetingSourceId, meetingSource } from "../lib/sources";
import { windowJson } from "../lib/window-reads";

const ENTRY_TYPES = ["fix", "abbr", "term", "keep"] as const;

async function show(opts: { project?: string; json?: boolean }): Promise<void> {
    const store = new MeetingsConfigStore();
    const project = opts.project;

    try {
        const view = await withMeetingsClient((client) =>
            client.call("dictionary.show", { ...(project ? { project } : {}) })
        );

        if (opts.json) {
            out.result(windowJson(view));
            return;
        }

        const table = createBoxTable(["TYPE", "VALUE", "SUBSTITUTION", "LEVEL"]);

        for (const row of view.entries) {
            const substitution =
                "substitution" in row
                    ? row.substitution
                    : "spoken" in row && row.spoken
                      ? `spoken: ${row.spoken.join(", ")}`
                      : "—";
            table.push([row.type, pc.white(row.value), truncateDisplay(substitution, 60), row.level]);
        }

        out.println(table.toString());
        ui.dim(`abbreviations expand: ${view.abbrExpansion} · config: ${store.path}`);
    } catch (err) {
        fail(err);
    }
}

function scopeOf(project: string | undefined): DictionaryScope {
    return project ? { kind: "project", project } : { kind: "global" };
}

async function add(
    value: string,
    substitution: string | undefined,
    opts: {
        type?: string | boolean;
        project?: string;
        spoken?: string[];
        meaning?: string;
        caseSensitive?: boolean;
        replace?: string;
        ifAbsent?: boolean;
    }
): Promise<void> {
    const type = await pickEnumFlag({
        tool: TOOL,
        given: opts.type ?? true,
        values: ENTRY_TYPES,
        flag: "--type",
        subcommand: ["dictionary", "add"],
    });

    if (!type) {
        return;
    }

    const candidate =
        type === "fix"
            ? { type, value, substitution, ...(opts.caseSensitive ? { caseSensitive: true } : {}) }
            : type === "abbr"
              ? { type, value, substitution }
              : type === "term"
                ? {
                      type,
                      value,
                      ...(opts.spoken?.length ? { spoken: opts.spoken } : {}),
                      ...(opts.meaning ? { meaning: opts.meaning } : {}),
                  }
                : { type, value };
    const parsed = dictionaryEntrySchema.safeParse(candidate);

    if (!parsed.success) {
        fail(`A ${type} entry needs ${type === "fix" || type === "abbr" ? "a value and a substitution" : "a value"}.`);
        return;
    }

    const entry: DictionaryEntry = parsed.data;
    const project = opts.project;

    try {
        await withMeetingsClient(async (client) => {
            // The project first, as its own call: its line prints even when the entry is refused after it.
            if (project && (await client.call("projects.add", { name: project })).added) {
                ui.ok(`Added project ${project} to the known projects.`);
            }

            await client.call("dictionary.add", {
                entry,
                ...(project ? { project } : {}),
                ...(opts.replace ? { replace: opts.replace } : {}),
                ...(opts.ifAbsent ? { ifAbsent: true } : {}),
            });
        });

        ui.ok(
            `${entry.type} ${entry.value} saved to the ${opts.project ? `project ${opts.project}` : "global"} dictionary${opts.replace && opts.replace !== entry.value ? ` in place of ${opts.replace}` : ""}.`
        );
    } catch (err) {
        fail(err);
    }
}

async function remove(value: string, opts: { project?: string }): Promise<void> {
    try {
        const project = opts.project;
        const { removed } = await withMeetingsClient((client) =>
            client.call("dictionary.remove", { value, ...(project ? { project } : {}) })
        );
        const level = opts.project ? `project ${opts.project}` : "global";

        if (removed) {
            ui.ok(`Removed ${value} from the ${level} dictionary.`);
        } else {
            fail(`${value} is not in the ${level} dictionary.`);
        }
    } catch (err) {
        fail(err);
    }
}

async function expansion(mode: string | undefined, opts: { project?: string }): Promise<void> {
    // Without a mode it answers what applies now, as `expansion [mode]` promises (MC24).
    if (mode === undefined) {
        const config = await new MeetingsConfigStore().read();
        const shown = resolveDictionary(config, { project: opts.project }).abbrExpansion;
        ui.info(
            `Abbreviations${opts.project ? ` in the project ${opts.project}` : ""} expand: ${shown}. Change it: ${TOOL} dictionary expansion every|first|off`
        );
        return;
    }

    const picked = await pickEnumFlag({
        tool: TOOL,
        given: mode ?? true,
        values: ABBR_EXPANSIONS,
        flag: "<mode>",
        subcommand: ["dictionary", "expansion"],
    });

    if (!picked) {
        return;
    }

    try {
        await new MeetingsConfigStore().setAbbrExpansion(scopeOf(opts.project), picked);
        ui.ok(
            `Abbreviations in the ${opts.project ? `project ${opts.project}` : "global"} dictionary expand: ${picked}.`
        );
    } catch (err) {
        fail(err);
    }
}

async function suggest(opts: {
    project?: string;
    source?: string;
    apply?: string | boolean;
    json?: boolean;
}): Promise<void> {
    const sourceId = opts.source ?? "wisprflow";

    if (!isMeetingSourceId(sourceId)) {
        fail(`Unknown source ${sourceId}. Known: ${MEETING_SOURCE_IDS.join(", ")}`);
        return;
    }

    const store = new MeetingsConfigStore();

    try {
        const config = await store.read();
        const suggestions = suggestDictionary({
            dictionary: resolveDictionary(config, { project: opts.project }),
            sourceId,
            sourceWords: await (await meetingSource(sourceId)).dictionary(),
            ignore: config.sources[sourceId].suggest.ignore,
            corrections: readCorrections(),
            project: opts.project,
        });

        if (opts.apply !== undefined) {
            const picks =
                opts.apply === true || opts.apply === "all"
                    ? suggestions.map((_, index) => index + 1)
                    : String(opts.apply).split(",").map(Number);
            const bad = picks.filter((pick) => !Number.isInteger(pick) || pick < 1 || pick > suggestions.length);

            if (bad.length > 0) {
                fail(
                    `--apply takes numbers from 1 to ${suggestions.length} (comma separated) or all; got ${bad.join(", ")}`
                );
                return;
            }

            const entries = picks.map((pick) => suggestions[pick - 1]!.entry);

            // One write: a new project joins the known ones only together with its entries.
            const { projectAdded } = await store.editDictionary(scopeOf(opts.project), { put: entries });

            if (projectAdded) {
                ui.ok(`Added project ${opts.project} to the known projects.`);
            }

            ui.ok(
                `Saved ${entries.length} entries to the ${opts.project ? `project ${opts.project}` : "global"} dictionary.`
            );
            return;
        }

        if (opts.json) {
            out.result(SafeJSON.stringify(suggestions, null, 2));
            return;
        }

        if (suggestions.length === 0) {
            ui.info("Nothing to suggest: every source word is in the dictionary, ignored, or an ordinary word.");
            return;
        }

        const table = createBoxTable(["#", "TYPE", "VALUE", "SUBSTITUTION", "FROM"]);

        suggestions.forEach((suggestion, index) => {
            const entry = suggestion.entry;
            table.push([
                String(index + 1),
                entry.type,
                pc.white(entry.value),
                "substitution" in entry ? entry.substitution : "—",
                suggestion.from,
            ]);
        });

        out.println(table.toString());
        ui.dim(
            `Save some: ${toolCommand("meetings", "dictionary", "suggest")}${opts.project ? ` --project ${opts.project}` : ""} --apply 1,3 (or --apply all)`
        );
    } catch (err) {
        fail(err);
    }
}

function collect(value: string, previous: string[] = []): string[] {
    return [...previous, value];
}

async function test(
    phrase: string,
    opts: { project?: string; json?: boolean; entry?: string; meeting?: string; limit?: string }
): Promise<void> {
    try {
        const project = opts.project;
        const limit = opts.limit === undefined ? undefined : Number(opts.limit);
        if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) {
            fail(`--limit takes a whole number above 0 (got "${opts.limit}").`);
            return;
        }

        const result = await withMeetingsClient((client) =>
            client.call("dictionary.test", {
                phrase,
                ...(project ? { project } : {}),
                ...(opts.entry ? { entry: dictionaryEntrySchema.parse(SafeJSON.parse(opts.entry)) } : {}),
                ...(opts.meeting ? { meeting: opts.meeting } : {}),
                ...(limit ? { limit } : {}),
            })
        );

        if (opts.json) {
            out.result(windowJson(result));
            return;
        }

        out.println(result.text);

        for (const entry of result.fired) {
            ui.dim(`  ${entry.type} ${entry.value}${"substitution" in entry ? ` → ${entry.substitution}` : ""}`);
        }

        for (const suggestion of result.suggestions) {
            ui.dim(`  close to ${suggestion.value}: "${suggestion.heard}" (${suggestion.score})`);
        }
    } catch (err) {
        fail(err);
    }
}

export function registerDictionaryCommand(program: Command): void {
    const dictionary = program
        .command("dictionary")
        .description("Words a transcript gets wrong, abbreviations to expand, terms to know: global and per project");

    dictionary
        .command("show")
        .description("The merged dictionary (global, then the project)")
        .option("--project <name>", "include this project's entries")
        .option("--json", "print JSON")
        .action(show);

    dictionary
        .command("add")
        .argument("<value>", "the word as heard (fix), the abbreviation (abbr), or the term")
        .argument(
            "[substitution]",
            'fix: the right spelling; abbr: the expansion, which must contain the value ("MOP (…)")'
        )
        .description("Add or replace an entry")
        .option("--type [type]", ENTRY_TYPES.join(" | "))
        .option(
            "--project <name>",
            "the project's dictionary instead of the global one (a new name is added to the known projects)"
        )
        .option("--spoken <form>", "term: how people say it (repeatable)", collect)
        .option("--meaning <text>", "term: what it means, shown after its first mention in Markdown")
        .option("--case-sensitive", "fix: match only the exact letter case (default: any case)")
        .option(
            "--replace <value>",
            "rename: this entry replaces the one with that value in one write (a refused entry keeps the old one)"
        )
        .option(
            "--if-absent",
            "only add it: an entry with that value in the level is left as it is ([dictionary-exists]), as an Undo needs"
        )
        .action(add);

    dictionary
        .command("suggest")
        .description("Entries proposed from a source's own dictionary and from corrections confirmed twice")
        .option("--project <name>", "compare with and save to this project's dictionary")
        .option("--source <id>", "the source whose dictionary to read (default wisprflow)")
        .option("--apply [numbers]", "save the numbered suggestions (1,3,5) or all")
        .option("--json", "print JSON")
        .action(suggest);

    dictionary
        .command("expansion")
        .argument("[mode]", `${ABBR_EXPANSIONS.join(" | ")}: at every mention, the first, or never`)
        .description("How abbreviations expand, globally or for one project (a meeting can override it)")
        .option("--project <name>", "set it for this project only")
        .action(expansion);

    dictionary
        .command("remove")
        .alias("rm")
        .argument("<value>", "the entry's value")
        .description("Remove an entry")
        .option("--project <name>", "the project's dictionary instead of the global one")
        .action(remove);

    dictionary
        .command("test")
        .argument("<phrase>", "a sentence as a transcript would have it")
        .description("The phrase after the dictionary, with each entry that fired; reads only")
        .option("--entry <json>", "preview an unsaved dictionary entry against these lines without saving it")
        .option("--project <name>", "the global dictionary and this project's")
        .option("--meeting <id>", "with --entry, also list the meeting's lines the entry would change (--json)")
        .option("--limit <n>", "with --meeting, list at most this many changed lines (default 200)")
        .option("--json", "print JSON")
        .action(test);
}
