#!/usr/bin/env bun
/**
 * Repo-specific lint rules, replacing six GritQL Biome plugins.
 *
 * WHY THIS EXISTS: the plugins were 90% of `biome check .`. Measured on this
 * machine, 4763 files: 1.0s with `plugins: []`, 9.8s with all six. On the
 * 4-core GitHub runner that stretched to ~171s against a 180s step timeout,
 * so CI flaked (run 32243392511 timed out; the retry took 174s).
 *
 * The cost is structural, not incidental. GritQL in Biome 2.x cannot match a
 * bare string literal — the metavariable must be bound by a containing
 * context — so four of the rules enumerate every binding context they care
 * about, including `$_($val)`, `$_($val, $_)`, `$_($_, $val)` and
 * `$_($_, $_, $val)`. Those patterns match EVERY call expression in the
 * codebase before the regex ever runs. Per-plugin cost, baseline subtracted:
 *
 *   no-hardcoded-tmp                   3234ms
 *   no-hardcoded-user-paths            3073ms
 *   no-homedir-genesis-tools           1921ms
 *   no-mock-module-prompts              838ms
 *   no-homedir-genesis-tools-template   563ms
 *   no-direct-prompt-backend            278ms
 *
 * The three worst are exactly the three that enumerate call arguments.
 *
 * The replacement uses @ast-grep/napi, already a dependency and already used
 * by src/indexer. Matching happens in Rust, and a literal is
 * found by KIND rather than by guessing at its parents, so the context
 * enumeration disappears along with its cost.
 *
 * Full measurements and the decision record live in the author's notes, out of repo.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findInFiles, Lang, type NapiConfig, parse, type SgNode } from "@ast-grep/napi";
import { TERMINAL_ENV_KEYS, TERMINAL_ENV_PREFIXES } from "@genesiscz/utils/agent/identity/terminals";
import { SafeJSON } from "@genesiscz/utils/json";
import { enforceGate, HELD_EXIT_CODE, recordCheckRun } from "@genesiscz/utils/power";
import {
    AGENT_BINARY_TABLE_RATCHET,
    HARDCODED_ACCOUNT_ENV_RATCHET,
    PARENT_WALK_RATCHET,
    RAW_AGENT_ENV_RATCHET,
    RAW_TERMINAL_ENV_RATCHET,
} from "./agent-context-ratchet";
import { APP_CHECK_RATCHET } from "./app-check-ratchet";
import { EXEC_DEADLINE_RATCHET } from "./exec-deadline-ratchet";
import { HARNESS_GUARD_STRICT, strictViolations } from "./harness-guard";
import { AGENT_PROCESS_MATCH_RATCHET, HARNESS_BRANCH_RATCHET, HOOK_PAYLOAD_READ_RATCHET } from "./harness-ratchet";
import { withLocalCheckSlot } from "./local-check-slot";
import { EFFORT_LIST_RATCHET, MODEL_ID_LITERAL_RATCHET, MODEL_PRICE_TABLE_RATCHET } from "./model-facts-ratchet";
import { NATIVE_HOME_CLAUDE_RATCHET, NATIVE_HOME_CODEX_GROK_RATCHET } from "./native-home-ratchet";
import { PROXY_PROVIDER_BRANCH_RATCHET } from "./proxy-provider-ratchet";
import { parseRosters, ROSTER_DEFINITIONS, readRosters, rosterCounts, rosterGrowth } from "./rosters";
import { SWIFT_ROSTERS, swiftRosterApplies, swiftRosterLines } from "./rosters/swift";
import { CI_CHILD_TIMEOUT_MS, spawnWithDeadline } from "./spawn-deadline";
import {
    checkSwiftRowRules,
    checkSwiftStructRules,
    SWIFT_PROCESS_TOOL,
    SWIFT_PROCESS_TOOL_RATCHET,
    SWIFT_PROCESS_TOOL_RULE,
} from "./swift-lint-rules";
import { TOOL_COMMAND_RATCHET } from "./tool-command-ratchet";
import { TRANSCRIPT_FORMAT_RATCHET } from "./transcript-format-ratchet";

export type Severity = "error" | "warn";

export interface Finding {
    file: string;
    line: number;
    column: number;
    rule: string;
    severity: Severity;
    message: string;
    text: string;
    /** The declaration the finding is about (a Swift struct), the key of a per-declaration ratchet. */
    subject?: string;
}

interface Rule {
    name: string;
    severity: Severity;
    message: string;
    /** Node kinds this rule inspects. Cheaper than walking the whole tree per rule. */
    kinds: string[];
    /**
     * The rule's own ast-grep matcher, for a rule that is not about string literals. Without one the rule rides the
     * shared literal walk, which visits only `string` and `template_string` nodes.
     */
    matcher?: NapiConfig;
    /**
     * Given the node's source text (and the node, for a rule that needs its parent), does it violate? `file` is the
     * repo-relative path being checked: a node parsed by `checkSource` has no file name of its own.
     */
    test: (text: string, node: SgNode, file: string) => boolean;
    /** Files where the pattern is the implementation, not a violation. */
    allowedIn?: RegExp;
    /** The rule runs only on these files. */
    onlyIn?: RegExp;
    /** Single files still allowed while they are migrated (a ratchet: an entry only ever leaves). */
    allowedFiles?: ReadonlySet<string>;
    /**
     * Per file, how many findings still pass while the file is migrated. One more fails every finding of the file,
     * because any of them can be the new one (a ratchet: a count only ever goes down).
     */
    allowedCounts?: ReadonlyMap<string, number>;
}

/** `"--mode <mode>"` or `"-m, --mode <mode>"`: a flag declared with a required value; group 1 is the long flag. */
const ANGLE_VALUE_FLAG = /^["'`](?:-[A-Za-z?], )?(--[a-z][\w-]*) <[^>]+>["'`]$/;
const PICKED_FLAG = /\bflag:\s*["'`](--[a-z][\w-]*)["'`]/g;
const OPTIONAL_VALUE_FLAG = /["'`](?:-[A-Za-z?], )?(--[a-z][\w-]*) \[[^\]]+\]["'`]/g;
let pickedFlagsCache: { source: string; flags: ReadonlySet<string> } | undefined;

/**
 * The `flag:` names of a file that calls pickEnumFlag, less the flags the file also declares `[value]`: that
 * declaration is the one the pick reads, and a `<value>` one of the same name belongs to another command.
 */
function pickedEnumFlags(source: string): ReadonlySet<string> {
    if (pickedFlagsCache?.source !== source) {
        const optional = new Set([...source.matchAll(OPTIONAL_VALUE_FLAG)].map((match) => match[1]));
        const flags = source.includes("pickEnumFlag(")
            ? new Set([...source.matchAll(PICKED_FLAG)].map((match) => match[1]).filter((flag) => !optional.has(flag)))
            : new Set<string>();
        pickedFlagsCache = { source, flags };
    }

    return pickedFlagsCache.flags;
}

function ruleApplies(rule: Rule, file: string, ratchets = true): boolean {
    return (
        (rule.onlyIn?.test(file) ?? true) && !rule.allowedIn?.test(file) && !(ratchets && rule.allowedFiles?.has(file))
    );
}

/**
 * `/tmp` does not exist on Windows. The GritQL original matched the literal
 * SOURCE including quotes, hence the leading quote class; kept here so the
 * semantics stay recognisably the same rule.
 */
const HARDCODED_TMP = /^["'`]\/tmp\/.+/s;
const HARDCODED_USER_PATH = /^["'`]\/Users\/[^/]+\//s;
/** An entire storage segment, including a suffix, but not a similarly named folder or plist. */
const GENESIS_TOOLS_LITERAL = /^["'`]\.genesis-tools(?:[/\\]|["'`])/s;
const HAND_JOINED_GENESIS_TOOLS_TEMPLATE = /\$\{[^}]+\}[/\\]\.genesis-tools(?:[/\\]|`)/s;
const STORAGE_ROOT_ALLOWED = /(^|\/)(?:plugins\/|src\/utils\/storage\/root\.ts$)/;
const STORAGE_ROOT_RULE = {
    name: "no-hand-joined-genesis-tools",
    severity: "error" as const,
    message:
        "Construct storage paths with genesisToolsDir/toolDataDir from @genesiscz/utils/storage/root. " +
        "Use genesisToolsDirIn for an explicit fixture or sandbox home.",
};

function recordHandJoinedStorage(
    nodes: SgNode[],
    filenameOf: (node: SgNode) => string,
    record: (node: SgNode, rule: typeof STORAGE_ROOT_RULE) => void
): void {
    for (const node of nodes) {
        if (STORAGE_ROOT_ALLOWED.test(filenameOf(node))) {
            continue;
        }

        const args = node.getMultipleMatches("ARGS");
        if (args.length > 1 && args.some((arg) => GENESIS_TOOLS_LITERAL.test(arg.text()))) {
            record(node, STORAGE_ROOT_RULE);
        }
    }
}

const LITERAL_KINDS = ["string", "template_string"];

/** A link to a GenesisTools app: on the browser router's host, or an app's own scheme. */
const GENESIS_ROUTER_LINK = /genesis\.tools\/|genesis-(?:md|tools):\/\//;

/** Every tool name: a `src/<name>/` folder or a `src/<name>.ts` file. */
function toolNames(): Set<string> {
    const names = new Set<string>();

    for (const entry of readdirSync(join(import.meta.dir, "..", "..", "src"), { withFileTypes: true })) {
        if (entry.isDirectory()) {
            names.add(entry.name);
        } else if (/\.tsx?$/.test(entry.name)) {
            names.add(entry.name.replace(/\.tsx?$/, ""));
        }
    }

    return names;
}

const TOOL_NAMES = toolNames();
const TOOL_MENTION = /(?:^|[^\w./-])tools ([a-z][a-z0-9-]*)/g;
/** `tools ${toolName} history index`: a computed tool name (and subcommand) followed by a written-out command word. */
const COMPUTED_TOOL_COMMAND = /(?:^|[^\w./-])tools (?:\$\{[^}]*\} )+[a-z]/;
const TOOL_COMMAND_CALLEES = new Set(["toolCommand", "suggestCommand", "suggestEnumFlag"]);

/**
 * True for a literal that names a GenesisTools command: `tools <tool>` written out, where `<tool>` is a real tool (so
 * prose such as "the tools are" passes), a template whose tool name is a value but whose next word is written out, or
 * the first argument of `toolCommand(…)`, `suggestCommand(…)` or `suggestEnumFlag(…)`. Comments are not literals.
 */
export function namesToolCommand(text: string, node: SgNode): boolean {
    for (const match of text.matchAll(TOOL_MENTION)) {
        if (TOOL_NAMES.has(match[1])) {
            return true;
        }
    }

    if (node.kind() === "template_string" && COMPUTED_TOOL_COMMAND.test(text)) {
        return true;
    }

    const args = node.parent();
    const callee = args?.kind() === "arguments" ? args.parent()?.field("function")?.text() : undefined;
    const first = args?.children().find((child) => child.isNamed());

    return (
        callee !== undefined &&
        TOOL_COMMAND_CALLEES.has(callee) &&
        first !== undefined &&
        first.range().start.index === node.range().start.index
    );
}

const README_SPECIFIER = /\bfrom\s+["']([^"']+)["']\s*;?\s*$|^import\s+["']([^"']+)["']/;
const README_ALIAS = /^@(?:genesiscz|app)\/utils\/readme(?:\.[jt]s)?$/;

/**
 * Does this import or re-export statement load src/utils/readme.ts at runtime? Type-only imports are erased, so they
 * pass. A relative specifier is resolved against the importing file, so `../readme` from src/utils/cli counts too.
 */
export function staticallyImportsReadme(text: string, file: string): boolean {
    if (/^(?:import|export)\s+type\s/.test(text)) {
        return false;
    }

    const match = README_SPECIFIER.exec(text);
    const specifier = match?.[1] ?? match?.[2];

    if (!specifier) {
        return false;
    }

    if (README_ALIAS.test(specifier)) {
        return true;
    }

    return (
        specifier.startsWith(".") &&
        join(dirname(file), specifier).replace(/\.[jt]s$/, "") === join("src", "utils", "readme")
    );
}

/**
 * Does this import or re-export statement load @napi-rs/canvas at runtime? Only `import type` / `export type` pass:
 * under verbatimModuleSyntax an import whose names are all inline `type` still loads the module.
 */
export function staticallyImportsCanvas(text: string): boolean {
    if (/^(?:import|export)\s+type\s/.test(text)) {
        return false;
    }

    const match = README_SPECIFIER.exec(text);
    const specifier = match?.[1] ?? match?.[2];
    return specifier !== undefined && /^@napi-rs\/canvas(?:\/|$)/.test(specifier);
}

/** `import.meta` members only Bun sets; Vite's SSR runner and Node leave them undefined. */
const BUN_ONLY_IMPORT_META = /^import\.meta\.(?:dir|dirname|filename|path)$/;
/** Code a Vite dashboard can load server-side: the shared utils and the dashboards' own sources. */
const SSR_REACHABLE =
    /(?:^|\/)src\/(?:utils\/|[^/]+\/ui\/|dashboard\/|claude-history-dashboard\/|debugging-master\/dashboard\/)/;
/**
 * Files under src/utils that still call a bare `require()`, each inside a function (a lazy load), counted 2026-10-22
 * when lint-rules `no-bare-require-in-utils` was added: six files. Emptied on 2026-11-01: each lazy load now goes
 * through `createRequire(import.meta.url)`, and date.ts, which browser code imports, reaches it through
 * `process.getBuiltinModule("node:module")`. A ratchet: no file joins, and lint-rules.test.ts fails when a listed file
 * no longer calls it.
 */
export const BARE_REQUIRE_RATCHET: ReadonlySet<string> = new Set<string>([]);

/** The retired v3 config facade and its projection, by module specifier (a relative or an aliased path). */
const RETIRED_AI_CONFIG_MODULE = /["'](?:[^"']*\/)?(?:AIConfig|store-bridge|v3-adapter)(?:\.ts)?["']/;

/**
 * Files that still import the retired AIConfig facade or its projection (store-bridge, v3-adapter), 2026-11-10:
 * only the three modules themselves and their four test files, which C23 deletes. Every consumer moved to
 * AiConfigStore and account-ops. A ratchet: no file joins, and the list empties with the deletion.
 */
export const AI_CONFIG_IMPORT_RATCHET: ReadonlySet<string> = new Set<string>([]);

/** An import, a re-export or a dynamic `import()` of the retired AIConfig facade or its projection. */
export function importsRetiredAiConfig(text: string, node: SgNode): boolean {
    if (node.kind() === "call_expression" && node.field("function")?.text() !== "import") {
        return false;
    }

    return RETIRED_AI_CONFIG_MODULE.test(text);
}

/**
 * The `ps` adapter of the process layer, by module specifier (`@genesiscz/utils/process/ps`, an `@app` alias, or a
 * relative path ending in `process/ps`). `src/utils/worker/ps.ts` is another module and does not match.
 */
const PS_ADAPTER_MODULE = /["'](?:[^"']*\/)?process\/ps(?:\.ts)?["']/;
/**
 * Where importing the `ps` adapter is the implementation: the process layer itself, and the benchmarks that measure
 * a `ps` read against the kernel read (the same files `no-process-tool-spawn` exempts). Test files are never scanned
 * by that rule.
 */
const PS_ADAPTER_IMPORT_ALLOWED = /^(?:src\/utils\/process\/|scripts\/benchmarks\/)/;

/** `@clack/prompts` by module specifier, in an import, a re-export or a dynamic `import()`. */
const RAW_CLACK_MODULE = /["']@clack\/prompts["']/;
/**
 * Files that still import @clack/prompts while another session owns their folder (a ratchet: an entry only ever
 * leaves). Exact paths, never a folder: a new meetings file starts on the facade.
 */
const RAW_CLACK_RATCHET: ReadonlySet<string> = new Set([]);

export function importsRawClack(text: string, node: SgNode): boolean {
    if (node.kind() === "call_expression" && node.field("function")?.text() !== "import") {
        return false;
    }

    return RAW_CLACK_MODULE.test(text);
}

/**
 * C10 (2026-11-10): prompts go through the facade, which owns the cancel outcome (`cancel: "exit" | "back"`) on every
 * backend. A raw clack import brings back a per-file cancel policy and a prompt no test backend can answer. Test files
 * are checked too: a test spies on or scripts the facade, never clack.
 */
const RAW_CLACK_IMPORT_RULE: Rule = {
    name: "no-raw-clack-import",
    severity: "error",
    kinds: ["import_statement", "export_statement", "call_expression"],
    matcher: {
        rule: {
            any: [
                { kind: "import_statement" },
                { kind: "export_statement", has: { kind: "string" } },
                { kind: "call_expression", has: { field: "function", regex: "^import$" } },
            ],
        },
    },
    message:
        "Import prompts from the facade, `@genesiscz/utils/prompts/p` (`import * as p`), not from @clack/prompts. " +
        'A call whose cancel the caller handles passes `cancel: "back"` and checks `p.isCancel(answer)`; the default ' +
        "ends the process. A clack function the facade lacks is added there as a pass-through (.claude/rules/tools.md).",
    test: importsRawClack,
    allowedIn: /^src\/utils\/prompts\//,
    allowedFiles: RAW_CLACK_RATCHET,
};

/** An import, a re-export or a dynamic `import()` of `src/utils/process/ps.ts`. */
export function importsPsAdapter(text: string, node: SgNode): boolean {
    if (node.kind() === "call_expression" && node.field("function")?.text() !== "import") {
        return false;
    }

    return PS_ADAPTER_MODULE.test(text);
}

// ─── The ratchet rules of 2026-10-25 (❓ DECISION 22 b) ────────────────────────────────────────────────────────────────
// no-transcript-format-outside-readers, no-hand-built-claude-home, no-hand-built-codex-grok-home,
// no-model-id-literal-outside-catalog, no-model-price-table, no-effort-vocabulary-list, no-harness-name-branch,
// no-hook-payload-read, no-agent-name-in-command-match. Their lists of files that still break them live in
// scripts/ci/{transcript-format,native-home,model-facts,harness}-ratchet.ts and may only shrink.
// The job that empties those lists is handoff h_2ehgo4gz, named "lint-ratchets-migration": read it with the
// genesis-tools MCP tool handoff_get { name: "lint-ratchets-migration" }. It says, rule by rule, which owner each
// violation moves into, the commit and verification rules, and where the report goes.
/**
 * A literal that names a coding agent's transcript format: a Claude, Codex or Grok record type or field, or a raw-line
 * probe such as `'"type":"user"'`. That knowledge belongs to the provider readers (.claude/rules/agent-transcripts.md).
 * The Claude change parse's raw-line probes count too (`readers/claude-changes-parse.ts`): the line markers
 * `'"promptId"'`, `'"tool_use"'` and `'"file-history-'`, and a `"promptId":"…"` search. A bare `"tool_use"` stays
 * allowed (it is also an Anthropic API block type), and so does a typed `case "file-history-snapshot":` over the
 * Claude SDK message union (`src/utils/claude/types.ts`).
 */
const TRANSCRIPT_FORMAT =
    /^["'`](?:continued-in|continuedInSessionId|response_item|event_msg|session_meta|turn_context|compact_boundary|isCompactSummary|isSidechain|chat_history\.jsonl)["'`]$|\\?"(?:type|subtype)\\?"\s*:\s*\\?"(?:user|assistant|continued-in|response_item|event_msg|session_meta|turn_context|compact_boundary)\\?"|^['`]"(?:promptId|tool_use)"['`]$|\\?"promptId\\?"\s*:|^["'`]\\?"file-history-/;
/** The readers own the format; the Claude SDK message types describe it; plugins are standalone; benchmarks replay it. */
const TRANSCRIPT_FORMAT_ALLOWED =
    /^(?:src\/utils\/agent-sessions\/|src\/utils\/claude\/types\.ts$|plugins\/|scripts\/benchmarks\/)/;

export function namesTranscriptFormat(text: string): boolean {
    return TRANSCRIPT_FORMAT.test(text);
}

/** `~/.claude…`, `.claude/projects|sessions|settings.json|…`, `.claude.json`: a path into Claude's own home. */
const CLAUDE_HOME_LITERAL =
    /^["'`](?:~[/\\]\.claude(?:\.json|[/\\]|["'`])|(?:[^\s"'`]*[/\\])?\.claude(?:\.json["'`]|[/\\](?:projects|sessions|settings\.json|statusline|helpers|teams|\.credentials\.json)(?:[/\\"'`]|$)))/;
const CLAUDE_CONFIG_DIR_LITERAL = /^["'`]CLAUDE_CONFIG_DIR["'`]$/;
const BARE_CLAUDE_SEGMENT = /^["'`](?:[^\s"'`]*[/\\])?\.claude["'`]$/;
const CODEX_GROK_HOME_LITERAL =
    /^["'`](?:~[/\\]\.(?:codex|grok)[/\\"'`]|(?:[^\s"'`]*[/\\])?\.(?:codex|grok)[/\\](?:sessions|archived_sessions|config\.toml|auth\.json)(?:[/\\"'`]|$))/;
const BARE_CODEX_GROK_SEGMENT = /^["'`](?:[^\s"'`]*[/\\])?\.(?:codex|grok)["'`]$/;
const CODEX_GROK_ENV_LITERAL = /^["'`](?:CODEX_HOME|GROK_HOME)["'`]$/;
/** A call argument that is the user's home: a bare `.claude` segment joined to it is the agent's home. */
const HOME_ARGUMENT = /homedir\(\)|getHome\(\)|\bhome(?:Dir)?\b|\.HOME\b/;
const NATIVE_HOME_TESTS =
    /(?:^|\/)__tests__\/|^src\/utils\/agent-sessions\/testing\/|^plugins\/|\.test\.tsx?$|test-utils\.ts$/;

/** A template's own home interpolation, or the nearest enclosing call's home argument (five levels up at most). */
function hasHomeSource(node: SgNode): boolean {
    if (
        node.kind() === "template_string" &&
        node.children().some((child) => child.kind() === "template_substitution" && HOME_ARGUMENT.test(child.text()))
    ) {
        return true;
    }

    let up = node.parent();

    for (let depth = 0; up && depth < 5; depth++) {
        if (up.kind() === "call_expression") {
            return HOME_ARGUMENT.test(up.field("arguments")?.text() ?? "");
        }

        up = up.parent();
    }

    return false;
}

export function buildsClaudeHome(text: string, node: SgNode): boolean {
    return (
        CLAUDE_HOME_LITERAL.test(text) ||
        CLAUDE_CONFIG_DIR_LITERAL.test(text) ||
        (BARE_CLAUDE_SEGMENT.test(text) && hasHomeSource(node))
    );
}

export function buildsCodexGrokHome(text: string, node: SgNode): boolean {
    return (
        CODEX_GROK_HOME_LITERAL.test(text) ||
        CODEX_GROK_ENV_LITERAL.test(text) ||
        (BARE_CODEX_GROK_SEGMENT.test(text) && hasHomeSource(node))
    );
}

/** A whole literal that is a model id: `claude-opus-5-5`, `anthropic/claude-sonnet-5.5`, `gpt-6-sol:xhigh`, `grok-4.7`, `o3`. */
const MODEL_ID_LITERAL =
    /^(["'`])(?:(?:[\w.@-]+\/)*(?:claude-(?:opus|sonnet|haiku|fable)-[\w.-]+|gpt-(?!3-encoder)\d[\w.-]*|grok-(?:code-)?\d[\w.-]*|o[134])(?:\[1m\])?(?::(?:minimal|low|medium|high|xhigh|max))?)\1$/;
/** The catalog and the lists models.md names as owners; tests and fixtures carry ids on purpose. */
const MODEL_FACT_OWNERS =
    /(^|\/)(src\/utils\/ai\/catalog\/|src\/utils\/ai\/anthropic\/|src\/utils\/ai\/openai\/sub-models|src\/utils\/ai\/grok\/models|src\/ai-proxy\/lib\/(billing|translators)\/|src\/ai-proxy\/lib\/reasoning-effort-vocab|src\/claude\/lib\/models|scripts\/ai\/)|^plugins\/|\.test\.tsx?$|(^|\/)(testing|fixtures?|__fixtures__)\//;
/** `opus: { input: 15, …`: a price row keyed by a Claude family. */
const FAMILY_PRICE_ENTRY = /^["']?(?:opus|sonnet|haiku|fable)["']?\s*:\s*\{\s*input\s*:\s*\d/;
const EFFORT = "(?:minimal|none|low|medium|high|xhigh|max|ultra)";
/** An array or union made only of three or more effort words, one of them `xhigh`. */
const EFFORT_LIST = new RegExp(
    `^(?:\\[(?=[^\\]]*xhigh)\\s*(?:(["'])${EFFORT}\\1\\s*,?\\s*){3,}\\]|(?=[\\s\\S]*xhigh)(?:(["'])${EFFORT}\\2\\s*\\|\\s*){2,}(["'])${EFFORT}\\3)$`
);

/** A literal passed to `toolCommand(...)`: a usage example in help text, not a model choice. */
function isToolCommandArgument(node: SgNode): boolean {
    const args = node.parent();

    return args?.kind() === "arguments" && args.parent()?.field("function")?.text() === "toolCommand";
}

export function namesModelId(text: string, node: SgNode): boolean {
    return MODEL_ID_LITERAL.test(text) && !isToolCommandArgument(node);
}

export function isFamilyPriceEntry(text: string): boolean {
    return FAMILY_PRICE_ENTRY.test(text);
}

export function isEffortList(text: string): boolean {
    return EFFORT_LIST.test(text);
}

/** Harness branching, hook payload reads and agent process matching (Haiku survey, HarnessBranching.haiku.md). */
const AGENT_HARNESS_LITERAL = /^(["'`])(?:claude|codex|grok)\1$/;
const AGENT_HARNESS_WORD = /claude|codex|grok/i;
const COMPARE_OPS = new Set(["===", "!==", "==", "!="]);
const AGENT_OPERAND = /harness|provider|alias|kind|agent|backend|source|resolved|target|basename|argv0|^base$|\.base$/i;
const AGENT_SUBJECT = /command|cmd|argv|\bargs\b|\bcomm\b|process|\bproc\b/i;
/** The process matchers own agent names in command lines, and so does each harness driver's `process` part. */
const AGENT_SESSION_OWNERS =
    /(?:^|\/)src\/(?:utils\/process\/|utils\/ai\/providers\/plugins\/[\w-]+\/harness\.ts$|utils\/claude\/peer-message\.ts$|codex\/lib\/process-scan\.ts$|grok\/lib\/process-scan\.ts$|claude\/lib\/active-sessions\.ts$)/;
/**
 * What a literal is compared with: the other side of `===`, `!==`, `==` or `!=`, or the value a `case` literal is
 * switched on. Undefined when the literal is not compared at all.
 */
function comparedOperand(node: SgNode, text: string): string | undefined {
    const parent = node.parent();

    if (parent?.kind() === "switch_case") {
        return parent.parent()?.parent()?.field("value")?.text() ?? "";
    }

    if (parent?.kind() !== "binary_expression" || !COMPARE_OPS.has(parent.field("operator")?.text() ?? "")) {
        return undefined;
    }

    const other = parent.field("right")?.text() === text ? parent.field("left") : parent.field("right");

    return other?.text() ?? "";
}

/**
 * The ai-proxy's own provider names (`AiProxyProviderType`, 2026-10-28): a comparison against one picks provider
 * behaviour at a call site, which belongs in the provider's `ProviderDefinition`. `openai` and `openrouter` are
 * also plugin ids and wire-format names, so those two count only against an operand that names a provider.
 */
const PROXY_ONLY_PROVIDER_LITERAL =
    /^(["'`])(?:grok-subscription|github-copilot-subscription|anthropic-subscription|openai-subscription|xai-api-key)\1$/;
const PROXY_SHARED_PROVIDER_LITERAL = /^(["'`])(?:openai|openrouter)\1$/;
const PROXY_PROVIDER_OPERAND = /provider/i;
const AGENT_HARNESS_OWNERS =
    /(?:^|\/)src\/(?:utils\/agent-sessions\/|utils\/ai\/providers\/|utils\/providers\/session-paths\.ts$|agents\/lib\/hooks\/(?:payload|config)\.ts$|utils\/process\/|utils\/claude\/peer-message\.ts$|codex\/lib\/process-scan\.ts$|grok\/lib\/process-scan\.ts$|claude\/lib\/active-sessions\.ts$)/;
const AGENT_PAYLOAD_SNAKE_FIELDS =
    "transcript_path|hook_event_name|tool_input|tool_response|last_assistant_message|stop_hook_active";
const AGENT_PAYLOAD_CAMEL_FIELDS =
    "hookEventName|toolInput|toolResponse|transcriptPath|lastAssistantMessage|stopHookActive";
const AGENT_PAYLOAD_SNAKE_FIELD = new RegExp(`^(?:${AGENT_PAYLOAD_SNAKE_FIELDS})$`);
const AGENT_PAYLOAD_CAMEL_FIELD = new RegExp(`^(?:${AGENT_PAYLOAD_CAMEL_FIELDS})$`);
const STATUSLINE_FIELDS = "session_id|sessionId|context_window|contextWindow";
const STATUSLINE_FIELD = new RegExp(`^(?:${STATUSLINE_FIELDS})$`);
const AGENT_PAYLOAD_MEMBER = `\\.(?:${AGENT_PAYLOAD_SNAKE_FIELDS}|${AGENT_PAYLOAD_CAMEL_FIELDS})$`;
const STATUSLINE_MEMBER = `\\.(?:${STATUSLINE_FIELDS})$`;

function isRawPayload(node: SgNode | null | undefined): boolean {
    if (node?.kind() === "identifier") {
        return node.text() === "raw";
    }

    if (node?.kind() === "member_expression") {
        return node.field("property")?.text() === "raw";
    }

    const index = node?.kind() === "subscript_expression" ? node.field("index") : undefined;
    return index?.kind() === "string" && unquote(index) === "raw";
}

function readsHookPayload(node: SgNode, statusline = false): boolean {
    const fieldMatches = (key: string, raw: boolean) =>
        statusline
            ? raw && STATUSLINE_FIELD.test(key)
            : AGENT_PAYLOAD_SNAKE_FIELD.test(key) || (raw && AGENT_PAYLOAD_CAMEL_FIELD.test(key));

    if (node.kind() === "member_expression") {
        return fieldMatches(node.field("property")?.text() ?? "", isRawPayload(node.field("object")));
    }

    if (node.kind() === "subscript_expression") {
        const index = node.field("index");
        return index?.kind() === "string" && fieldMatches(unquote(index), isRawPayload(node.field("object")));
    }

    const parent = node.parent();
    const raw =
        isRawPayload(parent?.field("value") ?? parent?.field("right")) ||
        (parent?.kind() === "pair_pattern" && parent.field("key")?.text() === "raw");

    return node.children().some((child) => {
        let key = child;

        if (child.kind() === "pair_pattern") {
            key = child.field("key") ?? child;
        } else if (child.kind() === "object_assignment_pattern") {
            key = child.field("left") ?? child;
        } else if (child.kind() !== "shorthand_property_identifier_pattern") {
            return false;
        }

        if (key.kind() === "computed_property_name") {
            const literal = key.children().find((part) => part.kind() === "string");
            return literal !== undefined && fieldMatches(unquote(literal), raw);
        }

        return fieldMatches(key.kind() === "string" ? unquote(key) : key.text(), raw);
    });
}

// ─── The agent-context rules of 2026-11-04 (spec 2026-11-04, section 5) ────────────────────────────────────────────────
// no-raw-agent-env, no-raw-terminal-env, no-hardcoded-account-env, no-agent-binary-table, no-parent-walk. Who the
// caller is (agent, host, terminal, parent process) is found in one place per fact. The files that still find it
// themselves live in scripts/ci/agent-context-ratchet.ts and may only shrink.
// no-agent-name-in-command-match (above) already covers an agent name matched against one command line, and
// no-hook-payload-read already covers hook payload fields, so neither is repeated here.

const AGENT_ENV_KEY =
    "CLAUDE_CODE_SESSION_ID|CLAUDECODE|CODEX_THREAD_ID|CODEX_SESSION_ID|CODEX_TOOL_CALL_ID|GROK_SESSION_ID|COPILOT_AGENT_SESSION_ID|AI_AGENT|CLAUDE_EFFORT|T3CODE_[A-Z0-9_]+";
/** Every terminal's variables, from the identity's terminal table: a new terminal's row extends this rule. */
const TERMINAL_ENV_KEY = [...TERMINAL_ENV_PREFIXES.map((prefix) => `${prefix}[A-Z0-9_]+`), ...TERMINAL_ENV_KEYS].join(
    "|"
);
/** `TOOLS_CLAUDE_ACCOUNT`, and the same name built from a value: `TOOLS_${provider}_ACCOUNT`. */
const ACCOUNT_ENV_KEY = "TOOLS_(?:[A-Z]+|\\$\\{[^}]*\\})_ACCOUNT";
/** Node kinds that carry a bare key name: `env.KEY`, `{ KEY: v }`, `{ KEY }` and `const { KEY } = env`. */
const KEY_NAME_KINDS: readonly string[] = [
    "property_identifier",
    "shorthand_property_identifier",
    "shorthand_property_identifier_pattern",
];
const QUOTED_KINDS = ["string", "template_string"];

/**
 * A matcher and a test for one set of environment variable names. It sees a name written as a member (`env.KEY`), an
 * object key, a destructured name, and a whole string or template literal (`env["KEY"]`, `getEnv("KEY")`). A literal
 * inside a sentence is prose and passes. Reads and writes both count: the key name itself belongs to one owner.
 * `quoted` is how much of a literal may be a match: the whole literal, or any part of it.
 */
function envKeyRule(keys: string, quoted: "whole" | "part"): Pick<Rule, "kinds" | "matcher" | "test"> {
    const bare = `^(?:${keys})$`;
    const literalBody = quoted === "whole" ? `^["'\`](?:${keys})["'\`]$` : `\\b(?:${keys})\\b`;
    const bareRe = new RegExp(bare);
    const literalRe = new RegExp(literalBody);

    return {
        kinds: [...KEY_NAME_KINDS, ...QUOTED_KINDS],
        matcher: {
            rule: {
                any: [
                    ...KEY_NAME_KINDS.map((kind) => ({ kind, regex: bare })),
                    ...QUOTED_KINDS.map((kind) => ({ kind, regex: literalBody })),
                ],
            },
        },
        test: (text, node) => (KEY_NAME_KINDS.includes(String(node.kind())) ? bareRe.test(text) : literalRe.test(text)),
    };
}

const AGENT_BINARY_WORD = /\b(claude|codex|grok|copilot)\b/g;
const AGENT_BINARY_NAME = /^(?:claude|codex|grok|copilot)$/;

/** The agent binary a string literal or an object key names, if it is one. */
function agentBinaryOf(node: SgNode | null | undefined): string | undefined {
    const name = node?.kind() === "string" ? unquote(node) : node?.kind() === "property_identifier" ? node.text() : "";

    return AGENT_BINARY_NAME.test(name) ? name : undefined;
}

/** Words in a name that say the value is about a process: `AGENT_BINARIES`, `launcherPattern`, `commandHead`. */
const PROCESS_NAME_WORDS = new Set([
    "bin",
    "binary",
    "binaries",
    "exe",
    "executable",
    "process",
    "proc",
    "command",
    "cmd",
    "argv",
    "comm",
    "launcher",
    "program",
    "basename",
]);

function namesProcess(name: string): boolean {
    return name
        .split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/)
        .some((word) => PROCESS_NAME_WORDS.has(word.toLowerCase()));
}

/** Methods of a regex or a list that take the subject as their argument: `TAIL.exec(command)`, `NAMES.has(comm)`. */
const SUBJECT_ARGUMENT_METHODS = new Set(["exec", "test", "has", "includes", "indexOf"]);
/** String methods that take the regex as their first argument: `command.replace(WORDS, "")`. */
const SUBJECT_OBJECT_METHODS = new Set(["match", "matchAll", "replace", "replaceAll", "split", "search"]);

/**
 * True when a table declared under a neutral name (`TOOLS_RUN_TAIL`) is applied to a command line, argv or process
 * somewhere in its module: the name alone does not say what it classifies, its use does.
 */
function appliedToProcess(declarator: SgNode, name: string): boolean {
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) {
        return false;
    }

    let root = declarator;

    for (let up = root.parent(); up; up = up.parent()) {
        root = up;
    }

    return root.findAll({ rule: { kind: "call_expression" } }).some((call) => {
        const callee = call.field("function");

        if (callee?.kind() !== "member_expression") {
            return false;
        }

        const object = callee.field("object")?.text() ?? "";
        const method = callee.field("property")?.text() ?? "";
        const args = call.field("arguments");

        if (object === name && SUBJECT_ARGUMENT_METHODS.has(method)) {
            return AGENT_SUBJECT.test(args?.text() ?? "");
        }

        const first = args?.children().find((child) => child.isNamed());
        return SUBJECT_OBJECT_METHODS.has(method) && first?.text() === name && AGENT_SUBJECT.test(object);
    });
}

/**
 * True when the table is about processes: it is declared under a name like `AGENT_BINARIES` or keyed by one, or it is
 * the regex or list a call checks a command, argv or process against (`/claude|codex/.test(command)`,
 * `new Set([...]).has(comm)`, `command.replace(/…/, "")`). A table of harness names for another purpose (a display
 * label, a per-harness account field) passes: it is not what finds an agent among running processes.
 */
function isInProcessContext(node: SgNode): boolean {
    let child = node;
    let up = node.parent();

    for (let depth = 0; up && depth < 6; depth++) {
        const kind = up.kind();

        if (kind === "variable_declarator") {
            const name = up.field("name")?.text() ?? "";
            return namesProcess(name) || appliedToProcess(up, name);
        }

        if (kind === "pair") {
            return namesProcess(up.field("key")?.text().replace(/["'`]/g, "") ?? "");
        }

        if (kind === "call_expression") {
            const inArguments = up.field("arguments")?.range().start.index === child.range().start.index;
            const other = inArguments ? up.field("function")?.text() : up.field("arguments")?.text();

            if (AGENT_SUBJECT.test(other ?? "")) {
                return true;
            }
        }

        if (kind === "statement_block" || kind === "lexical_declaration" || kind === "expression_statement") {
            return false;
        }

        child = up;
        up = up.parent();
    }

    return false;
}

const PARENT_WALK_LOOPS = new Set<string>(["for_statement", "for_in_statement", "while_statement", "do_statement"]);
const SCOPE_KINDS = new Set<string>([
    "function_declaration",
    "function_expression",
    "arrow_function",
    "method_definition",
    "generator_function_declaration",
    "program",
]);

/**
 * True when `process.ppid` starts or steps a walk up the process tree: it sits inside a loop, or it seeds a `let`
 * that its function reassigns (`let pid = process.ppid; while (…) pid = parentOf(pid)`). One read of our own parent
 * (`{ ppid: process.ppid }`) is no walk.
 */
function startsParentWalk(node: SgNode): boolean {
    let up = node.parent();
    let seeded: string | undefined;

    while (up && !SCOPE_KINDS.has(String(up.kind()))) {
        if (PARENT_WALK_LOOPS.has(String(up.kind()))) {
            return true;
        }

        if (up.kind() === "variable_declarator" && up.parent()?.text().startsWith("let ")) {
            seeded = up.field("name")?.text();
        }

        up = up.parent();
    }

    if (!up || !seeded) {
        return false;
    }

    return up
        .findAll({ rule: { kind: "assignment_expression" } })
        .some((assignment) => assignment.field("left")?.text() === seeded);
}

/** A `ps` column list or flag that asks for the parent pid (`pid=,ppid=`, `-o ppid=`), not prose that says ppid. */
const PS_PPID_COLUMN = /(?:^|,)ppid(?:=?(?:,|$)|=\s)|-o\s*ppid\b/;

/**
 * True for a table of agent binary names in a process context: a regex that names two or more of them, an array or
 * Set of two or more names, a Map made of `[name, value]` pairs, or an object keyed by two or more names. One name is
 * a different rule (no-agent-name-in-command-match); two or more is a table a new agent must edit.
 */
function isAgentBinaryTable(node: SgNode): boolean {
    const distinct = (names: (string | undefined)[]) => new Set(names.filter((name) => name !== undefined)).size >= 2;
    let names: (string | undefined)[] = [];

    switch (node.kind()) {
        case "regex":
            names = [...node.text().matchAll(AGENT_BINARY_WORD)].map((match) => match[1]);
            break;
        case "array":
            names = arrayEntries(node).map((entry) =>
                entry.kind() === "array" ? agentBinaryOf(arrayEntries(entry)[0]) : agentBinaryOf(entry)
            );
            break;
        case "object":
            names = node
                .children()
                .filter((child) => child.kind() === "pair")
                .map((pair) => agentBinaryOf(pair.field("key")));
            break;
        default:
            return false;
    }

    return distinct(names) && isInProcessContext(node);
}

/** Scripts that measure or replay (benchmarks) and the plugins, which stand alone by design, are out of scope. */
const AGENT_CONTEXT_SCOPE = /^(?:src|scripts)\//;
/** scripts/ci/ holds these lint rules and their guards, which name the keys, binaries and fields on purpose. */
const AGENT_CONTEXT_OUT_OF_SCOPE = /^scripts\/(?:benchmarks|ci)\//;
/**
 * Files that name agent and terminal keys only to REMOVE them from an environment they hand on: the test preloads
 * (a test must never see the host's session ids), a Claude worker's child env, and the env a new tmux pane starts
 * with. They read no caller, so the identity module has nothing to give them.
 */
const AGENT_ENV_SCRUBBERS =
    /^src\/(?:utils\/bun\/preload-test-(?:sandbox|tmpdir)\.ts|claude\/lib\/worker\/worker\.ts|utils\/tmux\/sessions\.ts)$/;

/** The receivers an `Executor` call is made on in this repo: `executor`, `git`, `g`, `exec`, `….executor`, `new Executor(…)`. */
const EXECUTOR_RECEIVER = /(?:^|\.)(?:executor|git|g|exec)$|^new Executor\(/;

/** The named children of a call's argument list, comments left out. */
function callArguments(node: SgNode): SgNode[] {
    return (
        node
            .field("arguments")
            ?.children()
            .filter((child) => child.isNamed() && child.kind() !== "comment") ?? []
    );
}

/**
 * Whether a member call `….exec(…)` / `….execOrThrow(…)` is an `Executor` call that names no timeout. Read from the
 * syntax alone, checked on 2026-11-10 against the type checker over every such call in src/ and scripts/ (the same
 * set, no other API matched): `execOrThrow` is only Executor's; `exec` is Executor's when its first argument is an
 * array literal (RegExp and Database take a string), or any non-string value on an Executor receiver
 * ({@link EXECUTOR_RECEIVER}). The options argument names a timeout when it is an object with a `timeout` key or a
 * spread; an options value that is not an object literal is passed through from a caller and counts as naming one.
 */
export function execCallWithoutDeadline(node: SgNode): boolean {
    const callee = node.field("function");
    const method = callee?.field("property")?.text();

    if (callee?.kind() !== "member_expression" || (method !== "exec" && method !== "execOrThrow")) {
        return false;
    }

    const args = callArguments(node);
    const first = args[0];
    const receiver = callee.field("object")?.text() ?? "";

    if (!first || ["string", "template_string", "regex"].includes(String(first.kind()))) {
        return false;
    }

    if (method === "exec" && first.kind() !== "array" && !EXECUTOR_RECEIVER.test(receiver)) {
        return false;
    }

    const options = args[method === "exec" ? 1 : 2];

    if (!options) {
        return true;
    }

    if (options.kind() !== "object") {
        return false;
    }

    return !options
        .children()
        .some(
            (entry) =>
                entry.kind() === "spread_element" ||
                (entry.kind() === "pair" && entry.field("key")?.text() === "timeout") ||
                (entry.kind() === "shorthand_property_identifier" && entry.text() === "timeout")
        );
}

/** The service door of this machine's store: a name of its two calls, or its module as a whole. */
const LOCAL_DOOR_CALLS = /\b(?:callWorkHere|depositWorkHere)\b/;
const LOCAL_DOOR_MODULE = /^["'`][^"'`]*doors\/service(?:\.[jt]s)?["'`]$/;
const LOCAL_DOOR_STAR = /\*(?:\s+as\s+[\w$]+)?\s*from\s*["'`][^"'`]*doors\/service(?:\.[jt]s)?["'`]/;
const LOCAL_DOOR_LOADERS = new Set(["import", "require"]);
/** `import type …` and `export type …`, which TypeScript erases. */
const TYPE_ONLY_DECLARATION = /^(?:import|export)\s+type\b(?!\s*(?:from\b|,))/;

/** The text of a node with its comments blanked, so a comment inside a statement hides nothing. */
function codeText(node: SgNode): string {
    return node
        .findAll({ rule: { kind: "comment" } })
        .reduce((text, comment) => text.replace(comment.text(), " "), node.text());
}

export function importsLocalWorkDoor(_text: string, node: SgNode): boolean {
    if (node.kind() === "call_expression") {
        // `typeof import("…")` is a type, which TypeScript erases.
        if (node.ancestors().some((ancestor) => ancestor.kind() === "type_query")) {
            return false;
        }

        const specifier = callArguments(node)[0]?.text() ?? "";
        return LOCAL_DOOR_LOADERS.has(node.field("function")?.text() ?? "") && LOCAL_DOOR_MODULE.test(specifier);
    }

    const code = codeText(node);

    if (TYPE_ONLY_DECLARATION.test(code)) {
        return false;
    }

    return LOCAL_DOOR_CALLS.test(code) || LOCAL_DOOR_STAR.test(code);
}

const RULES: Rule[] = [
    {
        name: "no-local-work-door",
        severity: "error",
        message:
            "callWorkHere writes this machine's store whatever store the project uses. Call callWorkDoor (or " +
            'depositWorkDoor) from "src/work/doors", which routes by stores.json; pass store: "local" when the call ' +
            "belongs to this machine.",
        kinds: ["import_statement", "export_statement", "call_expression"],
        matcher: {
            rule: {
                any: [
                    { kind: "import_statement" },
                    { kind: "export_statement", has: { kind: "string" } },
                    { kind: "call_expression", has: { field: "function", regex: "^(?:import|require)$" } },
                ],
            },
        },
        test: importsLocalWorkDoor,
        // The doors and the hosts are the local door; serve runs one store and names its host.
        allowedIn: /^src\/work\/(?:doors\/|hosts\/|lib\/server\/serve\.ts$)|\.test\.tsx?$/,
    },
    {
        name: "enum-flag-optional-value",
        severity: "error",
        message:
            "This flag's value goes to pickEnumFlag, so declare it `--flag [value]`: with `<value>` commander refuses a " +
            'bare flag before the helper can open its picker or list the values (.claude/rules/tools.md "Enumerated flags"). ' +
            "Only a pickEnumFlag call in the same file is seen.",
        kinds: ["arguments"],
        matcher: {
            rule: {
                kind: "arguments",
                inside: { kind: "call_expression", has: { field: "function", regex: "\\.(?:option|requiredOption)$" } },
            },
        },
        test: (_text, node) => {
            const spec = node
                .children()
                .find((child) => child.isNamed())
                ?.text();
            const declared = spec ? ANGLE_VALUE_FLAG.exec(spec)?.[1] : undefined;
            return declared !== undefined && pickedEnumFlags(node.getRoot().root().text()).has(declared);
        },
    },
    {
        name: "no-hand-rolled-app-check",
        severity: "error",
        kinds: ["call_expression"],
        matcher: {
            rule: {
                kind: "call_expression",
                has: {
                    field: "function",
                    regex: "(?:isGenesisAppBundleInstalled|installedGenesisAppLauncher|isGenesisAppRpcAvailable|appCannotAnswer|genesisAppBuildHint|existsSync|exists)$",
                },
            },
        },
        onlyIn: /^src\//,
        allowedIn: /^src\/utils\/(?:genesis-tools\/|macos\/(?:genesis-app(?:-rpc)?|xcode)\.ts$)/,
        allowedCounts: APP_CHECK_RATCHET,
        message:
            "Declare an action need or fix instead of checking the app in a caller. Existing sites are in scripts/ci/app-check-ratchet.ts and may only shrink.",
        test: (_text, node) => {
            const fn = node.field("function")?.text() ?? "";
            if (
                /(?:^|\.)(?:isGenesisAppBundleInstalled|installedGenesisAppLauncher|isGenesisAppRpcAvailable|appCannotAnswer|genesisAppBuildHint)$/.test(
                    fn
                )
            ) {
                return true;
            }
            // A real call of genesisAppBundlePath inside the arguments, not that text in a string or a comment.
            return (
                /(?:^|\.)(?:existsSync|exists)$/.test(fn) &&
                (node.field("arguments")?.findAll({ rule: { kind: "call_expression" } }) ?? []).some((call) =>
                    /(?:^|\.)genesisAppBundlePath$/.test(call.field("function")?.text() ?? "")
                )
            );
        },
    },
    {
        name: "no-exec-without-deadline",
        severity: "error",
        kinds: ["call_expression"],
        matcher: {
            rule: {
                kind: "call_expression",
                has: {
                    field: "function",
                    kind: "member_expression",
                    has: { field: "property", regex: "^(?:exec|execOrThrow)$" },
                },
            },
        },
        message:
            "An Executor call without a timeout runs under the 60 s default (DEFAULT_EXEC_TIMEOUT_MS). When its command " +
            "can run longer by design, say why: timeout: { ms, reason }. scripts/ci/exec-deadline-ratchet.ts lists how " +
            "many calls on the default each file may keep, and no file may join it.",
        onlyIn: /^(?:src|scripts)\//,
        allowedIn: /(?:^|\/)src\/utils\/cli\/executor\.ts$/,
        allowedCounts: EXEC_DEADLINE_RATCHET,
        test: (_text, node) => execCallWithoutDeadline(node),
    },
    {
        ...STORAGE_ROOT_RULE,
        kinds: LITERAL_KINDS,
        test: (text) => text.startsWith("`") && HAND_JOINED_GENESIS_TOOLS_TEMPLATE.test(text),
        allowedIn: STORAGE_ROOT_ALLOWED,
    },
    {
        name: "no-hardcoded-tmp",
        severity: "error",
        kinds: LITERAL_KINDS,
        message:
            "Hardcoded `/tmp/...` is not Windows-portable. Use `join(tmpdir(), '...')` from node:os + node:path. " +
            "PR #179 t2/t3/t4/t13.",
        test: (text) => HARDCODED_TMP.test(text),
    },
    {
        name: "no-hardcoded-user-paths",
        severity: "warn",
        kinds: LITERAL_KINDS,
        message:
            "Hardcoded user-specific path. Use `homedir()` from node:os, `process.env.HOME`, or resolve relative " +
            "to the repo/project root.",
        test: (text) => HARDCODED_USER_PATH.test(text),
    },
    {
        name: "no-raw-genesis-link",
        severity: "error",
        kinds: LITERAL_KINDS,
        message:
            "A genesis.tools link opens something only when GenesisTools.app is installed, is the https handler and " +
            "routes that preset, and a link on the genesis-md or genesis-tools scheme only when its app is installed. Build it " +
            "with `routerLink()` from @genesiscz/utils/browser-router/router-link (or `schemeLink()` from " +
            "@genesiscz/utils/app-links/targets to open it): the " +
            "preset builds the link, and the caller gets its fallback with the reason instead of a dead link.",
        test: (text) => GENESIS_ROUTER_LINK.test(text),
        allowedIn: /(^|\/)src\/utils\/(browser-router|app-links)\//,
    },
    {
        name: "no-tool-command-in-utils",
        severity: "error",
        kinds: LITERAL_KINDS,
        message:
            "A module under src/utils names a `tools …` command only through src/utils/genesis-tools/tools/, the one " +
            "folder a copy of src/utils in another repo edits. Import the function for the command from " +
            "@genesiscz/utils/genesis-tools/tools/<file> (ai, system, services; suggest for a suggestCommand or suggestEnumFlag line) " +
            "and call it, or add one there built with toolCommand().",
        test: namesToolCommand,
        onlyIn: /(^|\/)src\/utils\//,
        allowedIn: /(^|\/)src\/utils\/genesis-tools\/tools\//,
        allowedFiles: TOOL_COMMAND_RATCHET,
    },
    {
        name: "no-bun-only-import-meta",
        severity: "error",
        kinds: ["member_expression"],
        matcher: { rule: { kind: "member_expression", regex: "^import\\.meta\\.(?:dir|dirname|filename|path)$" } },
        message:
            "`import.meta.dir`, `.dirname`, `.filename` and `.path` exist only in Bun. Vite's SSR runner loads these " +
            "modules into every dashboard without them, and a module-level use broke `tools clarity ui` with a 500 " +
            "(2026-10-22). Use `moduleDir(import.meta)` or `requireSibling(import.meta, name)` from " +
            "@genesiscz/utils/fs/module-dir.",
        test: (text) => BUN_ONLY_IMPORT_META.test(text),
        onlyIn: SSR_REACHABLE,
        allowedIn: /(?:^|\/)src\/utils\/fs\/module-dir\.ts$|\.test\.tsx?$|(?:^|\/)vite\.config\.ts$/,
    },
    {
        name: "no-bare-require-in-utils",
        severity: "error",
        kinds: ["call_expression"],
        matcher: { rule: { kind: "call_expression", has: { field: "function", regex: "^require$" } } },
        message:
            "A bare `require()` throws a ReferenceError under Vite's SSR runner, which has no `require`. Use a static " +
            "import, or `requireSibling(import.meta, name)` / `createRequire(import.meta.url)` for a lazy load.",
        test: (_text, node) => node.field("function")?.text() === "require",
        onlyIn: /(?:^|\/)src\/utils\//,
        allowedIn: /\.test\.tsx?$|(?:^|\/)src\/utils\/test\//,
        allowedFiles: BARE_REQUIRE_RATCHET,
    },
    {
        name: "no-aiconfig-import",
        severity: "error",
        kinds: ["import_statement", "export_statement", "call_expression"],
        matcher: {
            rule: {
                any: [
                    { kind: "import_statement" },
                    { kind: "export_statement", has: { kind: "string" } },
                    { kind: "call_expression", has: { field: "function", regex: "^import$" } },
                ],
            },
        },
        message:
            "The AIConfig facade and its v3 projection (store-bridge, v3-adapter) are retired. Read accounts and " +
            "defaults through AiConfigStore (@genesiscz/utils/ai/config/AiConfigStore), find an account by its id, and " +
            "write through account-ops (addAccount, editAccount, patchAccount, storeRefreshedTokens). Resolve a secret " +
            "with resolveSecret at the place it is spent (.claude/rules/ai.md).",
        test: importsRetiredAiConfig,
        allowedFiles: AI_CONFIG_IMPORT_RATCHET,
    },
    {
        // The second half of `no-process-tool-spawn` (C49, 2026-11-10): the batched `ps` readers in `ps.ts` are the
        // process layer's fallback, so a caller that imports them spawns `ps` where the kernel would answer.
        name: "no-process-tool-spawn",
        severity: "error",
        kinds: ["import_statement", "export_statement", "call_expression"],
        matcher: {
            rule: {
                any: [
                    { kind: "import_statement" },
                    { kind: "export_statement", has: { kind: "string" } },
                    { kind: "call_expression", has: { field: "function", regex: "^import$" } },
                ],
            },
        },
        message:
            "`@genesiscz/utils/process/ps` is the `ps` fallback of the process layer, private to src/utils/process/. " +
            "Ask `@genesiscz/utils/process/processes` (readProcessRows, listProcessRows and the other readers read the " +
            "kernel first), `process/cwd` for working directories, or `process/capture` to run a program.",
        test: importsPsAdapter,
        allowedIn: PS_ADAPTER_IMPORT_ALLOWED,
    },
    RAW_CLACK_IMPORT_RULE,
    {
        name: "no-pricing-steps-outside-priced-usage",
        severity: "error",
        kinds: ["call_expression"],
        matcher: {
            rule: {
                kind: "call_expression",
                has: { field: "function", regex: "^(?:resolvePrice|priceFor|priceForCandidates)$" },
            },
        },
        message:
            "Price a usage record with `priceUsage` (or `priceUsageAs` for a what-if model) from " +
            "@genesiscz/utils/ai/usage/spend/priced-usage. It owns the harness's candidate ladder, the dated, banded and " +
            "service-tier rules, one-hour writes and the recorded-cost rule; a caller that composes " +
            "`priceFor` / `priceForCandidates` / `resolvePrice` itself drops some of them (the hub insights pricer did).",
        test: (_text, node) =>
            /^(?:resolvePrice|priceFor|priceForCandidates)$/.test(node.field("function")?.text() ?? ""),
        allowedIn: /(?:^|\/)src\/utils\/ai\/usage\/spend\/(?:pricing|priced-usage)\.ts$|\.test\.tsx?$/,
    },
    {
        name: "no-static-readme-import",
        severity: "error",
        kinds: ["import_statement", "export_statement"],
        matcher: {
            rule: { any: [{ kind: "import_statement" }, { kind: "export_statement", has: { kind: "string" } }] },
        },
        message:
            "A static import of @genesiscz/utils/readme loads the README renderer (cli-html and highlight.js, about 590 " +
            "modules and 110 to 220 ms) into every start of the tool. runTool already answers --readme; an entry " +
            "without runTool calls `await answerReadmeFlag(import.meta.dir)` from @genesiscz/utils/cli/readme-flag.",
        test: (text, _node, file) => staticallyImportsReadme(text, file),
        allowedIn: /(?:^|\/)src\/utils\/readme\.test\.ts$/,
    },
    {
        name: "no-canvas-import-outside-owner",
        severity: "error",
        kinds: ["import_statement", "export_statement"],
        matcher: {
            rule: { any: [{ kind: "import_statement" }, { kind: "export_statement", has: { kind: "string" } }] },
        },
        message:
            "A static import of @napi-rs/canvas loads the addon, which reads every system font (about 100 ms), into " +
            "every start of the tool, even one that only reads a constant. Call `await loadCanvas()` from " +
            "@genesiscz/utils/image/canvas in the drawing function, and use `import type` for type positions.",
        test: (text) => staticallyImportsCanvas(text),
        onlyIn: /^src\//,
        allowedIn: /^src\/utils\/image\/canvas\.ts$|\.test\.tsx?$/,
    },
    {
        name: "no-transcript-format-outside-readers",
        severity: "error",
        kinds: LITERAL_KINDS,
        message:
            "A transcript record type or field (Claude, Codex or Grok) outside the provider readers. Read the fact " +
            "through a NativeSessionReader member (src/utils/agent-sessions/types.ts), and add a required member for " +
            "all three readers when none exists (.claude/rules/agent-transcripts.md). " +
            "scripts/ci/transcript-format-ratchet.ts lists the files not migrated yet.",
        test: (text) => namesTranscriptFormat(text),
        allowedIn: TRANSCRIPT_FORMAT_ALLOWED,
        allowedFiles: TRANSCRIPT_FORMAT_RATCHET,
    },
    {
        name: "no-hand-built-claude-home",
        severity: "error",
        kinds: LITERAL_KINDS,
        message:
            "A path built by hand into Claude's home (~/.claude, CLAUDE_CONFIG_DIR, ~/.claude.json, the sessions " +
            "registry). Use nativeHome('claude') or nativeSessionRoots('claude') from " +
            "@genesiscz/utils/providers/session-paths (they honour CLAUDE_CONFIG_DIR), claudeSessionsDir() from " +
            "@genesiscz/utils/claude/peer-message, or getClaudeJsonAccount() from @genesiscz/utils/claude/auth. " +
            "scripts/ci/native-home-ratchet.ts lists the files not migrated yet.",
        test: buildsClaudeHome,
        allowedIn: new RegExp(
            `(?:^|/)(?:src/utils/claude/(?:projects|auth|executable|peer-message)\\.ts|src/utils/providers/session-paths\\.ts|src/utils/providers/homes/[^/]+\\.ts|src/utils/env/[^/]+\\.ts|src/agents/lib/hooks/(?:install|mods)\\.ts|src/mcp-manager/utils/harnesses\\.ts|src/utils/ai/usage/spend/drivers/test-env\\.ts)$|${NATIVE_HOME_TESTS.source}`
        ),
        allowedFiles: NATIVE_HOME_CLAUDE_RATCHET,
    },
    {
        name: "no-hand-built-codex-grok-home",
        severity: "error",
        kinds: LITERAL_KINDS,
        message:
            "A path built by hand into the Codex or Grok home (~/.codex, ~/.grok, CODEX_HOME, GROK_HOME, their " +
            "sessions). Use nativeHome('codex' | 'grok') or nativeSessionRoots(kind) from " +
            "@genesiscz/utils/providers/session-paths (they honour the overrides and CODEX_HOME's comma list). " +
            "scripts/ci/native-home-ratchet.ts lists the files not migrated yet.",
        test: buildsCodexGrokHome,
        allowedIn: new RegExp(
            `(?:^|/)(?:src/utils/providers/session-paths\\.ts|src/utils/providers/homes/[^/]+\\.ts|src/utils/env/[^/]+\\.ts|src/utils/grok/worker-paths\\.ts|src/utils/codex/worker-paths\\.ts|src/utils/agent-sessions/grok-sessions\\.ts|src/utils/agent-sessions/readers/[^/]+\\.ts|src/utils/ai/grok/paths\\.ts|src/agents/lib/hooks/codex\\.ts|src/mcp-manager/utils/harnesses\\.ts|src/utils/ai/usage/spend/drivers/test-env\\.ts)$|${NATIVE_HOME_TESTS.source}`
        ),
        allowedFiles: NATIVE_HOME_CODEX_GROK_RATCHET,
    },
    {
        name: "no-model-id-literal-outside-catalog",
        severity: "error",
        kinds: LITERAL_KINDS,
        message:
            "A model id written into code goes stale at the next release. Take it from the catalog: byId(id, provider) " +
            "from @genesiscz/utils/ai/catalog, or a family alias through resolveAnthropicSubModel() " +
            "(.claude/rules/models.md). scripts/ci/model-facts-ratchet.ts lists the files not migrated yet.",
        test: namesModelId,
        allowedIn: MODEL_FACT_OWNERS,
        allowedFiles: MODEL_ID_LITERAL_RATCHET,
    },
    {
        name: "no-model-price-table",
        severity: "error",
        kinds: ["pair"],
        matcher: { rule: { kind: "pair" } },
        message:
            "A price per model is a catalog fact, not a table here. Read it with effectivePricing() or pricingFor() " +
            "from @genesiscz/utils/ai/catalog (.claude/rules/models.md). scripts/ci/model-facts-ratchet.ts lists the " +
            "files not migrated yet.",
        test: (text) => isFamilyPriceEntry(text),
        allowedIn: /(^|\/)(src\/utils\/ai\/catalog\/|src\/ai-proxy\/lib\/billing\/)|\.test\.tsx?$/,
        allowedFiles: MODEL_PRICE_TABLE_RATCHET,
    },
    {
        name: "no-effort-vocabulary-list",
        severity: "error",
        kinds: ["array", "union_type"],
        matcher: { rule: { any: [{ kind: "array" }, { kind: "union_type" }] } },
        message:
            "A list of reasoning-effort values is a model fact. Use REASONING_EFFORTS or effortRange(from, to) from " +
            "@genesiscz/utils/ai/catalog/efforts and filter it per provider. scripts/ci/model-facts-ratchet.ts lists " +
            "the files not migrated yet.",
        test: (text) => isEffortList(text),
        // `union_type` exists only in the TypeScript grammars; the JavaScript scan would refuse the matcher.
        onlyIn: /\.tsx?$/,
        allowedIn:
            /(^|\/)(src\/utils\/ai\/catalog\/|src\/utils\/ai\/anthropic\/models|src\/ai-proxy\/lib\/reasoning-effort-vocab)|\.test\.tsx?$/,
        allowedFiles: EFFORT_LIST_RATCHET,
    },
    {
        name: "no-harness-name-branch",
        severity: "error",
        kinds: LITERAL_KINDS,
        message:
            "A harness-name branch belongs in a ProviderPlugin or NativeSessionReader member, not in its caller. " +
            "Use the provider interface and implement the difference in its owner. " +
            "scripts/ci/harness-ratchet.ts lists the callers not migrated yet.",
        onlyIn: /^(?:src|scripts)\//,
        allowedIn: AGENT_HARNESS_OWNERS,
        allowedFiles: HARNESS_BRANCH_RATCHET,
        test: (text, node) => {
            if (!AGENT_HARNESS_LITERAL.test(text)) {
                return false;
            }

            const operand = comparedOperand(node, text);

            return operand !== undefined && AGENT_OPERAND.test(operand);
        },
    },
    {
        name: "no-proxy-provider-branch",
        severity: "error",
        kinds: LITERAL_KINDS,
        message:
            "An ai-proxy provider-name branch belongs in a ProviderDefinition member " +
            "(src/ai-proxy/lib/providers/definition.ts) or in the ProxyProvider, not in its caller. " +
            "scripts/ci/proxy-provider-ratchet.ts lists how many comparisons each unmigrated file may keep.",
        onlyIn: /^src\/ai-proxy\//,
        allowedIn: /^src\/ai-proxy\/lib\/providers\//,
        allowedCounts: PROXY_PROVIDER_BRANCH_RATCHET,
        test: (text, node) => {
            const proxyOnly = PROXY_ONLY_PROVIDER_LITERAL.test(text);

            if (!proxyOnly && !PROXY_SHARED_PROVIDER_LITERAL.test(text)) {
                return false;
            }

            const operand = comparedOperand(node, text);

            return operand !== undefined && (proxyOnly || PROXY_PROVIDER_OPERAND.test(operand));
        },
    },
    {
        name: "no-hook-payload-read",
        severity: "error",
        kinds: ["member_expression", "subscript_expression", "object_pattern"],
        matcher: {
            rule: {
                any: [
                    { kind: "member_expression", regex: AGENT_PAYLOAD_MEMBER },
                    { kind: "subscript_expression", has: { field: "index", kind: "string" } },
                    { kind: "object_pattern" },
                ],
            },
        },
        message:
            "Read hook payload fields through HookPayload in src/agents/lib/hooks/payload.ts, and Claude Code's " +
            "statusline input through StatuslineInput in src/utils/agents/hooks/statusline-input.ts. " +
            "Add a typed field there instead of reading or destructuring the raw payload in a caller. " +
            "scripts/ci/harness-ratchet.ts lists the callers not migrated yet.",
        onlyIn: /^(?:src|scripts)\//,
        // Two owners, one per input shape: hook payloads, and Claude Code's statusline input (under src/utils/ because
        // the @genesiscz/utils statusline renderer reads it and src/utils/ never imports @app/*).
        allowedIn: /(?:^|\/)src\/(?:agents\/lib\/hooks\/payload|utils\/agents\/hooks\/statusline-input)\.ts$/,
        allowedFiles: HOOK_PAYLOAD_READ_RATCHET,
        test: (_text, node) => readsHookPayload(node),
    },
    {
        name: "no-statusline-payload-read",
        severity: "error",
        kinds: ["member_expression", "subscript_expression", "object_pattern"],
        matcher: {
            rule: {
                any: [
                    { kind: "member_expression", regex: STATUSLINE_MEMBER },
                    { kind: "subscript_expression", has: { field: "index", kind: "string" } },
                    { kind: "object_pattern" },
                ],
            },
        },
        message: "Read statusline fields through StatuslineInput in src/utils/agents/hooks/statusline-input.ts.",
        onlyIn: /^(?:src|scripts)\/.*statusline/i,
        allowedIn: /(?:^|\/)src\/utils\/agents\/hooks\/statusline-input\.ts$/,
        test: (_text, node) => readsHookPayload(node, true),
    },
    {
        name: "no-agent-name-in-command-match",
        severity: "error",
        kinds: ["call_expression"],
        matcher: {
            rule: {
                kind: "call_expression",
                has: { field: "function", regex: "\\.(?:test|match|search|includes|startsWith|endsWith)$" },
            },
        },
        message:
            "Identify agent processes through src/utils/process/classify.ts instead of matching agent names " +
            "against command lines in a caller. scripts/ci/harness-ratchet.ts lists the callers not migrated yet.",
        onlyIn: /^(?:src|scripts)\//,
        allowedIn: AGENT_SESSION_OWNERS,
        allowedFiles: AGENT_PROCESS_MATCH_RATCHET,
        test: (_text, node) => {
            const fn = node.field("function");

            if (fn?.kind() !== "member_expression") {
                return false;
            }

            const method = fn.field("property")?.text() ?? "";
            const object = fn.field("object");
            const args = (node.field("arguments")?.children() ?? []).filter((child) => child.isNamed());

            if (method === "test" || method === "match" || method === "search") {
                const regex = method === "test" ? object : args[0];
                const subject = method === "test" ? args[0] : object;

                return (
                    regex?.kind() === "regex" &&
                    AGENT_HARNESS_WORD.test(regex.text()) &&
                    AGENT_SUBJECT.test(subject?.text() ?? "")
                );
            }

            if (!AGENT_HARNESS_LITERAL.test(args[0]?.text() ?? "")) {
                return false;
            }

            return AGENT_SUBJECT.test(object?.text() ?? "");
        },
    },
    {
        ...envKeyRule(AGENT_ENV_KEY, "whole"),
        name: "no-raw-agent-env",
        severity: "error",
        message:
            "Do not name a coding agent's environment variable (CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID, GROK_SESSION_ID, " +
            "T3CODE_*, ...) outside the agent identity module (src/utils/agent/), a harness driver's `harness.ts`, " +
            "src/utils/t3code/ and src/utils/env/. Ask the identity module who the caller is. " +
            "scripts/ci/agent-context-ratchet.ts lists the files not migrated yet.",
        onlyIn: AGENT_CONTEXT_SCOPE,
        allowedIn: new RegExp(
            `${/^(?:scripts\/(?:benchmarks|ci)\/|src\/utils\/agent\/|src\/utils\/ai\/providers\/plugins\/[\w-]+\/harness\.ts$|src\/utils\/t3code\/|src\/utils\/env\/)/.source}|${AGENT_ENV_SCRUBBERS.source}`
        ),
        allowedFiles: RAW_AGENT_ENV_RATCHET,
    },
    {
        ...envKeyRule(TERMINAL_ENV_KEY, "whole"),
        name: "no-raw-terminal-env",
        severity: "error",
        message:
            "Do not name a terminal's environment variable (CMUX_*, TMUX_PANE, TERM_PROGRAM, ITERM_SESSION_ID, ...) outside " +
            "src/utils/cmux/, src/utils/tmux/, src/utils/env/, a terminal's reader (src/utils/<terminal>/caller-enricher.ts) " +
            "and the agent identity module (src/utils/agent/identity/, whose terminals.ts lists every terminal's keys). " +
            "scripts/ci/agent-context-ratchet.ts lists the files not migrated yet.",
        onlyIn: AGENT_CONTEXT_SCOPE,
        allowedIn: new RegExp(
            `${/^(?:scripts\/(?:benchmarks|ci)\/|src\/utils\/cmux\/|src\/utils\/tmux\/|src\/utils\/env\/|src\/utils\/agent\/identity\/|src\/utils\/[\w-]+\/caller-enricher\.ts$)/.source}|${AGENT_ENV_SCRUBBERS.source}`
        ),
        allowedFiles: RAW_TERMINAL_ENV_RATCHET,
    },
    {
        ...envKeyRule(ACCOUNT_ENV_KEY, "part"),
        name: "no-hardcoded-account-env",
        severity: "error",
        message:
            "Do not write a TOOLS_<PROVIDER>_ACCOUNT name by hand. Take it from src/utils/ai/account-env.ts, so a new " +
            "provider adds its name in one place. scripts/ci/agent-context-ratchet.ts lists the files not migrated yet.",
        onlyIn: AGENT_CONTEXT_SCOPE,
        allowedIn: /^(?:scripts\/(?:benchmarks|ci)\/|src\/utils\/ai\/account-env\.ts$)/,
        allowedFiles: HARDCODED_ACCOUNT_ENV_RATCHET,
    },
    {
        name: "no-agent-binary-table",
        severity: "error",
        kinds: ["regex", "array", "object"],
        matcher: { rule: { any: [{ kind: "regex" }, { kind: "array" }, { kind: "object" }] } },
        message:
            "Do not keep a table of agent binary names (claude, codex, grok, copilot) to classify a process. Ask " +
            "src/utils/process/classify.ts, and put a harness's own facts in its driver. " +
            "scripts/ci/agent-context-ratchet.ts lists the files not migrated yet.",
        onlyIn: AGENT_CONTEXT_SCOPE,
        // The same owners as no-agent-name-in-command-match: the process matchers and each harness driver's process part.
        allowedIn: new RegExp(`${AGENT_CONTEXT_OUT_OF_SCOPE.source}|${AGENT_SESSION_OWNERS.source}`),
        allowedFiles: AGENT_BINARY_TABLE_RATCHET,
        test: (_text, node) => isAgentBinaryTable(node),
    },
    {
        name: "no-parent-walk",
        severity: "error",
        kinds: ["member_expression", "string", "template_string"],
        matcher: {
            rule: {
                any: [
                    { kind: "member_expression", regex: "^process\\.ppid$" },
                    { kind: "string", regex: "\\bppid\\b" },
                    { kind: "template_string", regex: "\\bppid\\b" },
                ],
            },
        },
        message:
            "Do not walk to a parent process by hand (a loop over process.ppid, `ps -o ppid`). Use the process helpers in " +
            "src/utils/process/. scripts/ci/agent-context-ratchet.ts lists the files not migrated yet.",
        onlyIn: AGENT_CONTEXT_SCOPE,
        allowedIn: /^(?:scripts\/(?:benchmarks|ci)\/|src\/utils\/process\/)/,
        allowedFiles: PARENT_WALK_RATCHET,
        // A template's own `${row.ppid}` prints a parsed value; only a `ps` column or flag asks `ps` for it.
        test: (text, node) =>
            node.kind() === "member_expression"
                ? startsParentWalk(node)
                : PS_PPID_COLUMN.test(text.replace(/\$\{[^}]*\}/g, "").replace(/^["'`]|["'`]$/g, "")),
    },
];

/**
 * The rosters (scripts/ci/rosters/*.definition.ts): one rule each, whose per-file counts come from rosters.json, so a
 * file outside its roster fails at its first match and a listed file fails when its count grows.
 */
const rostersRequested = !import.meta.main || !process.argv.includes("--no-rosters");
/**
 * A direct run decides the roster part as its own power gate (run.lint-rules.rosters) before the roster inputs are
 * built. `bun run lint:rules` decides it itself and passes --no-rosters or GT_POWER_DECIDED; CI always runs it.
 */
const rosterCaller = {
    where: "GenesisTools",
    command: `bun scripts/ci/lint-rules.ts ${process.argv.slice(2).join(" ")}`.trim(),
};
const rosterVerdict =
    import.meta.main && rostersRequested ? await enforceGate("run.lint-rules.rosters", rosterCaller) : null;
if (rosterVerdict && !rosterVerdict.run) {
    recordCheckRun({
        gate: rosterVerdict.gate,
        outcome: "held",
        durationMs: 0,
        trigger: "run",
        snapshot: rosterVerdict.hold.snapshot,
        caller: rosterCaller,
    });
}

const includeRosters = rostersRequested && (rosterVerdict?.run ?? true);
const ROSTERS = includeRosters ? readRosters() : {};
const activeSwiftRosters = includeRosters ? SWIFT_ROSTERS : [];

for (const roster of includeRosters ? ROSTER_DEFINITIONS : []) {
    RULES.push({
        name: roster.name,
        severity: "error",
        kinds: [],
        matcher: roster.matcher,
        message: `${roster.message} (Roster ${roster.candidate}: scripts/ci/rosters/; after removing a match, run bun scripts/ci/rosters/generate.ts.)`,
        test: (_text, node) => roster.test?.(node) ?? true,
        onlyIn: roster.onlyIn,
        allowedIn: roster.allowedIn,
        allowedCounts: rosterCounts(ROSTERS, roster.name),
    });
}

const PROMPT_BACKEND_RULE = {
    name: "no-direct-prompt-backend",
    severity: "error" as const,
    message:
        "Direct prompt-backend call. Use `p.X(...)` facade from `@genesiscz/utils/prompts/p` + " +
        "`p.setBackend(inquirerBackend)` once at the tool's entrypoint. PR #179 t5-t8.",
};

const MOCK_MODULE_RULE = {
    name: "no-mock-module-prompts",
    severity: "error" as const,
    message:
        "Don't mock prompt modules with mock.module — it leaks across test files via worker-pool " +
        "reuse. Use `installPromptMock(yourBackend)` from `@genesiscz/utils/testing/prompt-mock`. " +
        "See commit c4230745a.",
};

const PROMPT_BACKENDS = new Set(["inquirerBackend", "clackBackend", "opentuiBackend"]);
const PROMPT_METHODS = new Set([
    "text",
    "confirm",
    "typedConfirm",
    "select",
    "multiselect",
    "password",
    "search",
    "editor",
    "number",
]);
/** Prompt modules that must not be replaced with `mock.module` — the mock leaks across test files. */
const MOCKED_PROMPT_MODULE =
    /^["'`]@(?:app|genesiscz)\/utils\/prompts\/p(?:\/(?:inquirer|clack|opentui)-backend)?["'`]$|^["'`]inquirer\/prompts["'`]$/;

/**
 * Test-only rule. The bun test preload gives every test process its own temp
 * root by setting TMPDIR on process.env (src/utils/bun/preload-test-tmpdir.ts),
 * but Bun does not forward a MUTATED process.env to a child spawned without an
 * explicit `env` — measured 2026-09-07 on bun 1.3.13 for Bun.spawn, Bun.spawnSync
 * and node:child_process alike: the child still sees the TMPDIR the parent was
 * started with. Such a child writes its fixtures into the real temp folder, which
 * is how that folder reached 33,694 entries and 3.2 GB the same day.
 */
const SPAWN_ENV_RULE = {
    name: "test-spawn-needs-env",
    severity: "error" as const,
    message:
        "A test that spawns a child must pass `env` (`env: process.env`, or `{ ...process.env, X: … }`). Bun does " +
        "not forward the test temp root (TMPDIR, set on process.env by the bun test preload) to a child spawned " +
        "without it, so the child writes into the real temp folder.",
};

const BUN_SPAWN_CALLEES = new Set(["Bun.spawn", "Bun.spawnSync"]);
const CHILD_PROCESS_CALLEES = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);
const CHILD_PROCESS_IMPORT = /["'](?:node:)?child_process["']/;
/**
 * The callee filter runs in Rust: a call_expression whose `function` field IS one
 * of the spawn names. A `$FN($$$ARGS)` pattern would hand every call in every
 * test file to JS first, which is the cost the header of this file is about.
 */
const SPAWN_CALL_MATCHER = {
    rule: {
        kind: "call_expression",
        has: {
            field: "function",
            regex: `^(?:${[...BUN_SPAWN_CALLEES, ...CHILD_PROCESS_CALLEES].map((name) => name.replace(".", "\\.")).join("|")})$`,
        },
    },
};
/** Argument kinds the rule can see through. Anything else may carry an env, so it passes. */
const TRANSPARENT_ARG_KINDS = new Set([
    "string",
    "template_string",
    "array",
    "object",
    "number",
    "true",
    "false",
    "null",
]);

/**
 * Busy-wait guards (2026-09-16 campaign). A `RunLoop.run` with no sources returned at once and
 * spun an app face at 60% for an hour; 48 pipeline workers polling every 250 ms cost 0.9% of a
 * core doing nothing; a 50 ms stat loop was the whole idle cost of `tools watch`; `sleepSync` in
 * `waitFor` froze the event loop for 1055 ms per wait. The three rules below catch those shapes.
 */
const SUB_100MS_INTERVAL_RULE = {
    name: "no-sub-100ms-interval",
    severity: "error" as const,
    message:
        "`setInterval` under 100 ms is a busy poll. Wake on the event instead (fs.watch behind a slow safety " +
        "poll: `watchFileFeed`, `waitForPath`, `FileTailer`), or " +
        "`// lint-rules-ignore: <why this must poll>`.",
};
const INTERVAL_FLOOR_MS = 100;
const INTERVAL_CALL_MATCHER = {
    rule: {
        kind: "call_expression",
        has: { field: "function", regex: "^(?:globalThis\\.|window\\.)?setInterval$" },
    },
};

const SYNC_POLL_LOOP_RULE = {
    name: "no-sync-poll-loop",
    severity: "error" as const,
    message:
        "`sleepSync` inside a loop freezes the event loop for the whole wait (1055 ms stalls measured in " +
        "`waitFor`). Use `await Bun.sleep(...)` in an async loop, wait on the event, or " +
        "`// lint-rules-ignore: <why this process may block>`.",
};
const LOOP_KINDS = ["while_statement", "do_statement", "for_statement", "for_in_statement"];
const SLEEP_SYNC_IN_LOOP_MATCHER = {
    rule: {
        kind: "call_expression",
        has: { field: "function", regex: "^(?:Bun\\.)?sleepSync$" },
        inside: { any: LOOP_KINDS.map((kind) => ({ kind })), stopBy: "end" as const },
    },
};

const SWIFT_WAIT_RULE = {
    name: "swift-wait-without-timeout",
    severity: "error" as const,
    message:
        "A bare `.wait()` blocks forever when the signal never comes (an ax-tool face hung at 60% CPU for an " +
        "hour on exactly this). Use `.wait(timeout:)` and handle `.timedOut`, or " +
        "`// lint-rules-ignore: <why it cannot hang>`.",
};
const SWIFT_BARE_WAIT = /\.wait\(\s*\)/;

const SWIFT_CLICK_COUNT_RULE = {
    name: "swift-current-event-click-count",
    severity: "error" as const,
    message:
        "`NSEvent.clickCount` raises an Objective-C exception for any event that is not a mouse click, and " +
        "`NSApp.currentEvent` inside a button action can be a key or system event. One raise made a whole Genesis " +
        "Markdown window ignore every click (2026-10-23). Use `MouseClick.current` or `MouseClick.count(of:)`, or " +
        "`// lint-rules-ignore: <why the event is always a mouse event>`.",
};
const SWIFT_CURRENT_EVENT_CLICK_COUNT = /currentEvent\s*[?!]?\s*\.clickCount/;

const SWIFT_ENTRY_MACRO_RULE = {
    name: "swift-no-entry-macro",
    severity: "error" as const,
    message:
        "`@Entry` is a SwiftUI macro: its plugin (SwiftUIMacros) ships only with Xcode, so the app stops building on " +
        "a Mac with only the Command Line Tools (#564). Write a `private struct <Name>Key: EnvironmentKey` and a " +
        "computed `EnvironmentValues` property with `get`/`set`, as `Style/MotionEnvironment.swift` does.",
};
const SWIFT_ENTRY_MACRO = /@Entry\b/;

const SWIFT_HAND_JOINED_HOME_RULE = {
    name: "swift-hand-joined-genesis-tools",
    severity: "error" as const,
    message:
        "A `.genesis-tools` path joined by hand ignores `GENESIS_TOOLS_HOME`: a sandboxed hub asked the real hub " +
        "server's socket and drew the real sessions into a picture (2026-11-10). Use `GenesisToolsHome.url(_:)` or " +
        "`GenesisToolsHome.path(_:)` (GenesisKitBase/Paths/GenesisToolsHome.swift).",
};
/**
 * `appendingPathComponent(".genesis-tools…` and a literal that starts at the home (`"/.genesis-tools…` after a `+`,
 * `"~/.genesis-tools…`). The interpolated form (`"\(home)/.genesis-tools/…`) is the roster
 * `roster-swift-hand-built-genesis-tools-path` (scripts/ci/rosters/swift.ts).
 */
const SWIFT_HAND_JOINED_HOME = /appendingPathComponent\(\s*"\.genesis-tools\b|"~?\/\.genesis-tools\b/;
/** The helper itself and the tests, which build expected paths on purpose. */
const SWIFT_HAND_JOINED_HOME_ALLOWED = /(?:^|\/)Tests\/|GenesisToolsHome\.swift$/;

const SWIFT_SUITE_PER_RUN_RULE = {
    name: "swift-suite-name-per-run",
    severity: "error" as const,
    message:
        "A UserDefaults suite whose name changes per run is a file in ~/Library/Preferences for ever, also after " +
        "`removePersistentDomain(forName:)` (1,834 files from one snapshot face, 2026-12-29). Use " +
        "`UserDefaults.scratch(_:)` (GenesisKit Settings/ScratchDefaults.swift).",
};
const SWIFT_SUITE_PER_RUN = /(?:\bsuiteName:\s*|\bsuite(?:Name)?\s*=\s*)"[^"]*\\\(/;

const SWIFT_TEST_TARGET_HOOKS_RULE = {
    name: "swift-test-target-without-hooks",
    severity: "error" as const,
    message:
        "This package has a test target and never links `GenesisKitTestHooks`, so its tests run on the user's own " +
        "~/.genesis-tools, preferences and clipboard (125,000 files in ~/Library/Preferences by 2026-12-29). Add the " +
        "product to the target's dependencies, or `// lint-rules-ignore: <why these tests touch none of them>`.",
};

interface SwiftLineRule {
    rule: { name: string; severity: Severity; message: string };
    pattern: RegExp;
    /** Match the line with comments and strings masked (`maskSwiftNonCode`), not its raw text. */
    codeOnly?: boolean;
    /** Files the rule never applies to. */
    skipFile?: RegExp;
    /** Old call sites the rule lets through while the ratchets are on; this list only shrinks. */
    ratchet?: ReadonlyMap<string, { sites: number }>;
}

const SWIFT_LINE_RULES: SwiftLineRule[] = [
    { rule: SWIFT_WAIT_RULE, pattern: SWIFT_BARE_WAIT },
    { rule: SWIFT_HAND_JOINED_HOME_RULE, pattern: SWIFT_HAND_JOINED_HOME, skipFile: SWIFT_HAND_JOINED_HOME_ALLOWED },
    { rule: SWIFT_CLICK_COUNT_RULE, pattern: SWIFT_CURRENT_EVENT_CLICK_COUNT },
    { rule: SWIFT_ENTRY_MACRO_RULE, pattern: SWIFT_ENTRY_MACRO, codeOnly: true },
    { rule: SWIFT_SUITE_PER_RUN_RULE, pattern: SWIFT_SUITE_PER_RUN, skipFile: /(^|\/)Tests\// },
    {
        rule: SWIFT_PROCESS_TOOL_RULE,
        pattern: SWIFT_PROCESS_TOOL,
        skipFile: /(^|\/)Tests\//,
        ratchet: SWIFT_PROCESS_TOOL_RATCHET,
    },
];

/**
 * Process tools (2026-10-14). The process table, command lines, executables, listening sockets and working
 * directories come from the kernel through `@genesiscz/utils/process` (libproc on macOS), measured at 9.5 ms where
 * `lsof` cost 282 ms of CPU and at 38 ms where `ps` cost 567 ms (fb1a5f6da, d56c55667, 01ad30303). That layer owns
 * the `ps`/`lsof` fallbacks for Linux, Windows and a failed self-check; nothing outside it spawns them.
 */
const PROCESS_TOOL_SPAWN_RULE = {
    name: "no-process-tool-spawn",
    severity: "error" as const,
    message:
        "Spawning ps, lsof or pgrep costs tens to hundreds of ms of CPU per call. Read the kernel through " +
        "`@genesiscz/utils/process` (processes.ts, sockets.ts, cwd.ts), which owns the fallbacks, or " +
        "`// lint-rules-ignore: <why the kernel read does not fit>`.",
};
const PROCESS_TOOLS = new Set(["ps", "lsof", "pgrep"]);
/** The process layer that owns the fallbacks, and the benchmarks that measure the spawn against the kernel read. */
const PROCESS_TOOL_EXEMPT = /^(?:src\/utils\/process\/|scripts\/benchmarks\/)/;
/** Callees whose FIRST argument is the program name, with the arguments in a separate array. */
const PROGRAM_FIRST_CALLEES = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "capture", "captureSync"]);
/** Callees that take one command string, and Bun's shell tag. */
const COMMAND_STRING_CALLEES = new Set(["exec", "execSync", "$"]);
/**
 * Rust-side prefilter: a call whose arguments quote ps, lsof or pgrep anywhere, or a string that is the absolute path
 * of one (`"/bin/ps"`, `"/usr/sbin/lsof"`), which no prose comment can be. `spawnsProcessTool` decides.
 */
const PROCESS_TOOL_CALL_MATCHER = {
    rule: {
        any: [
            {
                kind: "call_expression",
                has: { field: "arguments", regex: "[\"'`]\\s*(?:(?:/usr)?/s?bin/)?(?:ps|lsof|pgrep)[\"'`\\s]" },
            },
            { kind: "string", regex: "^[\"'](?:/usr)?/s?bin/(?:ps|lsof|pgrep)[\"']$" },
        ],
    },
};

function unquote(node: SgNode): string {
    return node.text().slice(1, -1);
}

function isToolString(node: SgNode | null | undefined): boolean {
    return node?.kind() === "string" && PROCESS_TOOLS.has(unquote(node));
}

/** An explicit shell `-c` invocation whose command starts with a process tool. */
function shellRunsProcessTool(program: string, args: SgNode[]): boolean {
    if (!/^(?:.*\/)?(?:sh|bash|zsh|dash|ksh)$/.test(program)) {
        return false;
    }

    for (let index = 0; index + 1 < args.length; index++) {
        const flag = args[index];
        const command = args[index + 1];

        if (flag.kind() === "string" && /^-[a-z]*c[a-z]*$/.test(unquote(flag)) && command.kind() === "string") {
            const executable = unquote(command).trim().split(/\s+/)[0].split("/").pop() ?? "";
            return PROCESS_TOOLS.has(executable);
        }
    }

    return false;
}

/** An argv array that runs a process tool: `["ps", …]`, or behind `env`: `["env", "LC_ALL=C", "ps", …]`. */
function argvRunsProcessTool(array: SgNode, viaEnv = false): boolean {
    const items = array.namedChildren();
    let index = 0;

    if (!viaEnv && items[0]?.kind() === "string" && unquote(items[0]) === "env") {
        viaEnv = true;
        index = 1;
    }

    while (viaEnv && items[index]?.kind() === "string" && unquote(items[index]).includes("=")) {
        index++;
    }

    const program = items[index];
    return (
        isToolString(program) ||
        (program?.kind() === "string" && shellRunsProcessTool(unquote(program), items.slice(index + 1)))
    );
}

function spawnsProcessTool(node: SgNode): boolean {
    // An absolute path to a process tool is only ever there to run it, whatever the call around it.
    if (node.kind() === "string") {
        return true;
    }

    const args = node.field("arguments");

    if (!args) {
        return false;
    }

    const calleeText = node.field("function")?.text() ?? "";
    const callee = calleeText.split(".").pop() ?? "";
    const first = args.kind() === "template_string" ? args : args.namedChildren()[0];

    if (!first) {
        return false;
    }

    // `Bun.which("lsof")` resolves the program a later spawn runs through a variable.
    if (callee === "which") {
        return isToolString(first);
    }

    if (first.kind() === "array") {
        // A method's argv is its own program's (`this.run(["ps", …])` is `docker ps`); Bun.spawn's is the process.
        const spawnsArgv = !calleeText.includes(".") || calleeText.startsWith("Bun.");

        return spawnsArgv && argvRunsProcessTool(first);
    }

    // `Bun.spawn({ cmd: ["ps", …] })`.
    if (first.kind() === "object" && calleeText.startsWith("Bun.")) {
        const cmd = first
            .namedChildren()
            .find((pair) => pair.field("key")?.text() === "cmd")
            ?.field("value");
        return cmd?.kind() === "array" && argvRunsProcessTool(cmd);
    }

    const named = args.kind() === "template_string" ? [] : args.namedChildren();

    // A program name followed by its argv anywhere in the call: `probeRun("listeners", "lsof", [...])`, and through
    // env: `probeRun("processes", "env", ["LC_ALL=C", "ps", …])`.
    for (let index = 0; index + 1 < named.length; index++) {
        const program = named[index];
        const argv = named[index + 1];

        if (program.kind() !== "string" || argv.kind() !== "array") {
            continue;
        }

        if (
            PROCESS_TOOLS.has(unquote(program)) ||
            (unquote(program) === "env" && argvRunsProcessTool(argv, true)) ||
            shellRunsProcessTool(unquote(program), argv.namedChildren())
        ) {
            return true;
        }
    }

    if (first.kind() !== "string" && first.kind() !== "template_string") {
        return false;
    }

    const text = unquote(first);

    if (PROCESS_TOOLS.has(text)) {
        return PROGRAM_FIRST_CALLEES.has(callee);
    }

    return COMMAND_STRING_CALLEES.has(callee) && PROCESS_TOOLS.has(text.trim().split(/\s+/)[0].split("/").pop() ?? "");
}

function recordProcessToolSpawns(nodes: SgNode[], fileOf: (node: SgNode) => string, record: RecordFinding): void {
    // One finding per line: `Bun.which("lsof") ?? "/usr/sbin/lsof"` is one call site, not two.
    const seen = new Set<string>();

    for (const node of nodes) {
        const file = fileOf(node).replace(/\\/g, "/");
        const key = `${file}:${node.range().start.line}`;

        if (!PROCESS_TOOL_EXEMPT.test(file) && !seen.has(key) && spawnsProcessTool(node)) {
            seen.add(key);
            record(node, PROCESS_TOOL_SPAWN_RULE);
        }
    }
}

function parseNumberLiteral(text: string): number | null {
    const value = Number(text.replace(/_/g, ""));

    return Number.isFinite(value) ? value : null;
}

function unwrapToNumberOrIdentifier(
    node: SgNode
): { kind: "number"; value: number } | { kind: "identifier"; name: string } | null {
    let current: SgNode | undefined = node;

    for (let i = 0; i < 4 && current; i++) {
        const kind = current.kind();

        if (kind === "number") {
            const value = parseNumberLiteral(current.text());

            return value === null ? null : { kind: "number", value };
        }

        if (kind === "identifier") {
            return { kind: "identifier", name: current.text() };
        }

        // Computed delays (`60 * 60 * 1000`) are not judged. Walking into the
        // binary expression would treat the first operand as the delay.
        if (kind === "binary_expression" || kind === "call_expression" || kind === "member_expression") {
            return null;
        }

        const next: SgNode | undefined = current.namedChildren()[0];

        if (!next) {
            return null;
        }

        current = next;
    }

    return null;
}

function findNumericBinding(root: SgNode, name: string, depth = 0): number | null {
    if (depth > 4) {
        return null;
    }

    for (const decl of root.findAll({ rule: { kind: "variable_declarator" } })) {
        const boundName =
            decl.field("name")?.text() ??
            decl
                .children()
                .find((child) => child.isNamed())
                ?.text();
        if (boundName !== name) {
            continue;
        }

        const value = decl.field("value") ?? decl.children().filter((child) => child.isNamed())[1];

        if (!value) {
            return null;
        }

        const unwrapped = unwrapToNumberOrIdentifier(value);

        if (!unwrapped) {
            return null;
        }

        if (unwrapped.kind === "number") {
            return unwrapped.value;
        }

        return findNumericBinding(root, unwrapped.name, depth + 1);
    }

    return null;
}

/** Number-literal delay, or an identifier bound to one in this file. Computed delays are not judged. */
function intervalDelayMs(node: SgNode): number | null {
    const args = (node.field("arguments")?.children() ?? []).filter((child) => child.isNamed());
    const delay = args[1];

    if (!delay) {
        return null;
    }

    const unwrapped = unwrapToNumberOrIdentifier(delay);

    if (!unwrapped) {
        return null;
    }

    if (unwrapped.kind === "number") {
        return unwrapped.value;
    }

    return findNumericBinding(intervalAstRoot(node), unwrapped.name);
}

/** `node.getRoot()` is the file SgRoot; `.root()` is the program SgNode that has `findAll`. */
function intervalAstRoot(node: SgNode): SgNode {
    return node.getRoot().root();
}

function intervalViolates(node: SgNode): boolean {
    const delay = intervalDelayMs(node);

    return delay !== null && delay < INTERVAL_FLOOR_MS;
}

type RecordFinding = (node: SgNode, rule: { name: string; severity: Severity; message: string }) => void;

function recordIntervalFindings(nodes: SgNode[], record: RecordFinding): void {
    for (const node of nodes) {
        if (intervalViolates(node)) {
            record(node, SUB_100MS_INTERVAL_RULE);
        }
    }
}

function recordSleepSyncFindings(nodes: SgNode[], record: RecordFinding): void {
    for (const node of nodes) {
        record(node, SYNC_POLL_LOOP_RULE);
    }
}

function recordBusyWaitFindings(root: SgNode, record: RecordFinding): void {
    recordIntervalFindings(root.findAll(INTERVAL_CALL_MATCHER), record);
    recordSleepSyncFindings(root.findAll(SLEEP_SYNC_IN_LOOP_MATCHER), record);
}

interface SwiftLintString {
    end: string;
    hashes: string;
    interpolationDepth: number;
}

/**
 * Blank Swift comments, strings and hash-delimited regexes without moving code's line or column offsets.
 * `keepStrings` leaves string text as it is and blanks only the comments: a Swift roster that reads what a literal
 * says needs it, and a `//` inside a string is still no comment.
 */
export function maskSwiftNonCode(source: string, { keepStrings = false }: { keepStrings?: boolean } = {}): string {
    const masked = source.split("");
    let index = 0;
    let blockDepth = 0;
    let regexEnd = "";
    const strings: SwiftLintString[] = [];

    const blank = (end: number) => {
        while (index < end) {
            if (source[index] !== "\n" && source[index] !== "\r") {
                masked[index] = " ";
            }

            index++;
        }
    };
    /** A string's own characters: blanked, or stepped over when strings are kept. */
    const literal = (end: number) => {
        if (keepStrings) {
            index = end;
        } else {
            blank(end);
        }
    };

    while (index < source.length) {
        const string = strings.at(-1);

        if (blockDepth > 0) {
            if (source.startsWith("/*", index)) {
                blockDepth++;
                blank(index + 2);
            } else if (source.startsWith("*/", index)) {
                blockDepth--;
                blank(index + 2);
            } else {
                blank(index + 1);
            }
        } else if (regexEnd) {
            if (source[index] === "\\") {
                blank(Math.min(index + 2, source.length));
            } else if (source.startsWith(regexEnd, index)) {
                blank(index + regexEnd.length);
                regexEnd = "";
            } else {
                blank(index + 1);
            }
        } else if (string?.interpolationDepth === 0) {
            if (source.startsWith(string.end, index)) {
                literal(index + string.end.length);
                strings.pop();
            } else if (source.startsWith(`\\${string.hashes}(`, index)) {
                literal(index + string.hashes.length + 2);
                string.interpolationDepth = 1;
            } else if (source.startsWith(`\\${string.hashes}`, index)) {
                literal(Math.min(index + string.hashes.length + 2, source.length));
            } else {
                literal(index + 1);
            }
        } else if (source.startsWith("//", index)) {
            const newline = source.indexOf("\n", index);
            blank(newline === -1 ? source.length : newline);
        } else if (source.startsWith("/*", index)) {
            blockDepth = 1;
            blank(index + 2);
        } else if (source[index] === '"' || source[index] === "#") {
            const regexOpening = /^(#+)\//.exec(source.slice(index));
            const opening = /^(#*)("{3}|")/.exec(source.slice(index));

            if (regexOpening) {
                regexEnd = `/${regexOpening[1]}`;
                blank(index + regexOpening[0].length);
            } else if (opening) {
                strings.push({ end: opening[2] + opening[1], hashes: opening[1], interpolationDepth: 0 });
                literal(index + opening[0].length);
            } else {
                index++;
            }
        } else if (string && source[index] === "(") {
            string.interpolationDepth++;
            index++;
        } else if (string && source[index] === ")") {
            string.interpolationDepth--;
            literal(index + 1);
        } else {
            index++;
        }
    }

    return masked.join("");
}

/**
 * The test targets of a `Package.swift` that do not link the hooks. A target's dependencies are its own list or the
 * constant that it names (`dependencies: testDependencies`), up to the next declaration.
 */
function checkSwiftTestTargets(file: string, source: string, lines: string[]): Finding[] {
    if (!/(^|\/)Package\.swift$/.test(file)) {
        return [];
    }

    const code = maskSwiftNonCode(source, { keepStrings: true });
    const findings: Finding[] = [];

    for (const { index } of code.matchAll(/\.testTarget\(/g)) {
        const target = code.slice(index, closingParen(code, index));
        const list = /\bdependencies:\s*([A-Za-z_]\w*)/.exec(target)?.[1];
        const declared = list ? code.search(new RegExp(`\\blet ${list}\\b`)) : -1;
        const next = code.indexOf("\nlet ", declared + 1);
        const named = declared === -1 ? "" : code.slice(declared, next === -1 ? undefined : next);
        const line = code.slice(0, index).split("\n").length;

        if (`${target}${named}`.includes('"GenesisKitTestHooks"') || isSuppressed(lines, line)) {
            continue;
        }

        const { name, severity, message } = SWIFT_TEST_TARGET_HOOKS_RULE;
        const text = (lines[line - 1] ?? "").trim().slice(0, 120);
        findings.push({
            file,
            line,
            column: index - code.lastIndexOf("\n", index),
            rule: name,
            severity,
            message,
            text,
        });
    }

    return findings;
}

/** The offset after the parenthesis that closes the first one at or after `from`. */
function closingParen(code: string, from: number): number {
    let depth = 0;

    for (let index = code.indexOf("(", from); index < code.length; index++) {
        depth += code[index] === "(" ? 1 : code[index] === ")" ? -1 : 0;

        if (depth === 0) {
            return index + 1;
        }
    }

    return code.length;
}

/**
 * Swift has no grammar in the ast-grep napi package, so its rules are line regexes, plus the brace-balanced
 * struct and chain rules of swift-lint-rules.ts.
 */
export function checkSwiftSource(
    file: string,
    source: string,
    { ratchets = true }: { ratchets?: boolean } = {}
): Finding[] {
    const lines = source.split("\n");
    const codeLines = maskSwiftNonCode(source).split("\n");
    const findings: Finding[] = [
        ...checkSwiftStructRules(file, lines, codeLines, isSuppressed),
        ...checkSwiftRowRules(file, lines, codeLines, isSuppressed, ratchets),
        ...checkSwiftTestTargets(file, source, lines),
    ];
    const lineRules = SWIFT_LINE_RULES.filter(({ skipFile }) => !skipFile?.test(file));
    /** Per rule, the launches of a ratcheted file the ratchet still lets through: the first `sites` ones. */
    const ratchetLeft = new Map<SwiftLineRule, number>();

    for (const lineRule of lineRules) {
        const allowed = ratchets ? lineRule.ratchet?.get(file) : undefined;

        if (allowed) {
            ratchetLeft.set(lineRule, allowed.sites);
        }
    }

    for (const [index, text] of lines.entries()) {
        if (/^\s*\/\//.test(text) || isSuppressed(lines, index + 1)) {
            continue;
        }

        for (const lineRule of lineRules) {
            const { rule, pattern, codeOnly } = lineRule;
            const column = (codeOnly ? codeLines[index] : text).search(pattern);

            if (column === -1) {
                continue;
            }

            const left = ratchetLeft.get(lineRule);

            if (left !== undefined && left > 0) {
                ratchetLeft.set(lineRule, left - 1);
                continue;
            }

            findings.push({
                file,
                line: index + 1,
                column: column + 1,
                rule: rule.name,
                severity: rule.severity,
                message: rule.message,
                text: text.trim().slice(0, 120),
            });
        }
    }

    const rosters = activeSwiftRosters.filter((roster) => swiftRosterApplies(roster, file));

    if (rosters.length > 0) {
        const withStrings = maskSwiftNonCode(source, { keepStrings: true }).split("\n");

        for (const roster of rosters) {
            for (const hit of swiftRosterLines(roster, { code: codeLines, withStrings }, (line) =>
                isSuppressed(lines, line)
            )) {
                findings.push({
                    file,
                    line: hit.line,
                    column: hit.column,
                    rule: roster.name,
                    severity: "error",
                    message: `${roster.message} (Roster ${roster.candidate}: scripts/ci/rosters/swift.ts; after removing a match, run bun scripts/ci/rosters/generate.ts.)`,
                    text: (lines[hit.line - 1] ?? "").trim().slice(0, 120),
                });
            }
        }
    }

    return findings;
}

/** Test files: the literal rules stay OFF here (see pluginsDisabledFor); the spawn rule runs ONLY here. */
export function isTestFile(file: string): boolean {
    return /\.test\.tsx?$/.test(file) || /(^|\/)__tests__\//.test(file);
}

/**
 * True when the call's arguments visibly or possibly carry an `env`: an object
 * literal with an `env` property (pair or shorthand) or a spread, or any argument
 * past the first that the rule cannot see into (a variable, a call, a member).
 * The first argument is the command and never counts as options.
 */
function spawnArgsCarryEnv(args: SgNode[]): boolean {
    return args.some((arg, index) => {
        const kind = arg.kind();

        if (kind === "object") {
            return arg.children().some((child) => {
                const childKind = child.kind();

                if (childKind === "pair") {
                    return child.field("key")?.text() === "env";
                }

                return (
                    (childKind === "shorthand_property_identifier" && child.text() === "env") ||
                    childKind === "spread_element"
                );
            });
        }

        return index > 0 && !TRANSPARENT_ARG_KINDS.has(String(kind));
    });
}

/**
 * Classify one call_expression the matcher let through. Returns whether it
 * violates, and whether that verdict still depends on the file importing
 * child_process (a bare `spawn(...)` can be anything until the import says otherwise).
 */
function spawnCallVerdict(node: SgNode): { violates: boolean; needsChildProcessImport: boolean } {
    const callee = node.field("function")?.text() ?? "";
    const isBun = BUN_SPAWN_CALLEES.has(callee);
    const isBare = CHILD_PROCESS_CALLEES.has(callee);

    if (!isBun && !isBare) {
        return { violates: false, needsChildProcessImport: false };
    }

    // The `arguments` node's named children are the arguments; the parens and commas are anonymous.
    const args = (node.field("arguments")?.children() ?? []).filter((child) => child.isNamed());

    return { violates: !spawnArgsCarryEnv(args), needsChildProcessImport: isBare };
}

export function langFor(file: string): Lang | null {
    if (file.endsWith(".tsx") || file.endsWith(".jsx")) {
        return Lang.Tsx;
    }

    if (file.endsWith(".ts") || file.endsWith(".mts") || file.endsWith(".cts")) {
        return Lang.TypeScript;
    }

    if (file.endsWith(".js") || file.endsWith(".mjs") || file.endsWith(".cjs")) {
        return Lang.JavaScript;
    }

    return null;
}

/** The files ast-grep can parse, one list per grammar; a file `langFor` cannot place is left out. */
export function groupByLang(files: Iterable<string>): Map<Lang, string[]> {
    const byLang = new Map<Lang, string[]>();

    for (const file of files) {
        const lang = langFor(file);

        if (lang === null) {
            continue;
        }

        const bucket = byLang.get(lang);

        if (bucket) {
            bucket.push(file);
        } else {
            byLang.set(lang, [file]);
        }
    }

    return byLang;
}

/**
 * Suppression: `// lint-rules-ignore: reason` on the line above, or trailing on
 * the same line.
 *
 * NOT `biome-ignore lint/plugin`, which is what the GritQL rules used. Once the
 * plugins are gone biome owns no `lint/plugin` rule, so every one of those
 * comments becomes a `suppressions/unused` error — biome reports a suppression
 * that suppresses nothing. This marker lives outside biome's namespace, so the
 * two never argue about it.
 */
const SUPPRESSION = /lint-rules-ignore\b/;

export function isSuppressed(lines: string[], lineNumber: number): boolean {
    return SUPPRESSION.test(lines[lineNumber - 1] ?? "") || SUPPRESSION.test(lines[lineNumber - 2] ?? "");
}

/**
 * biome.json turns plugins OFF for these via an override (`"plugins": []`), so
 * the GritQL rules never ran on them. Honour that, or the replacement condemns
 * hundreds of lines the originals deliberately allowed — test files legitimately
 * hardcode `/tmp` paths and call prompt backends directly.
 */
export function pluginsDisabledFor(file: string): boolean {
    return /\.test\.tsx?$/.test(file) || /(^|\/)__tests__\//.test(file) || /\.data\.ts$/.test(file);
}

/**
 * `ratchets: false` reports a file a ratchet still lets through: the test that keeps each ratchet list honest asks it
 * whether a listed file still offends.
 */
export function checkSource(file: string, source: string, { ratchets = true }: { ratchets?: boolean } = {}): Finding[] {
    if (file.endsWith(".swift")) {
        return checkSwiftSource(file, source, { ratchets });
    }

    const lang = langFor(file);

    if (lang === null) {
        return [];
    }

    const testFile = isTestFile(file);

    if (pluginsDisabledFor(file) && !testFile) {
        return [];
    }

    const root = parse(lang, source).root();
    const lines = source.split("\n");
    const findings: Finding[] = [];

    const record = (node: SgNode, rule: { name: string; severity: Severity; message: string }): void => {
        const { line, column } = node.range().start;
        const lineNumber = line + 1;

        if (isSuppressed(lines, lineNumber)) {
            return;
        }

        findings.push({
            file,
            line: lineNumber,
            column: column + 1,
            rule: rule.name,
            severity: rule.severity,
            message: rule.message,
            text: node.text().split("\n")[0].slice(0, 120),
        });
    };

    if (testFile) {
        // Test files get two rules: a spawn needs an env, and no raw clack import. The literal rules stay off for them.
        const importsChildProcess = CHILD_PROCESS_IMPORT.test(source);

        for (const node of root.findAll(SPAWN_CALL_MATCHER)) {
            const verdict = spawnCallVerdict(node);

            if (verdict.violates && (!verdict.needsChildProcessImport || importsChildProcess)) {
                record(node, SPAWN_ENV_RULE);
            }
        }

        if (RAW_CLACK_IMPORT_RULE.matcher && ruleApplies(RAW_CLACK_IMPORT_RULE, file, ratchets)) {
            for (const node of root.findAll(RAW_CLACK_IMPORT_RULE.matcher)) {
                if (RAW_CLACK_IMPORT_RULE.test(node.text(), node, file)) {
                    record(node, RAW_CLACK_IMPORT_RULE);
                }
            }
        }

        return findings;
    }

    // ONE walk for every literal rule. The GritQL version paid for a separate
    // whole-tree match per rule, which is most of why it cost 9 seconds.
    for (const node of root.findAll({ rule: { any: LITERAL_KINDS.map((kind) => ({ kind })) } })) {
        const text = node.text();

        for (const rule of RULES) {
            if (!rule.matcher && ruleApplies(rule, file, ratchets) && rule.test(text, node, file)) {
                record(node, rule);
            }
        }
    }

    for (const rule of RULES) {
        if (!rule.matcher || !ruleApplies(rule, file, ratchets)) {
            continue;
        }

        for (const node of root.findAll(rule.matcher)) {
            if (rule.test(node.text(), node, file)) {
                record(node, rule);
            }
        }
    }

    recordBusyWaitFindings(root, record);
    recordProcessToolSpawns(root.findAll(PROCESS_TOOL_CALL_MATCHER), () => file, record);

    recordHandJoinedStorage(root.findAll({ rule: { pattern: "$FN($$$ARGS)" } }), () => file, record);

    for (const node of root.findAll({ rule: { pattern: "$OBJ.$METHOD($$$ARGS)" } })) {
        const object = node.getMatch("OBJ")?.text();
        const method = node.getMatch("METHOD")?.text();

        if (object && method && PROMPT_BACKENDS.has(object) && PROMPT_METHODS.has(method)) {
            record(node, PROMPT_BACKEND_RULE);
            continue;
        }

        // `mock.module(...)` is a member call too, so it rides the same walk.
        if (object === "mock" && method === "module") {
            const specifier = node.getMultipleMatches("ARGS")[0]?.text();

            if (specifier && MOCKED_PROMPT_MODULE.test(specifier)) {
                record(node, MOCK_MODULE_RULE);
            }
        }
    }

    return ratchets ? withinCountRatchets(findings) : findings;
}

/**
 * The entries of ratchet lists whose file no longer breaks the rule the list belongs to (migrated, deleted or renamed),
 * as `rule: file`. A ratchet may only shrink, so a stale entry must leave the list: it would let the file offend again
 * unseen. `sourceOf` reads a listed file; a file it cannot read counts as stale.
 */
export function staleRatchetEntries(
    lists: readonly (readonly [rule: string, entries: ReadonlySet<string>])[],
    sourceOf: (file: string) => string | undefined
): string[] {
    const offending = new Map<string, Set<string>>();
    const stale: string[] = [];

    for (const [rule, entries] of lists) {
        for (const file of entries) {
            if (!offending.has(file)) {
                const source = sourceOf(file);
                offending.set(
                    file,
                    new Set(
                        source === undefined
                            ? []
                            : checkSource(file, source, { ratchets: false }).map((finding) => finding.rule)
                    )
                );
            }

            if (!offending.get(file)?.has(rule)) {
                stale.push(`${rule}: ${file}`);
            }
        }
    }

    return stale;
}

/**
 * The files a count ratchet lists with more than they have: each gets one finding, so the count is lowered in the change
 * that removed a call (a count only goes down, and a stale one would let a new call in unseen). `scanned` is the file
 * set the run looked at; a listed file outside it is judged only when it no longer exists.
 */
export function countRatchetShortfalls(
    findings: Finding[],
    scanned: ReadonlySet<string>,
    counts: ReadonlyMap<string, ReadonlyMap<string, number>> = COUNT_RATCHETS
): Finding[] {
    const found = new Map<string, number>();

    for (const finding of findings) {
        const key = `${finding.rule}\0${finding.file}`;
        found.set(key, (found.get(key) ?? 0) + 1);
    }

    const shortfalls: Finding[] = [];

    for (const [rule, entries] of counts) {
        for (const [file, allowed] of entries) {
            if (!scanned.has(file) && existsSync(file)) {
                continue;
            }

            const actual = found.get(`${rule}\0${file}`) ?? 0;

            if (actual < allowed) {
                shortfalls.push({
                    file,
                    line: 1,
                    column: 1,
                    rule,
                    severity: "error",
                    message: `The ratchet allows ${allowed} findings of ${rule} here and the file has ${actual}: lower its count to ${actual}.`,
                    text: "",
                });
            }
        }
    }

    return shortfalls;
}

/** The per-file counts of every rule that has them, by rule name. */
const COUNT_RATCHETS: ReadonlyMap<string, ReadonlyMap<string, number>> = new Map([
    ...RULES.flatMap((rule) => (rule.allowedCounts ? [[rule.name, rule.allowedCounts] as const] : [])),
    // The Swift rosters are line rules of `checkSwiftSource`, not `RULES`; their counts come from the same manifest.
    ...activeSwiftRosters.map((roster) => [roster.name, rosterCounts(ROSTERS, roster.name)] as const),
]);

/**
 * Drops the findings a per-file count still allows. A file over its count keeps every finding, each saying the
 * count, because any of them can be the new one.
 */
export function withinCountRatchets(
    findings: Finding[],
    counts: ReadonlyMap<string, ReadonlyMap<string, number>> = COUNT_RATCHETS
): Finding[] {
    const perFile = new Map<string, number>();

    for (const finding of findings) {
        const key = `${finding.rule}\0${finding.file}`;
        perFile.set(key, (perFile.get(key) ?? 0) + 1);
    }

    return findings.flatMap((finding) => {
        const allowed = counts.get(finding.rule)?.get(finding.file);

        if (allowed === undefined) {
            return [finding];
        }

        const found = perFile.get(`${finding.rule}\0${finding.file}`) ?? 0;

        if (found <= allowed) {
            return [];
        }

        return [{ ...finding, message: `${finding.message} (${found} in this file; the ratchet allows ${allowed}.)` }];
    });
}

/**
 * The file set Biome itself lints, read from `files.includes` in biome.json so
 * the two cannot drift. `git ls-files` supplies the candidates, which also
 * keeps ignored and untracked files out.
 */
/**
 * Restrict to files changed against `base`.
 *
 * Source rules are per-file and syntactic. Changes to a rule or an exemption
 * list rescan the whole tree because they can expose unchanged offenders.
 * Established exemption lists are also compared with the base before scoping.
 */
const RATCHET_INPUTS = [
    "scripts/ci/app-check-ratchet.ts",
    "scripts/ci/agent-context-ratchet.ts",
    "scripts/ci/exec-deadline-ratchet.ts",
    "scripts/ci/harness-ratchet.ts",
    "scripts/ci/model-facts-ratchet.ts",
    "scripts/ci/native-home-ratchet.ts",
    "scripts/ci/proxy-provider-ratchet.ts",
    // Its growth check stays on with --no-rosters: comparing two manifests is cheap, and only the roster scan is deferred.
    "scripts/ci/rosters/rosters.json",
    "scripts/ci/tool-command-ratchet.ts",
    "scripts/ci/transcript-format-ratchet.ts",
];

/** The named entries of an array literal, comments left out. */
function arrayEntries(array: SgNode): SgNode[] {
    return array.children().filter((child) => child.isNamed() && child.kind() !== "comment");
}

/**
 * Read data, never execute a historical module. A list is `new Set([...paths])` (a file only leaves) or
 * `new Map([[path, count], ...])` (a count only goes down). A no-argument constructor is an empty list;
 * null stands for "listed" in a Set. Any other shape fails closed.
 */
function ratchetLists(source: string): Map<string, Map<string, number | null>> {
    const root = parse(Lang.TypeScript, source).root();
    const lists = new Map<string, Map<string, number | null>>();

    for (const node of root.findAll({ rule: { kind: "variable_declarator" } })) {
        const name = node.field("name")?.text() ?? "";

        if (!name.endsWith("_RATCHET")) {
            continue;
        }

        const value = node.field("value");
        const args =
            value
                ?.field("arguments")
                ?.children()
                .filter((child) => child.isNamed() && child.kind() !== "comment") ?? [];
        const array = args[0];
        const collection = value?.field("constructor")?.text();

        if (value?.kind() !== "new_expression" || (collection !== "Set" && collection !== "Map")) {
            throw new Error(`lint-rules: ${name} must be a literal new Set([...]) or new Map([...])`);
        }

        if (args.length === 0) {
            lists.set(name, new Map());
            continue;
        }

        if (args.length !== 1 || array?.kind() !== "array") {
            throw new Error(`lint-rules: ${name} must be a literal new Set([...]) or new Map([...])`);
        }

        if (collection === "Set") {
            const entries = arrayEntries(array);

            if (entries.some((entry) => entry.kind() !== "string")) {
                throw new Error(`lint-rules: ${name} must contain only literal paths`);
            }

            lists.set(name, new Map(entries.map((entry) => [unquote(entry), null])));
            continue;
        }

        const counts = new Map<string, number | null>();

        for (const entry of arrayEntries(array)) {
            const pair = entry.kind() === "array" ? arrayEntries(entry) : [];

            if (pair.length !== 2 || pair[0].kind() !== "string" || pair[1].kind() !== "number") {
                throw new Error(`lint-rules: ${name} must contain only literal [path, count] pairs`);
            }

            counts.set(unquote(pair[0]), Number(pair[1].text()));
        }

        lists.set(name, counts);
    }

    return lists;
}

/**
 * A list's first introduction establishes its baseline; an established list may only lose entries, and a count may
 * only go down.
 */
export function ratchetAdditions(baseSource: string, headSource: string): string[] {
    const base = ratchetLists(baseSource);
    const additions: string[] = [];

    for (const [name, entries] of ratchetLists(headSource)) {
        const previous = base.get(name);

        if (!previous) {
            continue;
        }

        for (const [file, count] of entries) {
            const before = previous.get(file);

            if (!previous.has(file)) {
                additions.push(`${name}: ${file}`);
            } else if (count !== null && typeof before === "number" && count > before) {
                additions.push(`${name}: ${file} (${before} → ${count})`);
            }
        }
    }

    return additions;
}

/** The current copy of each changed ratchet list: on disk, or in `tip` (`--tip`) when that is what is pushed. */
function checkRatchetGrowth({
    from,
    cwd,
    changed,
    tip,
}: {
    from: string;
    cwd: string;
    changed: ReadonlySet<string>;
    tip?: string;
}): void {
    const inputs = RATCHET_INPUTS.filter((file) => changed.has(file));

    if (inputs.length === 0) {
        return;
    }

    const listed = spawnWithDeadline(["git", "ls-tree", "--name-only", from, "--", ...inputs], { cwd });

    if (listed.exitCode !== 0) {
        throw new Error(`lint-rules: cannot read ratchet baseline: ${listed.stderr.toString()}`);
    }

    const show = (commit: string, file: string): string => {
        const shown = spawnWithDeadline(["git", "show", "--no-textconv", "--no-ext-diff", `${commit}:${file}`], {
            cwd,
        });

        if (shown.exitCode !== 0) {
            throw new Error(`lint-rules: cannot read ${commit}:${file}: ${shown.stderr.toString()}`);
        }

        return shown.stdout.toString();
    };
    const inTip = tip === undefined ? undefined : new Set(filesAt({ commit: tip, paths: inputs, cwd }));
    const readCurrent = (file: string): string | undefined => {
        if (tip === undefined) {
            return existsSync(join(cwd, file)) ? readFileSync(join(cwd, file), "utf8") : undefined;
        }

        return inTip?.has(file) ? show(tip, file) : undefined;
    };

    for (const file of listed.stdout.toString().trim().split("\n").filter(Boolean)) {
        const current = readCurrent(file);

        if (current === undefined) {
            continue;
        }

        const previous = show(from, file);
        const additions = file.endsWith("rosters.json")
            ? rosterGrowth(parseRosters(previous), parseRosters(current))
            : ratchetAdditions(previous, current);

        if (additions.length > 0) {
            throw new Error(`lint-rules: ratchet lists may only shrink (${file})\n${additions.join("\n")}`);
        }
    }
}

/**
 * `workingTree` compares the base with the files on disk (staged and unstaged edits of tracked files), not with HEAD:
 * a local run lints what an agent is about to commit, and the pre-push hook and CI keep comparing commits. `tip` (the
 * pre-push hook's pushed commit) ends the range there instead of at HEAD, and reads the ratchet lists from it.
 */
export function changedFiles(
    base: string,
    { cwd = process.cwd(), workingTree = false, tip }: { cwd?: string; workingTree?: boolean; tip?: string } = {}
): Set<string> | null {
    const head = tip ?? "HEAD";
    // Prefer the merge base, but fall back to diffing the ref directly. CI
    // checks out at depth 1 and fetches only the PR's base commit, so there is
    // no shared history for `merge-base` to walk — and GitHub's
    // `pull_request.base.sha` already IS the merge base.
    const merged = spawnWithDeadline(["git", "merge-base", base, head], { cwd });
    const from = merged.exitCode === 0 ? merged.stdout.toString().trim() : base;
    const diff = spawnWithDeadline(
        [
            "git",
            "diff",
            "--no-textconv",
            "--no-ext-diff",
            "--name-only",
            "-z",
            from,
            ...(workingTree && !tip ? [] : [head]),
        ],
        {
            cwd,
        }
    );

    if (diff.exitCode !== 0) {
        // Every failure degrades to a full scan. A changed-file optimisation
        // that silently checks NOTHING is worse than a slow one.
        console.warn(`lint-rules: cannot diff against ${base}; scanning everything`);
        return null;
    }

    const changed = new Set(diff.stdout.toString().split("\0").filter(Boolean));
    checkRatchetGrowth({ from, cwd, changed, tip });

    // Automatic checks review changed source. A manual audit still expands a rule edit to all existing files.
    if (includeRosters && [...changed].some(isRuleInput)) {
        return null;
    }

    return changed;
}

/** The files a rule is made of, besides the ratchet lists: a change to one can expose an unchanged offender. */
const RULE_INPUTS = new Set([
    "biome.json",
    "scripts/ci/lint-rules.ts",
    "scripts/ci/lint-changed.sh",
    "scripts/ci/local-check-slot.ts",
    "scripts/ci/harness-guard.ts",
    "scripts/ci/harness-guard-allowlist.ts",
    "scripts/ci/spawn-deadline.ts",
    "scripts/ci/swift-lint-rules.ts",
    "scripts/ci/swift-row-ratchet.ts",
    "src/utils/agent/identity/terminals.ts",
    ...RATCHET_INPUTS,
]);

/** A roster's matcher, owner and helpers: a tightened matcher or a narrower `allowedIn` reaches files nobody changed. */
const ROSTER_RULE_INPUT = /^scripts\/ci\/rosters\/(?:index\.ts|define\.ts|swift\.ts|[^/]+\.definition\.ts)$/;

/** Whether a change to `file` must rescan the whole tree. */
export function isRuleInput(file: string): boolean {
    return RULE_INPUTS.has(file) || (includeRosters && ROSTER_RULE_INPUT.test(file));
}

/** The extensions `langFor` and the Swift checks read: a tracked file with another one is never linted. */
const LINTED_EXTENSIONS = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "swift"];
const LINTED_FILE = new RegExp(`\\.(?:${LINTED_EXTENSIONS.join("|")})$`);

/** The value after a flag of this run, such as `--tip <commit>`. */
function flagValue(flag: string): string | undefined {
    const index = process.argv.indexOf(flag);
    return index === -1 ? undefined : process.argv[index + 1];
}

/** The files of `paths` (every file when empty) that `commit` holds. */
function filesAt({ commit, paths = [], cwd }: { commit: string; paths?: string[]; cwd?: string }): string[] {
    const listed = spawnWithDeadline(["git", "ls-tree", "-r", "-z", "--name-only", commit, "--", ...paths], { cwd });

    if (listed.exitCode !== 0) {
        throw new Error(`lint-rules: cannot list the files of ${commit}: ${listed.stderr.toString().trim()}`);
    }

    return listed.stdout.toString().split("\0").filter(Boolean);
}

export async function targetFiles(): Promise<string[]> {
    const tip = flagValue("--tip");
    const config = SafeJSON.parse(await Bun.file("biome.json").text()) as {
        files?: { includes?: string[] };
    };
    const excludes = (config.files?.includes ?? [])
        .filter((pattern) => pattern.startsWith("!"))
        .map((pattern) =>
            pattern
                .slice(1)
                .replace(/\/?\*\*$/, "")
                .replace(/\/$/, "")
        );

    // Must match every extension `langFor` can parse, or a tracked file with one
    // of the missing ones silently bypasses all six rules.
    const listed = spawnWithDeadline([
        "git",
        "ls-files",
        "-z",
        ...LINTED_EXTENSIONS.map((extension) => `*.${extension}`),
    ]);

    // A failed listing prints nothing on stdout: read as "no files", it passes every rule and lets the roster
    // generator drop every count.
    if (listed.exitCode !== 0) {
        throw new Error(`lint-rules: git ls-files exited ${listed.exitCode}: ${listed.stderr.toString().trim()}`);
    }

    // `git ls-files` lists the index, so a file deleted on disk but not staged is still there; nothing can read it.
    // With `--tip` the pushed commit's tree is the list: `findIn` reads a file the disk lacks from the commit.
    const files =
        tip === undefined
            ? listed.stdout
                  .toString()
                  .split("\0")
                  .filter((file) => file && existsSync(file))
            : filesAt({ commit: tip }).filter((file) => LINTED_FILE.test(file));

    const included = files.filter(
        (file) => !excludes.some((prefix) => file === prefix || file.startsWith(`${prefix}/`))
    );

    const changedIndex = process.argv.indexOf("--changed");

    if (changedIndex === -1) {
        const ratchetIndex = process.argv.indexOf("--ratchet-base");

        // A full audit lints every file and still refuses a ratchet list or roster allowance that grew against the
        // base, as a changed-files run does (`changedFiles` throws on growth).
        if (ratchetIndex !== -1) {
            changedFiles(process.argv[ratchetIndex + 1] ?? "origin/master", { workingTree: tip === undefined, tip });
        }

        return included;
    }

    const changed = changedFiles(process.argv[changedIndex + 1] ?? "origin/master", {
        workingTree: process.argv.includes("--working-tree"),
        tip,
    });

    return changed === null ? included : included.filter((file) => changed.has(file));
}

function render(finding: Finding): string {
    const where = `${finding.file}:${finding.line}:${finding.column}`;
    return `${finding.severity === "error" ? "✖" : "▲"} ${where} ${finding.rule}\n    ${finding.message}\n    ${finding.text}`;
}

/**
 * Scan the whole file set through `findInFiles`, which parses and matches in
 * Rust worker threads.
 *
 * Reading and parsing each file from JS instead cost 3.1s locally and about 26s
 * on the 4-core CI runner, which was most of that step's budget. This does the
 * same work in ~0.4s because none of it happens on this thread. Only the files
 * that actually matched get read back here, and only to check for a suppression
 * comment.
 */
/** Every `no-process-tool-spawn` finding in `files`: the live list of call sites. */
/**
 * The process-tool rule alone. Only its pass runs: every pass parses each file again, and all of them took 13.5 s of
 * a 20 s test timeout on the CI runner (2026-10-15), where this one pass is a sixth of the work.
 */
export async function scanProcessToolSpawns(files: string[]): Promise<Finding[]> {
    return (await scanAll(files, { processToolOnly: true })).filter(
        (finding) => finding.rule === PROCESS_TOOL_SPAWN_RULE.name
    );
}

async function scanAll(files: string[], options: { processToolOnly?: boolean } = {}): Promise<Finding[]> {
    const kept = await findIn(files, options);

    if (options.processToolOnly) {
        return withinCountRatchets(kept);
    }

    return [...withinCountRatchets(kept), ...countRatchetShortfalls(kept, new Set(files))];
}

/** The findings in `files`, read from the current folder, suppressions applied; the count ratchets are the caller's. */
async function findIn(files: string[], options: { processToolOnly?: boolean } = {}): Promise<Finding[]> {
    const testsByLang = groupByLang(files.filter(isTestFile));
    const byLang = groupByLang(files.filter((file) => !isTestFile(file) && !pluginsDisabledFor(file)));

    // Suppression is deliberately NOT applied here: it needs the source lines,
    // and reading every file back would put the cost straight back. Only the
    // files that matched get read, once, at the end.
    const unfiltered: Finding[] = [];
    /** Bare `spawn(...)` findings that still need the file's imports to confirm they are child_process calls. */
    const needsImportCheck = new Set<Finding>();

    const push = (node: SgNode, rule: { name: string; severity: Severity; message: string }): Finding => {
        const { line, column } = node.range().start;
        const finding: Finding = {
            file: node.getRoot().filename(),
            line: line + 1,
            column: column + 1,
            rule: rule.name,
            severity: rule.severity,
            message: rule.message,
            text: node.text().split("\n")[0].slice(0, 120),
        };
        unfiltered.push(finding);
        return finding;
    };

    const guard = (handle: (nodes: SgNode[]) => void) => (err: Error | null, nodes: SgNode[]) => {
        if (err) {
            throw err;
        }

        handle(nodes);
    };

    for (const [lang, paths] of byLang) {
        const processToolPass = () =>
            findInFiles(
                lang,
                { paths, matcher: PROCESS_TOOL_CALL_MATCHER },
                guard((nodes) => {
                    recordProcessToolSpawns(nodes, (node) => node.getRoot().filename(), push);
                })
            );

        if (options.processToolOnly) {
            await processToolPass();
            continue;
        }

        // One pass at a time, with a full collection after each: a matched node keeps its file's native tree alive,
        // and the collector does not count that memory, so nothing was freed. All passes at once peaked at 18.5 GB
        // on 10,650 files, and several runs at once swapped the Mac (2026-11-12); this way the peak is 2.8 GB.
        const passes: Array<() => Promise<number>> = [
            () =>
                findInFiles(
                    lang,
                    { paths, matcher: { rule: { any: LITERAL_KINDS.map((kind) => ({ kind })) } } },
                    guard((nodes) => {
                        for (const node of nodes) {
                            const text = node.text();
                            const file = node.getRoot().filename();

                            for (const rule of RULES) {
                                if (!rule.matcher && ruleApplies(rule, file) && rule.test(text, node, file)) {
                                    push(node, rule);
                                }
                            }
                        }
                    })
                ),
            ...RULES.flatMap((rule) => {
                const matcher = rule.matcher;
                const scoped = paths.filter((path) => ruleApplies(rule, path));

                if (!matcher || scoped.length === 0) {
                    return [];
                }

                return [
                    () =>
                        findInFiles(
                            lang,
                            { paths: scoped, matcher },
                            guard((nodes) => {
                                for (const node of nodes) {
                                    if (rule.test(node.text(), node, node.getRoot().filename())) {
                                        push(node, rule);
                                    }
                                }
                            })
                        ),
                ];
            }),
            () =>
                findInFiles(
                    lang,
                    { paths, matcher: INTERVAL_CALL_MATCHER },
                    guard((nodes) => {
                        recordIntervalFindings(nodes, push);
                    })
                ),
            () =>
                findInFiles(
                    lang,
                    { paths, matcher: SLEEP_SYNC_IN_LOOP_MATCHER },
                    guard((nodes) => {
                        recordSleepSyncFindings(nodes, push);
                    })
                ),
            processToolPass,
            () =>
                findInFiles(
                    lang,
                    { paths, matcher: { rule: { pattern: "$FN($$$ARGS)" } } },
                    guard((nodes) => {
                        recordHandJoinedStorage(nodes, (node) => node.getRoot().filename(), push);
                    })
                ),
            () =>
                findInFiles(
                    lang,
                    { paths, matcher: { rule: { pattern: "$OBJ.$METHOD($$$ARGS)" } } },
                    guard((nodes) => {
                        for (const node of nodes) {
                            const object = node.getMatch("OBJ")?.text();
                            const method = node.getMatch("METHOD")?.text();

                            if (object && method && PROMPT_BACKENDS.has(object) && PROMPT_METHODS.has(method)) {
                                push(node, PROMPT_BACKEND_RULE);
                                continue;
                            }

                            if (object === "mock" && method === "module") {
                                const specifier = node.getMultipleMatches("ARGS")[0]?.text();

                                if (specifier && MOCKED_PROMPT_MODULE.test(specifier)) {
                                    push(node, MOCK_MODULE_RULE);
                                }
                            }
                        }
                    })
                ),
        ];

        for (const pass of passes) {
            await pass();
            Bun.gc(true);
        }
    }

    // Test files and Swift sources carry other rules only.
    for (const [lang, paths] of options.processToolOnly ? [] : testsByLang) {
        const clackScoped = paths.filter((path) => ruleApplies(RAW_CLACK_IMPORT_RULE, path));

        if (RAW_CLACK_IMPORT_RULE.matcher && clackScoped.length > 0) {
            await findInFiles(
                lang,
                { paths: clackScoped, matcher: RAW_CLACK_IMPORT_RULE.matcher },
                guard((nodes) => {
                    for (const node of nodes) {
                        if (RAW_CLACK_IMPORT_RULE.test(node.text(), node, node.getRoot().filename())) {
                            push(node, RAW_CLACK_IMPORT_RULE);
                        }
                    }
                })
            );
        }

        await findInFiles(
            lang,
            { paths, matcher: SPAWN_CALL_MATCHER },
            guard((nodes) => {
                for (const node of nodes) {
                    const verdict = spawnCallVerdict(node);

                    if (!verdict.violates) {
                        continue;
                    }

                    const finding = push(node, SPAWN_ENV_RULE);

                    if (verdict.needsChildProcessImport) {
                        needsImportCheck.add(finding);
                    }
                }
            })
        );
    }

    for (const file of options.processToolOnly ? [] : files) {
        if (file.endsWith(".swift")) {
            unfiltered.push(...checkSwiftSource(file, await Bun.file(file).text()));
        }
    }

    const sources = new Map<string, string[]>();

    for (const file of new Set(unfiltered.map((finding) => finding.file))) {
        sources.set(file, (await Bun.file(file).text()).split("\n"));
    }

    const kept = unfiltered.filter((finding) => {
        const lines = sources.get(finding.file) ?? [];

        if (needsImportCheck.has(finding) && !CHILD_PROCESS_IMPORT.test(lines.join("\n"))) {
            return false;
        }

        return !isSuppressed(lines, finding.line);
    });

    return kept;
}

/** The files whose disk copy differs from `commit`: edited, staged, deleted or restored, but not committed there. */
export function filesDifferingFrom(commit: string, cwd = process.cwd()): Set<string> {
    const diff = spawnWithDeadline(
        ["git", "diff", "--no-textconv", "--no-ext-diff", "--no-renames", "--name-only", "-z", commit],
        { cwd }
    );

    if (diff.exitCode !== 0) {
        throw new Error(
            `lint-rules: cannot compare the files on disk with ${commit}: ${diff.stderr.toString().trim()}`
        );
    }

    return new Set(diff.stdout.toString().split("\0").filter(Boolean));
}

/**
 * A rule file this run loads from disk. With `--tip`, an edit of one that is not pushed would judge the push with rules
 * the push does not carry. The roster manifest feeds rules only when the rosters run; its growth is read from the tip.
 */
function loadedRuleInput(file: string): boolean {
    return isRuleInput(file) && (includeRosters || file !== "scripts/ci/rosters/rosters.json");
}

/** The findings in `files` as `commit` holds them: extracted into a scratch folder with the same relative paths. */
async function findInCommit(commit: string, files: string[]): Promise<Finding[]> {
    if (files.length === 0) {
        return [];
    }

    const archive = spawnWithDeadline(["git", "archive", "--format=tar", commit, "--", ...files]);

    if (archive.exitCode !== 0) {
        throw new Error(
            `lint-rules: cannot read ${files.length} file(s) of ${commit}: ${archive.stderr.toString().trim()}`
        );
    }

    const scratch = mkdtempSync(join(tmpdir(), "lint-rules-tip-"));
    const home = process.cwd();

    try {
        const extract = Bun.spawnSync(["tar", "-x", "-C", scratch], {
            stdin: archive.stdout,
            stderr: "pipe",
            timeout: CI_CHILD_TIMEOUT_MS,
            killSignal: "SIGKILL",
        });

        if (extract.exitCode !== 0) {
            throw new Error(`lint-rules: cannot unpack the files of ${commit}: ${extract.stderr.toString().trim()}`);
        }

        // ast-grep, the Swift checks and the suppression read take the relative paths, so a rule sees `src/…` as ever.
        process.chdir(scratch);
        return await findIn(files);
    } finally {
        process.chdir(home);
        rmSync(scratch, { recursive: true, force: true });
    }
}

/**
 * The most changed files a run without the roster rules lints beside other heavy checks. Such a run holds about
 * 0.5 GB; a full audit holds 2.8 GB and waits its turn in the shared slot.
 */
const SLOTLESS_MAX_FILES = 300;

async function main(files: string[]): Promise<number> {
    // Phase timings are printed because the only way this stayed fast was
    // measuring it. Local numbers do not predict the CI runner: the first
    // serial version was 3.1s here and about 26s there.
    // performance.now() at this point IS the time spent booting Bun and loading
    // the native @ast-grep module, before any of our work starts.
    const boot = Math.round(performance.now());
    const started = Date.now();
    // `--tip <commit>` (the pre-push hook): lint the pushed commit, not the disk. A file whose disk copy differs from it
    // is read from the commit, so a fix left uncommitted no longer passes a push that breaks a rule (2026-12-09).
    const tip = flagValue("--tip");
    const differing = tip === undefined ? new Set<string>() : filesDifferingFrom(tip);
    const unpushedRules = [...differing].filter(loadedRuleInput).sort();

    if (unpushedRules.length > 0) {
        console.log(
            `✖ lint-rules: the rules load from disk, and ${unpushedRules.length} rule file(s) differ from the pushed commit ${tip}:`
        );

        for (const file of unpushedRules) {
            console.log(`    ${file}`);
        }

        console.log("  The verdict would use rules that are not pushed. Commit or stash those edits, then push again.");
        return 1;
    }

    const fromTip = files.filter((file) => differing.has(file));

    if (fromTip.length > 0) {
        console.log(
            `lint-rules: ${fromTip.length} file(s) differ on disk from the pushed commit ${tip}, so they are read from it`
        );
    }

    const listed = Date.now();

    const kept = [
        ...(await findIn(files.filter((file) => !differing.has(file)))),
        ...(tip === undefined ? [] : await findInCommit(tip, fromTip)),
    ];
    const findings = [...withinCountRatchets(kept), ...countRatchetShortfalls(kept, new Set(files))];
    const scanned = Date.now();

    for (const finding of findings) {
        console.log(render(finding));
    }

    // The harness list guard joins the lint in P8 (`HARNESS_GUARD_STRICT`); until then it runs as its own CI step.
    const harnessViolations = HARNESS_GUARD_STRICT
        ? strictViolations(process.cwd(), tip === undefined ? undefined : { tip, differing })
        : [];

    for (const violation of harnessViolations) {
        console.log(`error harness-guard: ${violation} (bun scripts/ci/harness-guard.ts)`);
    }

    const errors = findings.filter((f) => f.severity === "error").length + harnessViolations.length;
    const warnings = findings.length - (errors - harnessViolations.length);

    const timing = `boot ${boot}ms, list ${listed - started}ms, scan ${scanned - listed}ms`;

    if (findings.length === 0 && harnessViolations.length === 0) {
        console.log(`lint-rules: OK (${files.length} files, 23 repo rules) [${timing}]`);
    } else {
        console.log(`\nlint-rules: ${errors} error(s), ${warnings} warning(s) across ${files.length} files`);
    }

    if (errors > 0) {
        return 1;
    }

    // A held roster part is partial coverage: never a pass.
    if (rosterVerdict && !rosterVerdict.run) {
        console.log(
            "lint-rules: partial coverage, not a pass: the power rules held the roster rules (run.lint-rules.rosters)"
        );
        return HELD_EXIT_CODE;
    }

    return 0;
}

if (import.meta.main) {
    // A push lints a handful of files in seconds, and waited up to 11 minutes behind another worktree's typecheck.
    const changed = !includeRosters && flagValue("--changed") !== undefined ? await targetFiles() : null;
    process.exitCode =
        changed && changed.length <= SLOTLESS_MAX_FILES
            ? await main(changed)
            : // Listed inside the slot: a file committed during the wait (up to 15 minutes) is linted as well.
              await withLocalCheckSlot(async () => main(await targetFiles()));
}
