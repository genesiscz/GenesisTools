import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Lang, parse } from "@ast-grep/napi";
import { TERMINAL_ENV_KEYS } from "@genesiscz/utils/agent/identity/terminals";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { keptExecutable } from "@genesiscz/utils/test/kept-executable";
import { isCiRun, lintRulesPlan } from "../commands/lint-rules";
import {
    AGENT_BINARY_TABLE_RATCHET,
    HARDCODED_ACCOUNT_ENV_RATCHET,
    PARENT_WALK_RATCHET,
    RAW_AGENT_ENV_RATCHET,
    RAW_TERMINAL_ENV_RATCHET,
} from "./agent-context-ratchet";
import { APP_CHECK_RATCHET } from "./app-check-ratchet";
import { EXEC_DEADLINE_RATCHET } from "./exec-deadline-ratchet";
import { AGENT_PROCESS_MATCH_RATCHET, HARNESS_BRANCH_RATCHET, HOOK_PAYLOAD_READ_RATCHET } from "./harness-ratchet";
import {
    AI_CONFIG_IMPORT_RATCHET,
    BARE_REQUIRE_RATCHET,
    changedFiles,
    checkSource,
    checkSwiftSource,
    countRatchetShortfalls,
    type Finding,
    isRuleInput,
    maskSwiftNonCode,
    namesToolCommand,
    namesTranscriptFormat,
    pluginsDisabledFor,
    ratchetAdditions,
    staleRatchetEntries,
    staticallyImportsCanvas,
    staticallyImportsReadme,
    withinCountRatchets,
} from "./lint-rules";
import { heavyCheckLockPath } from "./local-check-slot";
import { EFFORT_LIST_RATCHET, MODEL_ID_LITERAL_RATCHET, MODEL_PRICE_TABLE_RATCHET } from "./model-facts-ratchet";
import { NATIVE_HOME_CLAUDE_RATCHET, NATIVE_HOME_CODEX_GROK_RATCHET } from "./native-home-ratchet";
import { PROXY_PROVIDER_BRANCH_RATCHET } from "./proxy-provider-ratchet";
import { swiftRowAudit } from "./swift-lint-rules";
import {
    SWIFT_EQUATABLE_SKIPS_RATCHET,
    SWIFT_FORMATTER_IN_VIEW_RATCHET,
    SWIFT_ROW_CONTROL_RATCHET,
    SWIFT_ROW_OBSERVES_RATCHET,
} from "./swift-row-ratchet";
import { TOOL_COMMAND_RATCHET } from "./tool-command-ratchet";
import { TRANSCRIPT_FORMAT_RATCHET } from "./transcript-format-ratchet";

/**
 * These pin the behaviour of the six GritQL plugins this checker replaced.
 *
 * Storage-path enforcement now requires the canonical root helper for every home expression, including
 * env.tools.getHome(), so explicit sandbox roots and the user's root follow the same construction contract.
 */

function rules(source: string, file = "src/example.ts"): string[] {
    return checkSource(file, source).map((f) => f.rule);
}

describe("enum-flag-optional-value", () => {
    const picked =
        'await pickEnumFlag({ tool: "tools x", subcommand: [], flag: "--mode", given: o.mode, values: MODES });\n';

    test("a flag whose value goes to pickEnumFlag must not be declared <value>", () => {
        expect(rules(`${picked}cmd.option("--mode <mode>", "a|b");`)).toContain("enum-flag-optional-value");
        expect(rules(`${picked}cmd.option("-m, --mode <mode>", "a|b");`)).toContain("enum-flag-optional-value");
        expect(rules(`${picked}cmd.requiredOption("--mode <mode>", "a|b");`)).toContain("enum-flag-optional-value");
    });

    test("an optional value, another flag, or a file without pickEnumFlag passes", () => {
        expect(rules(`${picked}cmd.option("--mode [mode]", "a|b");`)).not.toContain("enum-flag-optional-value");
        expect(rules(`${picked}cmd.option("--name <name>", "free text");`)).not.toContain("enum-flag-optional-value");
        expect(rules('cmd.option("--mode <mode>", "a|b");')).not.toContain("enum-flag-optional-value");
        // Another command of the file declares the picked flag [value]: the <value> one is a different flag.
        expect(rules(`${picked}a.option("--mode [mode]", "a|b");\nb.option("--mode <text>", "free");`)).not.toContain(
            "enum-flag-optional-value"
        );
    });
});

describe("swift-hand-joined-genesis-tools", () => {
    const join = 'let socket = home.appendingPathComponent(".genesis-tools/hub/server/hub.sock")';

    test("a .genesis-tools path joined to a home by hand is flagged", () => {
        expect(checkSwiftSource("Sources/Host/Example.swift", join)).toMatchObject([
            { rule: "swift-hand-joined-genesis-tools", line: 1 },
        ]);
    });

    test("a .genesis-tools path built by concatenation or a tilde is flagged too", () => {
        for (const source of [
            'let path = NSHomeDirectory() + "/.genesis-tools/hub/widget/state.json"',
            'let path = home + "/.genesis-tools"',
            'let path = ("~/.genesis-tools/logs" as NSString).expandingTildeInPath',
            'let url = URL(fileURLWithPath: "/.genesis-tools/logs")',
        ]) {
            expect({
                source,
                rules: checkSwiftSource("Sources/Host/Example.swift", source).map((f) => f.rule),
            }).toEqual({
                source,
                rules: ["swift-hand-joined-genesis-tools"],
            });
        }
    });

    test("the helper, a test, the helper call and the other .genesis tree pass", () => {
        expect(checkSwiftSource("Sources/GenesisKitBase/Paths/GenesisToolsHome.swift", join)).toEqual([]);
        expect(checkSwiftSource("Tests/GenesisKitTests/ExampleTests.swift", join)).toEqual([]);
        expect(
            checkSwiftSource("Sources/Host/Example.swift", 'let socket = GenesisToolsHome.path("hub/server/hub.sock")')
        ).toEqual([]);
        expect(
            checkSwiftSource("Sources/Host/Example.swift", 'let log = home.appendingPathComponent(".genesis/flow")')
        ).toEqual([]);
    });
});

describe("swift-suite-name-per-run", () => {
    test("a suite named after the process or a UUID is flagged outside the tests", () => {
        for (const source of [
            'let defaults = UserDefaults(suiteName: "clips.snapshot.\\(getpid())") ?? .standard',
            'let suite = "com.example.bench.\\(getpid())"',
        ]) {
            expect(checkSwiftSource("Sources/Example.swift", source)).toMatchObject([
                { rule: "swift-suite-name-per-run", line: 1 },
            ]);
            expect(checkSwiftSource("Tests/ExampleTests.swift", source)).toEqual([]);
        }
    });

    test("a fixed suite and the scratch defaults pass", () => {
        for (const source of [
            'let defaults = UserDefaults(suiteName: "dev.genesis.clicky.preview.settings")!',
            'let defaults = UserDefaults.scratch("clips.snapshot")',
        ]) {
            expect(checkSwiftSource("Sources/Example.swift", source)).toEqual([]);
        }
    });
});

describe("swift-test-target-without-hooks", () => {
    const target = '.testTarget(name: "ExampleTests", dependencies: ["Example"]),';

    test("a package whose tests run on the user's own home is flagged", () => {
        expect(checkSwiftSource("src/macos/Example/Package.swift", target)).toMatchObject([
            { rule: "swift-test-target-without-hooks", line: 1 },
        ]);
    });

    test("each target answers for itself: hooks elsewhere in the file or in a comment do not count", () => {
        const linked =
            '.testTarget(\n    name: "LinkedTests",\n    dependencies: ["Example", "GenesisKitTestHooks"]\n),';
        const comment = `// "GenesisKitTestHooks" belongs here\n${target}`;

        expect(checkSwiftSource("src/macos/Example/Package.swift", linked)).toEqual([]);
        expect(checkSwiftSource("src/macos/Example/Package.swift", `${linked}\n${target}`)).toMatchObject([
            { rule: "swift-test-target-without-hooks", line: 5 },
        ]);
        expect(checkSwiftSource("src/macos/Example/Package.swift", comment)).toHaveLength(1);
    });

    test("the hooks in a named list, a stated reason and any other file pass", () => {
        const named = (list: string) =>
            `let deps: [Target.Dependency] = [\n    ${list}\n]\nlet tests: Target = .testTarget(name: "A", dependencies: deps)`;
        const reason = `// lint-rules-ignore: these tests use a pasteboard of their own\n${target}`;

        expect(
            checkSwiftSource(
                "src/macos/Example/Package.swift",
                named('.product(name: "GenesisKitTestHooks", package: "K")')
            )
        ).toEqual([]);
        expect(checkSwiftSource("src/macos/Example/Package.swift", named('.target(name: "Example")'))).toHaveLength(1);
        expect(checkSwiftSource("src/macos/Example/Package.swift", reason)).toEqual([]);
        expect(checkSwiftSource("Sources/Example.swift", target)).toEqual([]);
    });
});

describe("swift struct and chain rules (dense rows, Observation)", () => {
    const swiftRules = (source: string) => checkSwiftSource("Sources/Example.swift", source).map((f) => f.rule);

    test("a view that reads rowLive and applies .liveRow in its own body is flagged at the read", () => {
        const source = [
            "struct AgentProcsRow: View {",
            "    @Environment(\\.rowLive) private var live",
            "    var body: some View {",
            '        HStack { if live { IconButton(systemName: "stop", tooltip: "Stop") {} } }',
            "            .liveRow()",
            "    }",
            "}",
        ].join("\n");
        expect(checkSwiftSource("Sources/Example.swift", source)).toMatchObject([
            { rule: "swift-rowlive-read-in-liverow-struct", line: 2, column: 5 },
        ]);
    });

    test("a child view that reads rowLive inside a row that applies .liveRow is the fix, not a hit", () => {
        const source = [
            "struct AgentProcsRow: View {",
            "    var body: some View {",
            "        HStack { AgentProcsActions() }.liveRow()",
            "    }",
            "    private struct AgentProcsActions: View {",
            "        @Environment(\\.rowLive) private var live",
            '        var body: some View { if live { Text("x") } }',
            "    }",
            "}",
        ].join("\n");
        expect(swiftRules(source)).toEqual([]);
    });

    test(".liveRow before .rowButton or .instantTooltip in one chain is flagged; after them it is not", () => {
        const wrong = [
            "struct Row: View {",
            "    var body: some View {",
            "        label",
            "            .liveRow(selected: selected)",
            "            .rowButton { select() }",
            "            .contextMenu { menu }",
            "    }",
            "}",
        ].join("\n");
        expect(checkSwiftSource("Sources/Example.swift", wrong)).toMatchObject([
            { rule: "swift-liverow-outside-control", line: 5 },
        ]);
        const right = wrong.replace(
            "            .liveRow(selected: selected)\n            .rowButton { select() }",
            "            .rowButton { select() }\n            .instantTooltip(path)\n            .liveRow(selected: selected)"
        );
        expect(swiftRules(right)).toEqual([]);
        expect(swiftRules('label.rowLive(true).instantTooltip("x")')).toEqual(["swift-liverow-outside-control"]);
        expect(swiftRules('label.instantTooltip("x").rowLive(true)')).toEqual([]);
    });

    test("a control inside a closure of a later modifier, or in a new statement, does not count as the chain", () => {
        const source = [
            "struct Row: View {",
            "    var body: some View {",
            "        label",
            "            .liveRow()",
            "            .contextMenu {",
            '                Button("Open") { open() }.instantTooltip("Opens it")',
            "            }",
            "        other.rowButton { select() }",
            "    }",
            "}",
        ].join("\n");
        expect(swiftRules(source)).toEqual([]);
    });

    test("a comment between two modifiers keeps the chain: .liveRow after a commented .rowButton is seen", () => {
        // AgentDraftsList.swift:41 on 2026-10-29: the masked comment line ended the chain walk, and CI failed on a
        // row that was already gated.
        const source = [
            "struct List: View {",
            "    var body: some View {",
            "        ForEach(drafts) { draft in",
            "            AgentDraftRow(draft: draft)",
            "                .rowButton(cornerRadius: 6) { reveal(draft.id) }",
            "                // The button exists under the pointer or on the focused draft (`liveRow`).",
            "                .liveRow(selected: focused == draft.id)",
            "        }",
            "    }",
            "}",
        ].join("\n");
        expect(swiftRules(source)).toEqual([]);
        expect(swiftRules(source.replace("                .liveRow(selected: focused == draft.id)\n", ""))).toEqual([
            "swift-control-chained-to-row-construction",
        ]);
    });

    test("a modifier after a trailing closure's closing brace is still the chain (`}.liveRow()`)", () => {
        const source = [
            "struct List: View {",
            "    var body: some View {",
            "        ForEach(rows) { row in",
            "            SessionRow(row: row)",
            "                .rowButton {",
            "                    select(row)",
            "                }.liveRow(selected: row.selected)",
            "        }",
            "    }",
            "}",
        ].join("\n");
        expect(swiftRules(source)).toEqual([]);
    });

    test("an Observation onChange that never re-arms is flagged; a suppressed one-shot is not", () => {
        const once = [
            "final class Model {",
            "    private func watchOnce() {",
            "        withObservationTracking {",
            "            _ = mode",
            "        } onChange: { [weak self] in",
            "            self?.modeChanged()",
            "        }",
            "    }",
            "}",
        ].join("\n");
        expect(checkSwiftSource("Sources/Example.swift", once)).toMatchObject([
            { rule: "swift-observation-no-rearm", line: 3 },
        ]);
        expect(
            swiftRules(once.replace("self?.modeChanged()", "self?.modeChanged()\n            self?.watchOnce()"))
        ).toEqual([]);
        expect(
            swiftRules(
                once.replace(
                    "        withObservationTracking {",
                    "        // lint-rules-ignore: one shot on purpose, the test waits for the first change\n        withObservationTracking {"
                )
            )
        ).toEqual([]);
    });

    test("an Observation re-arm inside DispatchQueue.main.async is flagged; a synchronous re-arm is not", () => {
        const late = [
            "final class Model {",
            "    private func watchOwnPlace() {",
            "        withObservationTracking {",
            "            _ = (mode, selectedID)",
            "        } onChange: { [weak self] in",
            "            DispatchQueue.main.async {",
            "                guard let self else { return }",
            "                self.placeChanged()",
            "                self.watchOwnPlace()",
            "            }",
            "        }",
            "    }",
            "}",
        ].join("\n");
        expect(checkSwiftSource("Sources/Example.swift", late)).toMatchObject([
            { rule: "swift-observation-async-rearm", line: 9 },
        ]);
        const sync = [
            "final class Model {",
            "    private func watchOwnPlace() {",
            "        withObservationTracking {",
            "            _ = (mode, selectedID)",
            "        } onChange: { [weak self] in",
            "            guard let self else { return }",
            "            self.placeChanged()",
            "            self.watchOwnPlace()",
            "            DispatchQueue.main.async { self.record() }",
            "        }",
            "    }",
            "}",
        ].join("\n");
        expect(swiftRules(sync)).toEqual([]);
        expect(
            swiftRules(
                late.replace(
                    "                self.watchOwnPlace()",
                    "                // lint-rules-ignore: fixture\n                self.watchOwnPlace()"
                )
            )
        ).toEqual([]);
    });
});

describe("swift row rules (a ForEach makes the rows)", () => {
    const swiftRules = (source: string) => checkSwiftSource("Sources/Example.swift", source).map((f) => f.rule);
    const list = (chain: string) =>
        [
            "struct List: View {",
            "    var body: some View {",
            "        ForEach(rows) { row in",
            chain,
            "        }",
            "    }",
            "}",
        ].join("\n");

    test("a .rowButton or .instantTooltip chained to a row's construction in a ForEach is flagged", () => {
        expect(
            checkSwiftSource(
                "Sources/Example.swift",
                list(
                    "            SessionRow(row: row)\n                .rowButton { select(row) }\n                .id(row.id)"
                )
            )
        ).toMatchObject([{ rule: "swift-control-chained-to-row-construction", line: 5 }]);
        expect(swiftRules(list("            SessionRow(row: row).instantTooltip(row.path)"))).toEqual([
            "swift-control-chained-to-row-construction",
        ]);
    });

    test("the same chain is fine when it ends in .liveRow, and a plain construction is fine", () => {
        expect(
            swiftRules(
                list(
                    "            SessionRow(row: row)\n                .rowButton { select(row) }\n                .liveRow(selected: row.selected)"
                )
            )
        ).toEqual([]);
        expect(swiftRules(list("            SessionRow(row: row).equatable().id(row.id)"))).toEqual([]);
        expect(swiftRules(list("            Text(row.title).instantTooltip(row.path)"))).toEqual([]);
    });

    test("a popover or sheet before .liveRow in one chain is flagged at the .liveRow", () => {
        const source = [
            "struct Row: View {",
            "    var body: some View {",
            "        label",
            "            .popover(isPresented: $open) { Panel() }",
            "            .liveRow(selected: selected)",
            "    }",
            "}",
        ].join("\n");
        expect(checkSwiftSource("Sources/Example.swift", source)).toMatchObject([
            { rule: "swift-presentation-inside-liverow", line: 5 },
        ]);
        expect(
            swiftRules(
                source.replace(
                    ".popover(isPresented: $open) { Panel() }\n            .liveRow(selected: selected)",
                    ".liveRow(selected: selected)\n            .popover(isPresented: $open) { Panel() }"
                )
            )
        ).toEqual([]);
    });

    test("a view that sets .liveRow and still passes live: or interactive: by hand is flagged", () => {
        const source = [
            "struct Row: View {",
            "    var body: some View {",
            "        HStack {",
            '            LiveButton(live: live, tooltip: nil, action: open) { Text("Open") }',
            "            ExternalLink(text: name, url: url, interactive: live)",
            "            ExternalLink(text: other, url: url, interactive: false)",
            "        }",
            "        .liveRow(selected: selected)",
            "    }",
            "}",
        ].join("\n");
        expect(checkSwiftSource("Sources/Example.swift", source)).toMatchObject([
            { rule: "swift-row-gates-control-itself", line: 4 },
            { rule: "swift-row-gates-control-itself", line: 5 },
        ]);
        expect(
            swiftRules(source.replace("LiveButton(live: live, ", "LiveButton(").replace(", interactive: live)", ")"))
        ).toEqual([]);
    });
});

describe("swift row gates (what a row a ForEach makes may not carry)", () => {
    const swiftRules = (source: string, file = "Sources/Example.swift") =>
        checkSwiftSource(file, source).map((f) => f.rule);
    const listOf = (row: string, chain = "") =>
        [
            "struct List: View {",
            "    var body: some View {",
            "        ForEach(items) { item in",
            `            ItemRow(item: item)${chain}`,
            "        }",
            "    }",
            "}",
            row,
        ].join("\n");

    test("a row that observes a store is flagged at the property; the same struct outside a ForEach is not", () => {
        const row = [
            "struct ItemRow: View {",
            "    @ObservedObject var store: ItemStore",
            "    let item: Item",
            "    var body: some View { Text(item.title) }",
            "}",
        ].join("\n");
        expect(checkSwiftSource("Sources/Example.swift", listOf(row))).toMatchObject([
            { rule: "swift-row-observes-store", line: 9, subject: "ItemRow" },
        ]);
        expect(swiftRules(row)).toEqual([]);
        expect(
            swiftRules(listOf(row.replace("@ObservedObject var store: ItemStore", "let store = ItemStore.shared")))
        ).toEqual(["swift-row-observes-store"]);
        expect(swiftRules(listOf(row.replace("@ObservedObject var store: ItemStore", "let selected: Bool")))).toEqual(
            []
        );
        const reveal = row.replace(
            "var body: some View { Text(item.title) }",
            "var body: some View { Text(item.title).onTapGesture { NSWorkspace.shared.open(item.url) } }"
        );
        expect(
            swiftRules(listOf(reveal.replace("@ObservedObject var store: ItemStore", "let selected: Bool")))
        ).toEqual([]);
        expect(
            swiftRules(
                listOf(
                    row.replace(
                        "    @ObservedObject var store: ItemStore",
                        "    // lint-rules-ignore: 3 rows, observes on purpose\n    @ObservedObject var store: ItemStore"
                    )
                )
            )
        ).toEqual([]);
    });

    test("a row with a control and no liveness is flagged; .liveRow inside, at the site, or a rowLive read passes", () => {
        const row = (body: string) =>
            ["struct ItemRow: View {", "    let item: Item", "    var body: some View {", body, "    }", "}"].join(
                "\n"
            );
        const resting = row("        Text(item.title).instantTooltip(item.path)");
        expect(checkSwiftSource("Sources/Example.swift", listOf(resting))).toMatchObject([
            { rule: "swift-row-control-at-rest", line: 11, subject: "ItemRow" },
        ]);
        expect(swiftRules(listOf(row("        Text(item.title).instantTooltip(item.path).liveRow()")))).toEqual([]);
        expect(swiftRules(listOf(resting, "\n                .liveRow(selected: item.selected)"))).toEqual([]);
        expect(
            swiftRules(
                listOf(
                    resting.replace(
                        "    let item: Item",
                        "    let item: Item\n    @Environment(\\.rowLive) private var live"
                    )
                )
            )
        ).toEqual([]);
        expect(swiftRules(listOf(row("        Text(item.title)")))).toEqual([]);
        expect(swiftRules(listOf(row('        Button("Open") { open(item) }')))).toEqual(["swift-row-control-at-rest"]);
    });

    test("an == that skips a stored value is flagged with the names; closures, class references and a marked property are not", () => {
        const view = (equals: string, extra = "") =>
            [
                "final class ItemStore {}",
                "struct ItemRow: View, Equatable {",
                "    let item: Item",
                "    let count: Int",
                "    let store: ItemStore",
                "    let model: HubModel",
                "    let select: () -> Void",
                "    var onHover: ((Bool) -> Void)? = nil",
                extra,
                "    static func == (a: ItemRow, b: ItemRow) -> Bool {",
                `        ${equals}`,
                "    }",
                "    var body: some View { Text(item.title) }",
                "}",
            ].join("\n");
        const narrow = checkSwiftSource("Sources/Example.swift", view("a.item == b.item"));
        expect(narrow).toMatchObject([{ rule: "swift-equatable-eq-skips-value", line: 10, subject: "ItemRow" }]);
        expect(narrow[0].message).toEndWith("Skipped: count.");
        expect(swiftRules(view("a.item == b.item && a.count == b.count"))).toEqual([]);
        expect(
            swiftRules(view("a.item == b.item", "    // lint-rules-ignore: count follows item\n    let count: Int"))
        ).toEqual(["swift-equatable-eq-skips-value"]);
        expect(
            swiftRules(
                view("a.item == b.item").replace(
                    "    let count: Int",
                    "    // lint-rules-ignore: count follows item\n    let count: Int"
                )
            )
        ).toEqual([]);
    });

    test("a formatter or a regex made in a view is flagged; a static let is not", () => {
        const view = (line: string) =>
            [
                "struct StampLabel: View {",
                "    let date: Date",
                `    ${line}`,
                "    var body: some View { Text(formatter.string(from: date)) }",
                "}",
            ].join("\n");
        expect(
            checkSwiftSource("Sources/Example.swift", view("private var formatter: DateFormatter { DateFormatter() }"))
        ).toMatchObject([{ rule: "swift-formatter-in-view", line: 3, subject: "StampLabel" }]);
        expect(swiftRules(view("private static let formatter = DateFormatter()"))).toEqual([]);
        expect(
            swiftRules(view('private var regex: NSRegularExpression? { try? NSRegularExpression(pattern: "x") }'))
        ).toEqual(["swift-formatter-in-view"]);
        expect(swiftRules("enum Stamps {\n    static func make() -> DateFormatter { DateFormatter() }\n}")).toEqual([]);
        const once = [
            "struct StampLabel: View {",
            "    let date: Date",
            "    private static let formatter: DateFormatter = {",
            "        let formatter = DateFormatter()",
            '        formatter.dateFormat = "HH:mm"',
            "        return formatter",
            "    }()",
            "    var body: some View { Text(Self.formatter.string(from: date)) }",
            "    var other: DateFormatter { DateFormatter() }",
            "}",
        ].join("\n");
        expect(checkSwiftSource("Sources/Example.swift", once)).toMatchObject([
            { rule: "swift-formatter-in-view", line: 9, subject: "StampLabel" },
        ]);
        // A stored closure runs on every call, so the formatter it makes is made every time.
        const stored = [
            "struct StampLabel: View {",
            "    let date: Date",
            "    private static let format = { (date: Date) -> String in",
            "        let formatter = DateFormatter()",
            "        return formatter.string(from: date)",
            "    }",
            "    var body: some View { Text(Self.format(date)) }",
            "}",
        ].join("\n");
        expect(checkSwiftSource("Sources/Example.swift", stored)).toMatchObject([
            { rule: "swift-formatter-in-view", line: 4, subject: "StampLabel" },
        ]);
        expect(swiftRules(view("private static let formatter: DateFormatter = { DateFormatter() }()"))).toEqual([]);
    });
});

describe("the swift row ratchets (scripts/ci/swift-row-ratchet.ts)", () => {
    const lists: Array<[string, ReadonlySet<string>]> = [
        ["swift-row-observes-store", SWIFT_ROW_OBSERVES_RATCHET],
        ["swift-row-control-at-rest", SWIFT_ROW_CONTROL_RATCHET],
        ["swift-formatter-in-view", SWIFT_FORMATTER_IN_VIEW_RATCHET],
        ["swift-equatable-eq-skips-value", SWIFT_EQUATABLE_SKIPS_RATCHET],
    ];

    test("every ratchet entry still trips its gate with the ratchet off, and passes with it on", async () => {
        const stale: string[] = [];
        const leaking: string[] = [];

        for (const [rule, list] of lists) {
            for (const key of list) {
                const [file, subject] = key.split("#");
                const source = await Bun.file(file).text();
                const trips = checkSwiftSource(file, source, { ratchets: false }).some(
                    (f) => f.rule === rule && f.subject === subject
                );
                const passes = !checkSwiftSource(file, source).some((f) => f.rule === rule && f.subject === subject);

                if (!trips) {
                    stale.push(`${rule}: ${key}`);
                }

                if (!passes) {
                    leaking.push(`${rule}: ${key}`);
                }
            }
        }

        expect(stale).toEqual([]);
        expect(leaking).toEqual([]);
    });
});

describe("swiftRowAudit (the scanner's candidates)", () => {
    test("names a row that observes a store, carries controls with no .liveRow, is not Equatable, and tracks hover", () => {
        const source = [
            "struct List: View {",
            "    var body: some View {",
            "        ForEach(items) { item in",
            "            ItemRow(item: item)",
            "        }",
            "    }",
            "}",
            "struct ItemRow: View {",
            "    @ObservedObject var store: ItemStore",
            "    let item: Item",
            "    @State private var hovering = false",
            "    var body: some View {",
            "        Text(item.title).instantTooltip(item.path)",
            "    }",
            "}",
        ].join("\n");
        const audit = swiftRowAudit(maskSwiftNonCode(source).split("\n"));
        expect(audit).toEqual([
            "ItemRow (L8-L15): observes a model or a shared store; a row takes values",
            "ItemRow (L8-L15): controls at rest and no .liveRow(selected:) on the row",
            "ItemRow (L8-L15): not Equatable (closures and class references defeat the automatic compare)",
            "ItemRow (L8-L15): tracks its own hover (@State hovering); .liveRow does it",
        ]);
    });

    test("a value row with .liveRow, Equatable, .equatable() and a full == is clean; a skipped field is named", () => {
        const source = [
            "struct List: View {",
            "    var body: some View {",
            "        ForEach(items) { item in",
            "            ItemRow(item: item, selected: item.id == selectedID, select: { select(item) }).equatable()",
            "        }",
            "    }",
            "}",
            "struct ItemRow: View, Equatable {",
            "    let item: Item",
            "    let selected: Bool",
            "    let select: () -> Void",
            "    static func == (a: ItemRow, b: ItemRow) -> Bool {",
            "        a.item == b.item && a.selected == b.selected",
            "    }",
            "    var body: some View {",
            "        Text(item.title).rowButton(select).instantTooltip(item.path).liveRow(selected: selected)",
            "    }",
            "}",
        ].join("\n");
        expect(swiftRowAudit(maskSwiftNonCode(source).split("\n"))).toEqual([]);
        const narrow = source.replace("a.item == b.item && a.selected == b.selected", "a.item == b.item");
        expect(swiftRowAudit(maskSwiftNonCode(narrow).split("\n"))).toEqual([
            "ItemRow (L8-L18): == skips selected (a value the body reads is stale)",
        ]);
    });
});

describe("swift-no-entry-macro", () => {
    const swiftRules = (source: string) => checkSwiftSource("Sources/Example.swift", source).map((f) => f.rule);

    test("flags @Entry, which needs Xcode's SwiftUIMacros plugin", () => {
        expect(swiftRules("extension EnvironmentValues {\n    @Entry public var flag = false\n}\n")).toEqual([
            "swift-no-entry-macro",
        ]);
    });

    test("ignores inline comments and ordinary, escaped, raw and multiline string literals", () => {
        const source = [
            "let flag = false // @Entry",
            'let text = "@Entry"',
            'let escaped = "quote: \\" @Entry"',
            'let raw = #"@Entry "quoted""#',
            'let multiline = """',
            "@Entry",
            '"""',
            'let rawMultiline = ##"""',
            '@Entry """ still raw',
            '"""##',
            'let multipleHashes = ##"@Entry"##',
            String.raw`let interpolated = "\("@Entry")"`,
            String.raw`let rawInterpolated = #"\#("@Entry")"#`,
        ].join("\n");
        expect(swiftRules(source)).toEqual([]);
    });

    test("ignores nested block comments while preserving the position of a real attribute", () => {
        const source = [
            "/* @Entry",
            "   /* nested @Entry */ still a comment",
            "*/ extension EnvironmentValues {",
            "/* @Entry */ @Entry var flag = false",
            "}",
        ].join("\n");
        expect(checkSwiftSource("Sources/Example.swift", source)).toMatchObject([
            { rule: "swift-no-entry-macro", line: 4, column: 14, text: "/* @Entry */ @Entry var flag = false" },
        ]);
    });

    test("still flags attributes after strings and honours an explicit suppression", () => {
        expect(swiftRules('let text = "@Entry"; @Entry var flag = false')).toEqual(["swift-no-entry-macro"]);
        expect(swiftRules('let raw = #"@Entry"#; @Entry var flag = false')).toEqual(["swift-no-entry-macro"]);
        expect(swiftRules("// lint-rules-ignore: fixture\n@Entry var flag = false")).toEqual([]);
    });

    test("ignores hash-delimited regex contents, including quotes and escaped delimiters", () => {
        for (const pattern of ["#/@Entry/#", '#/"/#', '##/@Entry /# " /##', String.raw`#/\/# @Entry/#`]) {
            expect(swiftRules(`let pattern = ${pattern}`)).toEqual([]);
        }

        expect(swiftRules('let pattern = #/\n@Entry " // /*\n/#')).toEqual([]);
    });

    test("a quote inside a regex cannot hide a later real attribute or move its diagnostic", () => {
        for (const pattern of ['#/"/#', '##/" /# @Entry /##', String.raw`#/\/# " @Entry/#`]) {
            const source = `let pattern = ${pattern}\n@Entry var flag = false`;
            expect(checkSwiftSource("Sources/Example.swift", source)).toMatchObject([
                { rule: "swift-no-entry-macro", line: 2, column: 1, text: "@Entry var flag = false" },
            ]);
        }
    });

    test("leaves a hand-written EnvironmentKey and a mention in a comment alone", () => {
        const source = [
            "private struct FlagKey: EnvironmentKey { static let defaultValue = false }",
            "// was @Entry before #564",
            "extension EnvironmentValues {",
            "    var flag: Bool { get { self[FlagKey.self] } set { self[FlagKey.self] = newValue } }",
            "}",
        ].join("\n");
        expect(swiftRules(source)).toEqual([]);
    });
});

describe("no-hardcoded-tmp", () => {
    test("flags a /tmp literal in the binding contexts GritQL enumerated", () => {
        expect(rules('const p = "/tmp/x";')).toContain("no-hardcoded-tmp");
        expect(rules('foo("/tmp/x");')).toContain("no-hardcoded-tmp");
        expect(rules('return "/tmp/x";')).toContain("no-hardcoded-tmp");
    });

    test("also flags contexts GritQL could not reach — the reason it missed real bugs", () => {
        // An object property. `videoOut: "/tmp/run.mp4"` sat in the repo
        // unflagged because no GritQL pattern covered this position.
        expect(rules('const plan = { videoOut: "/tmp/run.mp4" };')).toContain("no-hardcoded-tmp");
        expect(rules('const p = process.env.X ?? "/tmp/db.sqlite";')).toContain("no-hardcoded-tmp");
    });

    test("leaves bare /tmp and other paths alone", () => {
        expect(rules('const p = "/tmp";')).toEqual([]);
        expect(rules('const p = "/var/tmp/x";')).toEqual([]);
    });

    test("honours the suppression comment", () => {
        expect(rules('// lint-rules-ignore: fixture\nconst p = "/tmp/x";')).toEqual([]);
        expect(rules('const p = "/tmp/x"; // lint-rules-ignore: fixture')).toEqual([]);
    });

    test("does NOT honour biome's own marker, which biome would then call unused", () => {
        expect(rules('// biome-ignore lint/plugin: stale\nconst p = "/tmp/x";')).toContain("no-hardcoded-tmp");
    });
});

describe("no-hardcoded-user-paths", () => {
    test("flags an absolute /Users path", () => {
        expect(rules('const p = "/Users/Martin/Projects/x";')).toContain("no-hardcoded-user-paths");
    });

    test("reports it as a warning, matching the original severity", () => {
        const [finding] = checkSource("src/example.ts", 'const p = "/Users/Martin/x";');
        expect(finding.severity).toBe("warn");
    });

    test("leaves a bare /Users prefix alone", () => {
        expect(rules('const p = "/UsersGuide";')).toEqual([]);
    });
});

describe("no-hand-joined-genesis-tools", () => {
    test("flags the data directory reached through homedir()", () => {
        expect(rules('const d = join(homedir(), ".genesis-tools", "daemon");')).toContain(
            "no-hand-joined-genesis-tools"
        );
    });

    test("flags a template that builds the same path", () => {
        expect(rules("const d = `${homedir()}/.genesis-tools/daemon`;")).toContain("no-hand-joined-genesis-tools");
    });

    test("flags arbitrary homes and path function forms", () => {
        for (const home of ["env.tools.getHome()", "env.paths.getHome()", "home", "resolve(home)"]) {
            expect(rules(`const d = join(${home}, ".genesis-tools", "daemon");`)).toContain(
                "no-hand-joined-genesis-tools"
            );
        }
        expect(rules('const d = path.resolve(home, ".genesis-tools/daemon");')).toContain(
            "no-hand-joined-genesis-tools"
        );
        expect(rules("const d = `${home}/.genesis-tools/daemon`;")).toContain("no-hand-joined-genesis-tools");
    });

    test("allows helpers, the canonical implementation, tests, plugins and lookalike names", () => {
        expect(rules('const d = genesisToolsDir("daemon");')).toEqual([]);
        expect(rules('const d = genesisToolsDirIn(home, "daemon");')).toEqual([]);
        const direct = 'const d = join(home, ".genesis-tools", "daemon");';
        expect(rules(direct, "src/utils/storage/root.ts")).toEqual([]);
        expect(rules(direct, "plugins/example/index.ts")).toEqual([]);
        expect(rules(direct, "src/example.test.ts")).toEqual([]);
        expect(rules('const d = join(home, ".genesis-tools-backup");')).toEqual([]);
        expect(rules(`// lint-rules-ignore: intentional fixture\n${direct}`)).toEqual([]);
        expect(rules("const shell = '\"${HOME}/.genesis-tools/cmux\"';")).toEqual([]);
    });

    test("LEAVES LaunchAgent plist names alone", () => {
        // `com.genesis-tools.daemon.plist` contains the string but is not the
        // data directory, and homedir() is correct for ~/Library/LaunchAgents.
        expect(
            rules('const p = join(homedir(), "Library", "LaunchAgents", "com.genesis-tools.daemon.plist");')
        ).toEqual([]);
    });
});

describe("no-direct-prompt-backend", () => {
    test("flags a direct backend call", () => {
        expect(rules("await inquirerBackend.select({});")).toContain("no-direct-prompt-backend");
        expect(rules("await clackBackend.confirm({});")).toContain("no-direct-prompt-backend");
    });

    test("leaves the p facade and unrelated methods alone", () => {
        expect(rules("await p.select({});")).toEqual([]);
        expect(rules("await inquirerBackend.dispose();")).toEqual([]);
    });
});

describe("no-mock-module-prompts", () => {
    test("flags a mocked prompt module", () => {
        expect(rules('mock.module("@genesiscz/utils/prompts/p", () => ({}));')).toContain("no-mock-module-prompts");
        expect(rules('mock.module("inquirer/prompts", () => ({}));')).toContain("no-mock-module-prompts");
    });

    test("leaves other mocked modules alone", () => {
        expect(rules('mock.module("node:fs", () => ({}));')).toEqual([]);
    });
});

describe("test-spawn-needs-env (test files only)", () => {
    const inTest = (source: string) => rules(source, "src/foo.test.ts");
    const CP = 'import { spawnSync, execSync } from "node:child_process";\n';

    test("flags Bun.spawn / Bun.spawnSync without env, with or without an options object", () => {
        expect(inTest('Bun.spawnSync(["ls"]);')).toContain("test-spawn-needs-env");
        expect(inTest('Bun.spawn(["ls"], { stdout: "pipe" });')).toContain("test-spawn-needs-env");
        expect(inTest('Bun.spawn({ cmd: ["ls"], stdout: "pipe" });')).toContain("test-spawn-needs-env");
    });

    test("passes when env is given in any form", () => {
        expect(inTest('Bun.spawn(["ls"], { stdout: "pipe", env: process.env });')).toEqual([]);
        expect(inTest('Bun.spawn(["ls"], { env: { ...process.env, X: "1" } });')).toEqual([]);
        expect(inTest('const env = process.env; Bun.spawn(["ls"], { env });')).toEqual([]);
        expect(inTest('Bun.spawn({ cmd: ["ls"], env: process.env });')).toEqual([]);
    });

    test("does not guess about options it cannot see into", () => {
        expect(inTest('Bun.spawn(["ls"], opts);')).toEqual([]);
        expect(inTest('Bun.spawn(["ls"], { ...base, stdout: "pipe" });')).toEqual([]);
        expect(inTest('Bun.spawn(["ls"], withEnv({ stdout: "pipe" }));')).toEqual([]);
    });

    test("flags node:child_process calls without env, but only when the module is imported", () => {
        expect(inTest(`${CP}spawnSync("ls", ["-la"], { encoding: "utf8" });`)).toContain("test-spawn-needs-env");
        expect(inTest(`${CP}execSync("ls");`)).toContain("test-spawn-needs-env");
        expect(inTest(`${CP}spawnSync("ls", ["-la"], { encoding: "utf8", env: process.env });`)).toEqual([]);
        // A bare spawn() from somewhere else (a local helper, a mock) is not the rule's business.
        expect(inTest('spawnSync("ls", ["-la"], { encoding: "utf8" });')).toEqual([]);
    });

    test("stays out of production files and honours the suppression comment", () => {
        expect(rules('Bun.spawnSync(["ls"]);', "src/foo.ts")).toEqual([]);
        expect(inTest('// lint-rules-ignore: child writes nothing\nBun.spawnSync(["ls"]);')).toEqual([]);
    });

    test("the literal rules stay off in test files even though the spawn rule runs there", () => {
        expect(inTest('const p = "/tmp/x"; Bun.spawnSync(["ls"], { env: process.env });')).toEqual([]);
    });
});

describe("the biome.json override that disabled plugins for tests", () => {
    /**
     * biome.json carries `{"includes": ["**\/*.test.ts", …], "plugins": []}`, so
     * the GritQL rules never ran on tests. Test files legitimately hardcode
     * /tmp paths and call prompt backends directly; without this the checker
     * reported 300+ findings the originals allowed by design.
     */
    test("skips the same files", () => {
        expect(pluginsDisabledFor("src/foo.test.ts")).toBe(true);
        expect(pluginsDisabledFor("src/foo.test.tsx")).toBe(true);
        expect(pluginsDisabledFor("src/__tests__/foo.ts")).toBe(true);
        expect(pluginsDisabledFor("src/foo.data.ts")).toBe(true);
        expect(pluginsDisabledFor("src/foo.ts")).toBe(false);
    });

    test("a /tmp literal in a test file is not reported", () => {
        expect(rules('const p = "/tmp/x";', "src/foo.test.ts")).toEqual([]);
    });
});

describe("tsx and plain js", () => {
    test("parses .tsx", () => {
        expect(rules('const C = () => <div data-p="/tmp/x" />;', "src/c.tsx")).toContain("no-hardcoded-tmp");
    });

    test("parses every extension the file lister passes in", () => {
        // langFor and targetFiles must agree: a tracked .mts or .cts that one
        // accepts and the other never lists bypasses all six rules.
        for (const file of ["src/a.ts", "src/a.tsx", "src/a.mts", "src/a.cts", "src/a.js", "src/a.mjs", "src/a.cjs"]) {
            expect(rules('const p = "/tmp/x";', file)).toContain("no-hardcoded-tmp");
        }
    });

    test("ignores non-source files", () => {
        expect(rules('const p = "/tmp/x";', "README.md")).toEqual([]);
    });
});

describe("no-sub-100ms-interval", () => {
    test("flags a timer under 100 ms and leaves 100 ms and above alone", () => {
        expect(rules("setInterval(tick, 50);")).toContain("no-sub-100ms-interval");
        expect(rules("const t = setInterval(() => poll(), 20);")).toContain("no-sub-100ms-interval");
        expect(rules("globalThis.setInterval(tick, 0);")).toContain("no-sub-100ms-interval");
        expect(rules("setInterval(tick, 100);")).toEqual([]);
        expect(rules("setInterval(tick, 2_000);")).toEqual([]);
        expect(rules("setTimeout(tick, 20);")).toEqual([]);
    });

    test("a computed delay is not judged, and a suppression names the reason", () => {
        expect(rules("setInterval(tick, opts.pollMs);")).toEqual([]);
        expect(rules("setInterval(tick, 60 * 60 * 1000);")).toEqual([]);
        expect(rules("// lint-rules-ignore: spinner frame rate\nsetInterval(spin, 80);")).toEqual([]);
    });

    test("a delay bound to a sub-100 ms constant is still a violation", () => {
        expect(rules("const ms = 10;\nsetInterval(tick, ms);")).toContain("no-sub-100ms-interval");
        expect(rules("const DEFAULT_TICK_MS = 10;\nsetInterval(tick, DEFAULT_TICK_MS);")).toContain(
            "no-sub-100ms-interval"
        );
        expect(rules("const ms = 200;\nsetInterval(tick, ms);")).toEqual([]);
    });
});

describe("no-sync-poll-loop", () => {
    test("flags sleepSync inside any loop, bare or on Bun", () => {
        expect(rules("while (!done()) { Bun.sleepSync(50); }")).toContain("no-sync-poll-loop");
        expect(rules("for (let i = 0; i < 5; i++) { sleepSync(50); }")).toContain("no-sync-poll-loop");
        expect(rules("do { Bun.sleepSync(1); } while (busy());")).toContain("no-sync-poll-loop");
        expect(rules("for (const step of steps) { run(step); if (gap) { Bun.sleepSync(gap); } }")).toContain(
            "no-sync-poll-loop"
        );
    });

    test("leaves a one-off sleepSync and an async loop alone", () => {
        expect(rules("Bun.sleepSync(400);")).toEqual([]);
        expect(rules("async function wait() { while (!done()) { await Bun.sleep(50); } }")).toEqual([]);
        expect(rules("// lint-rules-ignore: bounded retry\nfor (;;) { Bun.sleepSync(5); }")).toEqual([]);
    });
});

describe("no-raw-clack-import", () => {
    test("flags @clack/prompts in every import shape, in a source file and a test file", () => {
        for (const source of [
            'import * as p from "@clack/prompts";',
            'import { select, isCancel } from "@clack/prompts";',
            'import type { Option } from "@clack/prompts";',
            'export { spinner } from "@clack/prompts";',
            'const { confirm } = await import("@clack/prompts");',
        ]) {
            expect({ source, rules: rules(source) }).toEqual({ source, rules: ["no-raw-clack-import"] });
            expect({ source, rules: rules(source, "src/example.test.ts") }).toEqual({
                source,
                rules: ["no-raw-clack-import"],
            });
        }
    });

    test("only the facade and its backends may import it; @clack/core is another module", () => {
        const source = 'import * as clack from "@clack/prompts";';
        expect(rules(source, "src/utils/prompts/p/clack-backend.ts")).toEqual([]);
        expect(rules(source, "src/utils/prompts/p/__tests__/clack-backend.test.ts")).toEqual([]);
        expect(rules(source, "src/meetings/commands/listen.ts")).toEqual(["no-raw-clack-import"]);
        expect(rules(source, "src/meetings/commands/other.ts")).toEqual(["no-raw-clack-import"]);
        expect(rules('import * as p from "@genesiscz/utils/prompts/p";')).toEqual([]);
        expect(rules('import { Prompt } from "@clack/core";')).toEqual([]);
        expect(rules('log.info("moved off @clack/prompts");')).toEqual([]);
    });
});

describe("no-local-work-door", () => {
    test("flags the local door's calls in every import shape", () => {
        for (const source of [
            'import { callWorkHere } from "./doors/service";',
            'import { depositWorkHere, workServiceDoor } from "../doors/service";',
            'export { callWorkHere } from "./doors/service";',
            'import * as door from "./doors/service";',
            'const { callWorkHere } = await import("@app/work/doors/service");',
            'export * from "@app/work/doors/service";',
            'export * as door from "./doors/service.ts";',
            'const door = require("@app/work/doors/service");',
            'const door = require ("@app/work/doors/service");',
            'const door = require(/* the door */ "@app/work/doors/service");',
            'const door = await import(\n    // the door\n    "./doors/service"\n);',
            'export * /* all */ from "./doors/service";',
        ]) {
            expect({ source, rules: rules(source, "src/work/example.ts") }).toEqual({
                source,
                rules: ["no-local-work-door"],
            });
        }
    });

    test("the doors, the hosts and serve keep it, and the other names of the module are free", () => {
        const source = 'import { callWorkHere } from "../../doors/service";';

        for (const file of ["src/work/doors/index.ts", "src/work/hosts/server.ts", "src/work/lib/server/serve.ts"]) {
            expect({ file, rules: rules(source, file) }).toEqual({ file, rules: [] });
        }

        expect(rules('import { workServiceDoor } from "../../doors/service";')).toEqual([]);
        expect(rules('import { callWorkDoor } from "./doors";')).toEqual([]);
    });

    test("a type-only declaration is erased, so it is free", () => {
        for (const source of [
            'export type * from "@app/work/doors/service";',
            'export type * as door from "./doors/service";',
            'import type * as door from "./doors/service";',
            'import type { callWorkHere } from "./doors/service";',
            'export type { callWorkHere } from "./doors/service";',
            'type Door = typeof import("@app/work/doors/service");',
        ]) {
            expect({ source, rules: rules(source, "src/work/example.ts") }).toEqual({ source, rules: [] });
        }
    });
});

describe("no-process-tool-spawn", () => {
    test("flags ps, lsof and pgrep in every spawn shape", () => {
        for (const source of [
            'exec(["ps", "-axo", "pid=,command="]);',
            'Bun.spawnSync(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN"]);',
            'runCommand(["pgrep", "-P", String(pid)]);',
            'spawnSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" });',
            'childProcess.execFileSync("lsof", ["-p", "1"]);',
            'execSync("pgrep -f claude");',
            'execSync("/bin/ps -ax");',
            "await $`/usr/sbin/lsof -nP`;",
            "await $`ps -axo pid=`;",
            'Bun.spawn(["/bin/ps", "-p", String(pid), "-o", "command="]);',
            'const lsofBinary = process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof";',
            'Bun.spawnSync({ cmd: ["pgrep", "-fl", "cloudflared"], stdout: "pipe" });',
            'Bun.spawnSync(["env", "LC_ALL=C", "ps", "-axo", "pid="]);',
            'probeRun("listeners", "lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"]);',
            'probeRun("processes", "env", ["LC_ALL=C", "ps", "-axo", COLUMNS]);',
            'deps.run("ps", ["-Ao", "pid=,rss="]);',
            'const lsof = Bun.which("lsof");',
            'Bun.spawn(["sh", "-c", "ps -ax"]);',
            'Bun.spawn(["sh", "-c", " /bin/ps -ax"]);',
            'spawnSync("sh", ["-c", "lsof -nP"]);',
            'childProcess.spawn("/bin/bash", ["-lc", "pgrep -f server"]);',
            'Bun.spawn({ cmd: ["env", "LC_ALL=C", "zsh", "-c", "ps -ax"] });',
        ]) {
            expect({ source, rules: rules(source) }).toEqual({ source, rules: ["no-process-tool-spawn"] });
        }
    });

    test("one line is one finding, however many shapes it holds", () => {
        expect(
            rules('const lsof = Bun.which("lsof") ?? (existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : null);')
        ).toEqual(["no-process-tool-spawn"]);
    });

    test("leaves other programs, log text and a bare string alone", () => {
        expect(rules('exec(["git", "status"]);')).toEqual([]);
        expect(rules('log.debug("ps -axo did not exit cleanly");')).toEqual([]);
        expect(rules('spawnSync("psql", ["-c", "select 1"]);')).toEqual([]);
        expect(rules('const program = "ps";')).toEqual([]);
        expect(rules('this.run(["ps", "--filter", "name=db"]);')).toEqual([]);
        expect(rules('program.command("ps").description("list running artifacts");')).toEqual([]);
        expect(rules('Bun.spawnSync(["env", "LC_ALL=C", "git", "status"]);')).toEqual([]);
        expect(rules('const docs = "/usr/share/man/man1/ps.1";')).toEqual([]);
        expect(rules('Bun.spawn(["sh", "-c", "echo ps"]);')).toEqual([]);
        expect(rules('spawnSync("sh", ["ps", "-c", "echo ok"]);')).toEqual([]);
    });

    test("the process layer and the benchmarks may spawn them, and a suppression names the reason", () => {
        const source = 'Bun.spawnSync(["ps", "-axo", "pid="]);';
        expect(rules(source, "src/utils/process/ps.ts")).toEqual([]);
        expect(rules(source, "scripts/benchmarks/process/process-child.ts")).toEqual([]);
        expect(rules(`// lint-rules-ignore: Linux fallback\n${source}`)).toEqual([]);
    });

    test("flags an import of the ps adapter outside the process layer, in every import shape", () => {
        for (const source of [
            'import { batchPsInfo } from "@genesiscz/utils/process/ps";',
            'import type { PsRow } from "@genesiscz/utils/process/ps";',
            `import * as ps from "${["@app", "utils/process/ps"].join("/")}";`,
            'import { listPsTable } from "../process/ps.ts";',
            'export { parseCpuTime } from "@genesiscz/utils/process/ps";',
            'const { listPsRows } = await import("@genesiscz/utils/process/ps");',
        ]) {
            expect({ source, rules: rules(source) }).toEqual({ source, rules: ["no-process-tool-spawn"] });
        }
    });

    test("the process layer, the benchmarks and tests may import the ps adapter, and another ps module is not it", () => {
        const source = 'import { batchPsInfo } from "@genesiscz/utils/process/ps";';
        expect(rules(source, "src/utils/process/processes.ts")).toEqual([]);
        expect(rules('import { batchPsInfo } from "./ps";', "src/utils/process/processes.ts")).toEqual([]);
        expect(rules(source, "scripts/benchmarks/process/process-child.ts")).toEqual([]);
        expect(rules(source, "src/port/__tests__/scanner.test.ts")).toEqual([]);
        expect(rules('import { runningTurnPids } from "./ps";', "src/utils/worker/turns.ts")).toEqual([]);
        expect(rules('import { readProcessRows } from "@genesiscz/utils/process/processes";')).toEqual([]);
        expect(rules('import { captureSync } from "@genesiscz/utils/process/capture";')).toEqual([]);
    });
});

/**
 * A fake tool the wrapper starts, made once per body and kept: a new script per run, deleted with the run's folder,
 * was one of the executables syspolicyd crashed on when the Mac froze on 2026-10-14.
 */
const fakeTool = keptExecutable;

describe("lint-changed wrapper dispatch", () => {
    test("Swift-only and empty diffs still run repo rules while Biome remains scoped", () => {
        const dir = mkdtempSync(join(tmpdir(), "lint-changed-"));
        const trace = join(dir, "trace");
        const bun = fakeTool(
            "bun",
            '#!/bin/sh\nprintf "bun %s\\n" "$*" >> "$LINT_TRACE"\nexit "${FAKE_BUN_EXIT:-0}"\n'
        );
        const biome = fakeTool("biome", '#!/bin/sh\nprintf "biome %s\\n" "$*" >> "$LINT_TRACE"\n');
        const run = (args: string[], extraEnv: Record<string, string> = {}) =>
            spawnSync(args[0]!, args.slice(1), {
                cwd: dir,
                encoding: "utf8",
                env: {
                    ...process.env,
                    PATH: `${dirname(bun)}:${process.env.PATH ?? ""}`,
                    LINT_TRACE: trace,
                    ...extraEnv,
                },
            });

        try {
            mkdirSync(join(dir, "scripts", "ci"), { recursive: true });
            mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
            cpSync(join(import.meta.dir, "lint-changed.sh"), join(dir, "scripts", "ci", "lint-changed.sh"));
            symlinkSync(biome, join(dir, "node_modules", ".bin", "biome"));
            expect(run(["git", "init", "-q"]).status).toBe(0);
            expect(run(["git", "config", "user.name", "Fixture User"]).status).toBe(0);
            expect(run(["git", "config", "user.email", "fixture@example.com"]).status).toBe(0);
            writeFileSync(join(dir, "Native.swift"), "let ready = true\n");
            expect(run(["git", "add", "Native.swift"]).status).toBe(0);
            expect(run(["git", "commit", "-qm", "base"]).status).toBe(0);
            const base = run(["git", "rev-parse", "HEAD"]).stdout.trim();

            writeFileSync(join(dir, "Native.swift"), "let ready = sem.wait()\n");
            const swiftOnly = run(["bash", "scripts/ci/lint-changed.sh", base]);
            expect(swiftOnly.status).toBe(0);
            expect(readFileSync(trace, "utf8")).toBe(`bun scripts/ci/lint-rules.ts --no-rosters --changed ${base}\n`);

            writeFileSync(trace, "");
            expect(run(["git", "add", "Native.swift"]).status).toBe(0);
            expect(run(["git", "commit", "-qm", "swift"]).status).toBe(0);
            const current = run(["git", "rev-parse", "HEAD"]).stdout.trim();
            const empty = run(["bash", "scripts/ci/lint-changed.sh", current]);
            expect(empty.status).toBe(0);
            expect(readFileSync(trace, "utf8")).toBe(
                `bun scripts/ci/lint-rules.ts --no-rosters --changed ${current}\n`
            );

            writeFileSync(trace, "");
            const crashed = run(["bash", "scripts/ci/lint-changed.sh", current], { FAKE_BUN_EXIT: "7" });
            expect(crashed.status).toBe(7);

            // A config-only change touches no source file, yet it can break any of them.
            writeFileSync(join(dir, "biome.json"), '{ "linter": { "enabled": true } }\n');
            expect(run(["git", "add", "biome.json"]).status).toBe(0);
            expect(run(["git", "commit", "-qm", "config"]).status).toBe(0);
            writeFileSync(trace, "");
            const configOnly = run(["bash", "scripts/ci/lint-changed.sh", current]);
            expect(configOnly.status).toBe(0);
            expect(readFileSync(trace, "utf8")).toBe(
                `bun run lint:biome\nbun scripts/ci/lint-rules.ts --no-rosters --changed ${current}\n`
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("no-raw-genesis-link", () => {
    test("flags a router link built outside the router utils", () => {
        expect(rules("const u = `https://genesis.tools/md/open?path=${p}`;", "src/agents/x.ts")).toContain(
            "no-raw-genesis-link"
        );
    });

    test("flags an app scheme link built by hand", () => {
        expect(rules("const u = `genesis-md://open?path=${p}`;", "src/gitlab/x.ts")).toContain("no-raw-genesis-link");
        expect(rules('const u = "genesis-tools://hub";', "src/hub/x.ts")).toContain("no-raw-genesis-link");
    });

    test("allows the router utils, which own the gate", () => {
        expect(rules('const u = "https://genesis.tools/t/";', "src/utils/browser-router/x.ts")).not.toContain(
            "no-raw-genesis-link"
        );
    });
});

describe("no-tool-command-in-utils", () => {
    const rule = "no-tool-command-in-utils";

    test("flags a toolCommand call and a written-out tools command under src/utils", () => {
        expect(rules('const h = `run ${toolCommand("question show")} <id>`;', "src/utils/x/a.ts")).toContain(rule);
        expect(rules('const h = suggestCommand("tools notify", {});', "src/utils/x/a.ts")).toContain(rule);
        expect(rules('const h = "run `tools json2md build` again";', "src/utils/x/a.ts")).toContain(rule);
    });

    test("flags a computed tool name: a suggestEnumFlag call and a template whose next word is written out", () => {
        const enumFlag = 'const h = suggestEnumFlag(`tools ${name} history`, "--format", ["a"]);';
        expect(rules(enumFlag, "src/utils/x/a.ts")).toContain(rule);
        expect(rules('const h = suggestEnumFlag(tool, "--format", ["a"]);', "src/utils/x/a.ts")).not.toContain(rule);
        expect(rules("const h = `Run \\`tools ${name} history index\\` once`;", "src/utils/x/a.ts")).toContain(rule);
        expect(rules("const h = `tail the log: tools ${key} ${verb} attach`;", "src/utils/x/a.ts")).toContain(rule);
        expect(rules("const h = `tools ${name}${verb}`;", "src/utils/x/a.ts")).not.toContain(rule);
        expect(rules('const h = `after tools ${args.join(" ")}`;', "src/utils/x/a.ts")).not.toContain(rule);
        expect(rules(enumFlag, "src/utils/genesis-tools/tools/suggest.ts")).not.toContain(rule);
    });

    test("passes prose, comments, hints.ts and code outside src/utils", () => {
        expect(rules('const h = "the tools are slow";', "src/utils/x/a.ts")).not.toContain(rule);
        expect(rules("// run tools json2md build\nconst a = 1;", "src/utils/x/a.ts")).not.toContain(rule);
        expect(rules('const h = toolCommand("say");', "src/utils/genesis-tools/tools/hints.ts")).not.toContain(rule);
        expect(rules('const h = toolCommand("say");', "src/notify/index.ts")).not.toContain(rule);
    });

    test("allows command text in every file of src/utils/genesis-tools/tools/, and in no other util", () => {
        const command = 'export const c = () => toolCommand("ai accounts list");';
        expect(rules(command, "src/utils/genesis-tools/tools/ai.ts")).not.toContain(rule);
        expect(
            rules('export const c = () => suggestCommand("tools jev", {});', "src/utils/genesis-tools/tools/suggest.ts")
        ).not.toContain(rule);
        expect(rules(command, "src/utils/genesis-tools/probe.ts")).toContain(rule);
        expect(rules(command, "src/utils/ai/accounts.ts")).toContain(rule);
    });

    test("every ratchet entry still names a command, so a migrated file leaves the list", async () => {
        const stale: string[] = [];

        for (const file of TOOL_COMMAND_RATCHET) {
            const root = parse(file.endsWith(".tsx") ? Lang.Tsx : Lang.TypeScript, await Bun.file(file).text()).root();
            const literals = root.findAll({ rule: { any: [{ kind: "string" }, { kind: "template_string" }] } });

            if (!literals.some((node) => namesToolCommand(node.text(), node))) {
                stale.push(file);
            }
        }

        expect(stale).toEqual([]);
    });
});

describe("no-static-readme-import", () => {
    const rule = "no-static-readme-import";

    test("flags a static import or re-export of the README module, by alias or by relative path", () => {
        expect(rules('import { printReadmeAndExit } from "@genesiscz/utils/readme";', "src/x/index.ts")).toContain(
            rule
        );
        // The legacy alias is built from parts, so the package-boundary guard does not read this fixture as an import.
        const legacyAlias = ["@app", "utils/readme.ts"].join("/");
        expect(rules(`import { printReadmeAndExit } from "${legacyAlias}";`, "src/x/index.ts")).toContain(rule);
        expect(rules('export { printReadmeAndExit } from "@genesiscz/utils/readme";', "src/x/a.ts")).toContain(rule);
        expect(rules('import "@genesiscz/utils/readme";', "src/x/index.ts")).toContain(rule);
    });

    test("resolves a relative specifier against the importing file", () => {
        // checkSource parses without a file name of its own, so this goes through rules() to prove it passes the path.
        expect(rules('import { a } from "../readme";', "src/utils/cli/a.ts")).toContain(rule);
        expect(rules('import { a } from "../utils/readme.ts";', "src/x/index.ts")).toContain(rule);
        expect(staticallyImportsReadme('import { a } from "../readme";', "src/utils/cli/a.ts")).toBe(true);
        expect(staticallyImportsReadme('import { a } from "../utils/readme.ts";', "src/x/index.ts")).toBe(true);
        expect(staticallyImportsReadme('import { a } from "./readme";', "src/x/lib/a.ts")).toBe(false);
    });

    test("passes the dynamic import, a type-only import and other modules named readme", () => {
        expect(rules('const m = await import("@genesiscz/utils/readme");', "src/x/index.ts")).not.toContain(rule);
        expect(rules('import type { X } from "@genesiscz/utils/readme";', "src/x/index.ts")).not.toContain(rule);
        expect(rules('import { a } from "./readme";', "src/x/lib/a.ts")).not.toContain(rule);
        expect(rules('import { a } from "@genesiscz/utils/readme-flag";', "src/x/index.ts")).not.toContain(rule);
    });
});

describe("no-canvas-import-outside-owner", () => {
    const rule = "no-canvas-import-outside-owner";

    test("flags a value import or re-export of the canvas addon outside its owner", () => {
        expect(rules('import { createCanvas } from "@napi-rs/canvas";', "src/control/lib/a.ts")).toContain(rule);
        expect(rules('import { type Canvas, loadImage } from "@napi-rs/canvas";', "src/utils/image/a.ts")).toContain(
            rule
        );
        expect(rules('import { type Canvas } from "@napi-rs/canvas";', "src/x/a.ts")).toContain(rule);
        expect(rules('export { createCanvas } from "@napi-rs/canvas";', "src/x/a.ts")).toContain(rule);
        expect(rules('import "@napi-rs/canvas";', "src/x/a.ts")).toContain(rule);
    });

    test("passes the owner, a type-only import, tests, a dynamic import and other packages", () => {
        expect(rules('import { createCanvas } from "@napi-rs/canvas";', "src/utils/image/canvas.ts")).not.toContain(
            rule
        );
        expect(rules('import type { Canvas } from "@napi-rs/canvas";', "src/control/lib/a.ts")).not.toContain(rule);
        expect(rules('import { createCanvas } from "@napi-rs/canvas";', "src/x/a.test.ts")).not.toContain(rule);
        expect(rules('const m = await import("@napi-rs/canvas");', "src/x/a.ts")).not.toContain(rule);
        expect(staticallyImportsCanvas('import { a } from "@napi-rs/canvas-extra";')).toBe(false);
    });
});

describe("no-bun-only-import-meta", () => {
    const rule = "no-bun-only-import-meta";

    test("flags the line that broke tools clarity ui, and every Bun-only member, in shared and dashboard code", () => {
        const broke = 'const PASS_SCRIPT = path.join(import.meta.dir, "..", "compress", "daily-pass.ts");';
        expect(rules(broke, "src/utils/logger/daily-trigger.ts")).toContain(rule);
        for (const member of ["dir", "dirname", "filename", "path"]) {
            expect(rules(`const a = import.meta.${member};`, "src/clarity/ui/src/server.ts")).toContain(rule);
        }
        // The two dashboards whose sources live outside a `ui/` folder.
        expect(rules("const a = import.meta.dir;", "src/claude-history-dashboard/src/server.ts")).toContain(rule);
        expect(rules("const a = import.meta.dir;", "src/debugging-master/dashboard/src/server.ts")).toContain(rule);
    });

    test("passes module-dir.ts, tests, vite configs, import.meta.url and code no dashboard loads", () => {
        expect(rules("const a = import.meta.dir;", "src/utils/fs/module-dir.ts")).not.toContain(rule);
        expect(rules("const a = import.meta.dir;", "src/utils/x/a.test.ts")).not.toContain(rule);
        expect(rules("const a = import.meta.dirname;", "src/monitor/ui/vite.config.ts")).not.toContain(rule);
        expect(rules("const a = import.meta.url;", "src/utils/x/a.ts")).not.toContain(rule);
        expect(rules("const a = import.meta.dir;", "src/du/index.ts")).not.toContain(rule);
    });
});

describe("no-bare-require-in-utils", () => {
    const rule = "no-bare-require-in-utils";

    test("flags a bare require under src/utils, and passes createRequire, member calls and other folders", () => {
        expect(rules('function f() { return require("./x"); }', "src/utils/x/a.ts")).toContain(rule);
        expect(rules('const load = createRequire(import.meta.url); load("./x");', "src/utils/x/a.ts")).not.toContain(
            rule
        );
        expect(rules('const r = module.require("./x");', "src/utils/x/a.ts")).not.toContain(rule);
        expect(rules('const r = require("./x");', "src/du/index.ts")).not.toContain(rule);
    });

    test("every ratchet entry still calls require, so a migrated file leaves the list", async () => {
        const stale: string[] = [];

        for (const file of BARE_REQUIRE_RATCHET) {
            const root = parse(Lang.TypeScript, await Bun.file(file).text()).root();
            const calls = root.findAll({
                rule: { kind: "call_expression", has: { field: "function", regex: "^require$" } },
            });

            if (calls.length === 0) {
                stale.push(file);
            }
        }

        expect(stale).toEqual([]);
    });
});

describe("no-aiconfig-import", () => {
    const rule = "no-aiconfig-import";

    test("flags a static, a type-only, a re-exported and a dynamic import of the retired facade and its projection", () => {
        expect(rules('import { AIConfig } from "@genesiscz/utils/ai/AIConfig";', "src/x/a.ts")).toContain(rule);
        expect(rules('import type { AIConfig } from "../AIConfig";', "src/utils/ai/x.ts")).toContain(rule);
        expect(rules('export { AIConfig } from "./AIConfig";', "src/utils/ai/index.ts")).toContain(rule);
        expect(rules('const m = await import("@genesiscz/utils/ai/AIConfig.ts");', "src/x/a.ts")).toContain(rule);
        expect(rules('import { projectToV3 } from "./config/store-bridge";', "src/utils/ai/x.ts")).toContain(rule);
        expect(rules('import { toV3Account } from "./v3-adapter";', "src/utils/ai/config/x.ts")).toContain(rule);
    });

    test("passes the store, account-ops and the v3 type names that outlive the facade", () => {
        expect(
            rules('import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";', "src/x/a.ts")
        ).not.toContain(rule);
        expect(
            rules('import { patchAccount } from "@genesiscz/utils/ai/config/account-ops";', "src/x/a.ts")
        ).not.toContain(rule);
        expect(
            rules('import type { AIConfigData } from "@genesiscz/utils/config/ai.types";', "src/x/a.ts")
        ).not.toContain(rule);
        expect(rules('const m = await import("./AiConfigStore");', "src/x/a.ts")).not.toContain(rule);
    });

    test("every ratchet entry still imports a retired module, so a deleted file leaves the list", async () => {
        const stale: string[] = [];

        // Checked under another path: the listed path itself is exempt from the rule.
        for (const file of AI_CONFIG_IMPORT_RATCHET) {
            const source = await Bun.file(file)
                .text()
                .catch(() => "");

            if (!rules(source, "src/ratchet-probe.ts").includes(rule)) {
                stale.push(file);
            }
        }

        expect(stale).toEqual([]);
    });
});

describe("no-pricing-steps-outside-priced-usage", () => {
    const rule = "no-pricing-steps-outside-priced-usage";

    test("flags a pricing step outside the priced-usage module, and passes its owners, tests and priceUsage", () => {
        expect(rules("const e = priceFor(model, table);", "src/hub/lib/x.ts")).toContain(rule);
        expect(rules("const p = resolvePrice(entry, {});", "src/utils/agent-sessions/x.ts")).toContain(rule);
        expect(rules("const f = priceForCandidates(models, table);", "src/ai-spend/lib/x.ts")).toContain(rule);
        expect(rules("const p = resolvePrice(entry, {});", "src/utils/ai/usage/spend/priced-usage.ts")).not.toContain(
            rule
        );
        expect(rules("const e = priceFor(model, table);", "src/utils/ai/usage/spend/pricing.ts")).not.toContain(rule);
        expect(rules("const e = priceFor(model, table);", "src/utils/ai/usage/spend/x.test.ts")).not.toContain(rule);
        expect(rules("const q = priceUsage(usage);", "src/hub/lib/x.ts")).not.toContain(rule);
    });
});

describe("no-transcript-format-outside-readers", () => {
    const rule = "no-transcript-format-outside-readers";

    test("flags a record type or a raw-line probe outside the readers, and passes the readers and other chat formats", () => {
        expect(rules('if (row.type === "continued-in") {}', "src/claude/lib/x.ts")).toContain(rule);
        expect(rules('const at = text.indexOf(\'"type":"turn_context"\');', "src/hub/lib/x.ts")).toContain(rule);
        expect(rules('if (line.includes(\'"type":"user"\')) {}', "src/agents/lib/hooks/x.ts")).toContain(rule);
        expect(
            rules('if (row.type === "continued-in") {}', "src/utils/agent-sessions/readers/claude.ts")
        ).not.toContain(rule);
        // An LLM chat message is not a transcript record, and a bare role names nothing provider-specific.
        expect(rules('const m = \'{"role":"user","content":"hi"}\';', "src/jev/lib/x.ts")).not.toContain(rule);
        expect(rules('const role = "assistant";', "src/ask/lib/x.ts")).not.toContain(rule);
    });

    test("flags the Claude change parse's raw-line probes outside the readers, not a bare API block type", () => {
        expect(rules("const MARKERS = ['\"promptId\"', '\"tool_use\"'];", "src/hub/lib/x.ts")).toContain(rule);
        expect(rules("const marker = '\"file-history-';", "src/hub/lib/x.ts")).toContain(rule);
        expect(rules('const probe = `"promptId":"${turn}"`;', "src/agents/lib/changes/x.ts")).toContain(rule);
        expect(
            rules("const MARKERS = ['\"promptId\"', '\"file-history-'];", "src/utils/agent-sessions/readers/claude.ts")
        ).not.toContain(rule);
        expect(rules('if (block.type === "tool_use") {}', "src/ask/lib/x.ts")).not.toContain(rule);
        expect(
            rules('switch (msg.type) { case "file-history-snapshot": break; }', "src/utils/agents/x.ts")
        ).not.toContain(rule);
    });

    test("every ratchet entry still names the transcript format, so a migrated file leaves the list", async () => {
        const stale: string[] = [];

        for (const file of TRANSCRIPT_FORMAT_RATCHET) {
            const root = parse(file.endsWith(".tsx") ? Lang.Tsx : Lang.TypeScript, await Bun.file(file).text()).root();
            const literals = root.findAll({ rule: { any: [{ kind: "string" }, { kind: "template_string" }] } });

            if (!literals.some((node) => namesTranscriptFormat(node.text()))) {
                stale.push(file);
            }
        }

        expect(stale).toEqual([]);
    });
});

describe("the agent and model ratchet rules (❓ DECISION 22 b)", () => {
    test("each rule flags its shape outside the owners and passes the owner and a look-alike", () => {
        const cases: { rule: string; hit: [string, string]; owner?: [string, string]; miss: [string, string] }[] = [
            {
                rule: "no-hand-built-claude-home",
                hit: ['const p = join(homedir(), ".claude", "projects");', "src/hub/lib/x.ts"],
                owner: ['const p = join(homedir(), ".claude");', "src/utils/providers/session-paths.ts"],
                miss: ['const p = join(repoRoot, ".claude", "rules");', "src/hub/lib/x.ts"],
            },
            {
                rule: "no-hand-built-codex-grok-home",
                hit: ['const p = join(homedir(), ".codex");', "src/hub/lib/x.ts"],
                owner: ['const p = join(homedir(), ".codex");', "src/utils/providers/session-paths.ts"],
                miss: ['const p = join(repoRoot, ".codex-review");', "src/hub/lib/x.ts"],
            },
            {
                rule: "no-model-id-literal-outside-catalog",
                hit: ['export const DEFAULT_MODEL = "claude-opus-5";', "src/ai/lib/x.ts"],
                owner: ['const id = "claude-opus-5-5";', "src/utils/ai/catalog/static.ts"],
                miss: ['const hint = "Try: opus, claude-sonnet-5-5, haiku";', "src/ai/lib/x.ts"],
            },
            {
                rule: "no-model-price-table",
                hit: ["const P = { opus: { input: 15, output: 75 } };", "src/ai-spend/lib/x.ts"],
                miss: ["const P = { opus: { ...base } };", "src/ai-spend/lib/x.ts"],
            },
            {
                rule: "no-effort-vocabulary-list",
                hit: ['export const E = ["low", "medium", "high", "xhigh"] as const;', "src/utils/worker/x.ts"],
                owner: ['export const E = ["low", "high", "xhigh"];', "src/utils/ai/catalog/efforts.ts"],
                miss: ['const args = ["--effort", "xhigh", "--yes"];', "src/claude/lib/x.ts"],
            },
            {
                rule: "no-harness-name-branch",
                hit: ['if (node.harness === "claude") {}', "src/hub/lib/x.ts"],
                owner: ['if (kind === "codex") {}', "src/utils/agent-sessions/x.ts"],
                miss: ['if (theme.name === "claude") {}', "src/hub/lib/x.ts"],
            },
            {
                rule: "no-hook-payload-read",
                hit: ["const t = payload.raw.transcript_path;", "src/agents/lib/hooks/x.ts"],
                owner: ["const t = raw.transcript_path;", "src/agents/lib/hooks/payload.ts"],
                miss: ['const fixture = { transcript_path: "/x.jsonl" };', "src/agents/lib/hooks/x.ts"],
            },
            {
                rule: "no-agent-name-in-command-match",
                hit: ["const live = /claude/i.test(process.command);", "src/question/lib/x.ts"],
                owner: ["const live = /claude/i.test(process.command);", "src/utils/process/classify.ts"],
                miss: ['const t = text.includes("claude");', "src/timely/x.ts"],
            },
            {
                rule: "no-proxy-provider-branch",
                hit: ['if (account.provider === "grok-subscription") {}', "src/ai-proxy/lib/x.ts"],
                owner: ['if (account.provider === "grok-subscription") {}', "src/ai-proxy/lib/providers/x.ts"],
                miss: ['if (format === "openai") {}', "src/ai-proxy/lib/x.ts"],
            },
        ];

        for (const { rule, hit, owner, miss } of cases) {
            expect({ rule, found: rules(...hit).includes(rule) }).toEqual({ rule, found: true });
            expect({ rule, miss: rules(...miss).includes(rule) }).toEqual({ rule, miss: false });

            if (owner) {
                expect({ rule, owner: rules(...owner).includes(rule) }).toEqual({ rule, owner: false });
            }
        }
    });

    test("standalone home templates are native roots, while repository-relative templates are not", () => {
        for (const provider of ["claude", "codex", "grok"]) {
            const rule = provider === "claude" ? "no-hand-built-claude-home" : "no-hand-built-codex-grok-home";

            for (const home of ["homedir()", "env.paths.getHome()", "home"]) {
                const source = `const root = \`\${${home}}/.${provider}\`;`;
                expect(rules(source)).toContain(rule);
                expect(rules(source, "src/utils/providers/session-paths.ts")).not.toContain(rule);
            }

            const repositorySource = `const root = \`\${repoRoot}/.${provider}\`;`;
            expect(rules(repositorySource)).not.toContain(rule);
        }
    });

    test("hook payload reads include destructuring and literal indexes, but not payload construction", () => {
        const rule = "no-hook-payload-read";
        const file = "src/agents/lib/hooks/example.ts";
        const owner = "src/agents/lib/hooks/payload.ts";

        for (const source of [
            "const { transcript_path } = payload.raw;",
            "const { tool_input: input } = payload.raw;",
            "const { tool_response = {} } = payload.raw;",
            "({ hook_event_name: event } = payload.raw);",
            "const { toolInput } = payload.raw;",
            "const { raw: { toolInput } } = payload;",
            'const { ["tool_input"]: input } = payload.raw;',
            'const input = payload.raw["tool_input"];',
            "const input = payload.raw['toolInput'];",
            'const input = payload["raw"].toolInput;',
        ]) {
            expect(rules(source, file)).toContain(rule);
            expect(rules(source, owner)).not.toContain(rule);
        }

        for (const source of [
            'const payload = { transcript_path: "/fixture.jsonl", tool_input: {} };',
            "const { unrelated: tool_input } = config;",
            "const { toolInput } = config;",
            'const input = config["toolInput"];',
        ]) {
            expect(rules(source, file)).not.toContain(rule);
        }
    });

    test("statusline raw fields are flagged in all read forms", () => {
        const file = "src/ai-spend/lib/reports/statusline.ts";
        for (const source of [
            "const id = raw.session_id;",
            'const c = raw["context_window"];',
            "const { session_id } = raw;",
        ]) {
            expect(rules(source, file)).toContain("no-statusline-payload-read");
        }
        expect(rules("const id = other.session_id;", file)).not.toContain("no-statusline-payload-read");
    });

    test("harness, payload and process diagnostics name their migration owner", () => {
        for (const [source, owner] of [
            ['if (node.harness === "claude") {}', "ProviderPlugin or NativeSessionReader"],
            ["const input = payload.raw.tool_input;", "src/agents/lib/hooks/payload.ts"],
            ["const live = /claude/i.test(process.command);", "src/utils/process/classify.ts"],
        ]) {
            const findings = checkSource("src/example.ts", source);
            expect(findings).toHaveLength(1);
            expect(findings[0].message).toContain(owner);
            expect(findings[0].message).not.toContain("PROBE");
        }
    });

    test("process match methods use the regex and command in their actual positions", () => {
        const rule = "no-agent-name-in-command-match";

        for (const source of [
            "process.command.match(/claude/i);",
            "process.command.search(/codex/);",
            "/grok/.test(process.command);",
        ]) {
            expect(rules(source)).toContain(rule);
            expect(rules(source, "src/utils/process/classify.ts")).not.toContain(rule);
        }

        expect(rules("text.match(/claude/i);")).not.toContain(rule);
        expect(rules("process.command.search(/editor/);")).not.toContain(rule);
    });

    test("established lists reject additions, including a new offender, but allow removals and initialization", () => {
        const list = (files: string[]) =>
            `export const EXAMPLE_RATCHET = new Set<string>(${SafeJSON.stringify(files)});`;
        const source = 'const id = "claude-opus-5";';
        expect(rules(source, "src/new-offender.ts")).toContain("no-model-id-literal-outside-catalog");
        expect(ratchetAdditions(list(["src/old.ts"]), list(["src/old.ts", "src/new-offender.ts"]))).toEqual([
            "EXAMPLE_RATCHET: src/new-offender.ts",
        ]);
        expect(ratchetAdditions(list(["src/old.ts"]), list([]))).toEqual([]);
        expect(ratchetAdditions("", list(["src/old.ts"]))).toEqual([]);
        expect(() => ratchetAdditions(list([]), "const EXAMPLE_RATCHET = loadExemptions();")).toThrow(
            "literal new Set"
        );
    });

    test("empty constructor ratchets reject growth and accept equivalent empty literals", () => {
        for (const kind of ["Set", "Map"]) {
            const empty = `const EXAMPLE_RATCHET = new ${kind}();`;
            const literal = `const EXAMPLE_RATCHET = new ${kind}([]);`;
            const entry = kind === "Set" ? '"src/new.ts"' : '["src/new.ts", 1]';
            const grown = `const EXAMPLE_RATCHET = new ${kind}([${entry}]);`;
            expect(ratchetAdditions(empty, literal)).toEqual([]);
            expect(ratchetAdditions(literal, empty)).toEqual([]);
            expect(ratchetAdditions(empty, grown)).toEqual(["EXAMPLE_RATCHET: src/new.ts"]);
            expect(ratchetAdditions(`const EXAMPLE_RATCHET = new ${kind}(/* empty */);`, literal)).toEqual([]);
            expect(() => ratchetAdditions(empty, `const EXAMPLE_RATCHET = new ${kind}(external);`)).toThrow("literal");
            expect(() => ratchetAdditions(empty, `const EXAMPLE_RATCHET = new ${kind}([], external);`)).toThrow(
                "literal"
            );
        }
        expect(() => ratchetAdditions("", "const EXAMPLE_RATCHET = new WeakMap();")).toThrow("literal");
    });

    test("changing any imported ratchet rescans an unchanged offender and rejects growth against the base", () => {
        const dir = mkdtempSync(join(tmpdir(), "lint-ratchet-"));
        const run = (args: string[]) => {
            const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
                cwd: dir,
                encoding: "utf8",
                env: { ...process.env },
            });
            expect(result.status, result.stderr).toBe(0);
            return result.stdout.trim();
        };
        const inputs = [
            "app-check-ratchet.ts",
            "agent-context-ratchet.ts",
            "harness-ratchet.ts",
            "model-facts-ratchet.ts",
            "native-home-ratchet.ts",
            "proxy-provider-ratchet.ts",
            "tool-command-ratchet.ts",
            "transcript-format-ratchet.ts",
        ];
        const list = (files: string[]) =>
            `export const EXAMPLE_RATCHET = new Set<string>(${SafeJSON.stringify(files)});`;

        try {
            mkdirSync(join(dir, "scripts/ci"), { recursive: true });
            mkdirSync(join(dir, "src"));
            writeFileSync(join(dir, "src/offender.ts"), 'const id = "claude-opus-5";');

            for (const file of inputs) {
                writeFileSync(join(dir, "scripts/ci", file), list(["src/offender.ts"]));
            }

            run(["init", "-q"]);
            run(["config", "user.name", "Fixture User"]);
            run(["config", "user.email", "fixture@example.com"]);
            run(["add", "--", "src/offender.ts", ...inputs.map((file) => `scripts/ci/${file}`)]);
            run(["commit", "-qm", "base"]);
            const base = run(["rev-parse", "HEAD"]);
            expect(changedFiles(base, { cwd: dir })).toEqual(new Set());
            writeFileSync(join(dir, "biome.json"), "{}");

            let previous = base;

            for (const file of inputs) {
                writeFileSync(join(dir, "scripts/ci", file), list([]));
                run(["add", "--", `scripts/ci/${file}`]);
                run(["commit", "-qm", "remove exemption"]);
                expect(changedFiles(previous, { cwd: dir })).toBeNull();
                if (file === inputs[0]) {
                    const automatic = spawnSync(
                        process.execPath,
                        [join(import.meta.dir, "lint-rules.ts"), "--no-rosters", "--changed", previous],
                        {
                            cwd: dir,
                            env: process.env,
                            encoding: "utf8",
                        }
                    );
                    // This tiny repository lacks the unrelated files named in the real ratchet tables.
                    expect(automatic.stdout, automatic.stderr).toMatch(/(?:OK \(|across )1 files/);
                    expect(automatic.stdout).not.toContain("src/offender.ts:");
                }
                previous = run(["rev-parse", "HEAD"]);
                const source = readFileSync(join(dir, "src/offender.ts"), "utf8");
                expect(rules(source, "src/offender.ts")).toContain("no-model-id-literal-outside-catalog");
            }

            // A roster definition is a rule: a tightened matcher reaches files nobody changed. The proposer is not.
            mkdirSync(join(dir, "scripts/ci/rosters"));
            writeFileSync(join(dir, "scripts/ci/rosters/example.definition.ts"), "export default {};");
            writeFileSync(join(dir, "scripts/ci/rosters/propose.ts"), "export {};");
            run(["add", "--", "scripts/ci/rosters/example.definition.ts"]);
            run(["commit", "-qm", "tighten a roster"]);
            expect(changedFiles(previous, { cwd: dir })).toBeNull();
            previous = run(["rev-parse", "HEAD"]);
            run(["add", "--", "scripts/ci/rosters/propose.ts"]);
            run(["commit", "-qm", "change the proposer"]);
            expect(changedFiles(previous, { cwd: dir })).toEqual(new Set(["scripts/ci/rosters/propose.ts"]));

            writeFileSync(join(dir, "scripts/ci/harness-ratchet.ts"), list(["src/offender.ts", "src/new.ts"]));
            run(["add", "--", "scripts/ci/harness-ratchet.ts"]);
            run(["commit", "-qm", "grow exemption"]);
            expect(() => changedFiles(base, { cwd: dir })).toThrow("EXAMPLE_RATCHET: src/new.ts");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 30_000);

    test("a local run sees edits on disk, and --no-rosters still refuses a grown roster manifest", () => {
        const dir = mkdtempSync(join(tmpdir(), "lint-worktree-"));
        const run = (args: string[]) => {
            const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
                cwd: dir,
                encoding: "utf8",
                env: { ...process.env },
            });
            expect(result.status, result.stderr).toBe(0);
            return result.stdout.trim();
        };

        try {
            mkdirSync(join(dir, "src"));
            mkdirSync(join(dir, "scripts/ci/rosters"), { recursive: true });
            writeFileSync(join(dir, "biome.json"), "{}");
            writeFileSync(join(dir, "src/clean.ts"), "export const a = 1;\n");
            writeFileSync(join(dir, "scripts/ci/rosters/rosters.json"), '{ "roster-a": { "src/one.ts": 1 } }\n');
            run(["init", "-q"]);
            run(["config", "user.name", "Fixture User"]);
            run(["config", "user.email", "fixture@example.com"]);
            run(["add", "--", "biome.json", "src/clean.ts", "scripts/ci/rosters/rosters.json"]);
            run(["commit", "-qm", "base"]);
            const base = run(["rev-parse", "HEAD"]);

            writeFileSync(join(dir, "src/clean.ts"), "export const a = 2;\n");
            writeFileSync(join(dir, "src/staged.ts"), "export const b = 1;\n");
            run(["add", "--", "src/staged.ts"]);
            expect(changedFiles(base, { cwd: dir })).toEqual(new Set());
            expect(changedFiles(base, { cwd: dir, workingTree: true })).toEqual(
                new Set(["src/clean.ts", "src/staged.ts"])
            );

            writeFileSync(join(dir, "scripts/ci/rosters/rosters.json"), '{ "roster-a": { "src/one.ts": 2 } }\n');
            run(["add", "--", "scripts/ci/rosters/rosters.json"]);
            run(["commit", "-qm", "grow a roster"]);
            const automatic = spawnSync(
                process.execPath,
                [join(import.meta.dir, "lint-rules.ts"), "--no-rosters", "--changed", base],
                { cwd: dir, env: process.env, encoding: "utf8" }
            );
            expect(automatic.status, automatic.stdout).not.toBe(0);
            expect(automatic.stderr).toContain("ratchet lists may only shrink (scripts/ci/rosters/rosters.json)");
            expect(automatic.stderr).toContain("roster-a: src/one.ts 1 → 2");

            // The full audit (`lint:rules --all`, or CI) refuses the same growth against its base.
            const full = spawnSync(process.execPath, [join(import.meta.dir, "lint-rules.ts"), "--ratchet-base", base], {
                cwd: dir,
                env: process.env,
                encoding: "utf8",
            });
            expect(full.status, full.stdout).not.toBe(0);
            expect(full.stderr).toContain("ratchet lists may only shrink (scripts/ci/rosters/rosters.json)");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 30_000);

    // The pre-push hook passes --tip: a pushed commit that breaks a rule must fail while a fix sits uncommitted on disk,
    // which let a push of two Swift rule errors pass on 2026-12-09 (w_r7j3kodn).
    test("a run over a few changed files does not wait behind another heavy check", async () => {
        const dir = mkdtempSync(join(tmpdir(), "lint-slot-"));
        const git = (args: string[]) => {
            const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
                cwd: dir,
                encoding: "utf8",
                env: { ...process.env },
            });
            expect(result.status, result.stderr).toBe(0);
        };

        try {
            git(["init", "-q"]);
            writeFileSync(join(dir, "biome.json"), "{}");
            writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
            git(["add", "a.ts", "biome.json"]);
            git(["-c", "user.name=Fixture User", "-c", "user.email=fixture@example.com", "commit", "-qm", "base"]);

            const result = await withFileLock(heavyCheckLockPath(dir), async () =>
                spawnSync(
                    process.execPath,
                    [join(import.meta.dir, "lint-rules.ts"), "--no-rosters", "--changed", "HEAD"],
                    { cwd: dir, env: process.env, encoding: "utf8", timeout: 60_000 }
                )
            );

            // A run behind the slot is killed at the deadline and prints no verdict.
            expect(result.signal, result.stdout + result.stderr).toBeNull();
            expect(result.stdout).toContain("lint-rules:");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 90_000);

    test("--tip lints the pushed commit, not the disk, and refuses rule files that differ from it", () => {
        const dir = mkdtempSync(join(tmpdir(), "lint-tip-"));
        const run = (args: string[]) => {
            const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
                cwd: dir,
                encoding: "utf8",
                env: { ...process.env },
            });
            expect(result.status, result.stderr).toBe(0);
            return result.stdout.trim();
        };
        const lint = (...args: string[]) =>
            spawnSync(process.execPath, [join(import.meta.dir, "lint-rules.ts"), "--no-rosters", ...args], {
                cwd: dir,
                env: process.env,
                encoding: "utf8",
            });
        const broken = {
            "src/offender.ts": 'export const id = "claude-opus-5";\n',
            "src/agent.ts": 'if (agent === "grok") {\n}\n',
            "Native.swift": "let ready = sem.wait()\n",
        };
        const fixed = {
            "src/offender.ts": 'export const id = "fixed";\n',
            "src/agent.ts": "export const agent = 1;\n",
            "Native.swift": "let ready = sem.wait(timeout: .now() + 1)\n",
        };
        const put = (files: Record<string, string>) => {
            for (const [file, text] of Object.entries(files)) {
                writeFileSync(join(dir, file), text);
            }
        };

        try {
            mkdirSync(join(dir, "src"));
            writeFileSync(join(dir, "biome.json"), "{}");
            writeFileSync(join(dir, "src/clean.ts"), "export const a = 1;\n");
            run(["init", "-q"]);
            run(["config", "user.name", "Fixture User"]);
            run(["config", "user.email", "fixture@example.com"]);
            run(["add", "--", "biome.json", "src/clean.ts"]);
            run(["commit", "-qm", "base"]);
            const base = run(["rev-parse", "HEAD"]);
            put(broken);
            run(["add", "--", ...Object.keys(broken)]);
            run(["commit", "-qm", "break two rules"]);
            const tip = run(["rev-parse", "HEAD"]);

            // A pushed branch that is not checked out: the disk holds neither file, the commit does.
            run(["checkout", "-q", "--detach", base]);
            const elsewhere = lint("--changed", base, "--tip", tip);
            expect(elsewhere.status, elsewhere.stdout).toBe(1);
            expect(elsewhere.stdout).toContain("src/offender.ts:1:");
            expect(elsewhere.stdout).toContain("Native.swift:1:");

            run(["checkout", "-q", tip]);
            put(fixed);
            // The hole: the disk holds the fix, so a scan of the disk finds nothing in the two files. (This tiny repository
            // lacks the files the real count ratchets list, so every run here reports those; the findings are the verdict.)
            const disk = lint("--changed", base);
            expect(disk.stdout).not.toContain("src/offender.ts:1:");
            expect(disk.stdout).not.toContain("Native.swift:1:");
            expect(disk.stdout).not.toContain("harness-guard: src/agent.ts");
            const pushed = lint("--changed", base, "--tip", tip);
            expect(pushed.status, pushed.stdout).toBe(1);
            expect(pushed.stdout).toContain("src/offender.ts:1:");
            expect(pushed.stdout).toContain("no-model-id-literal-outside-catalog");
            expect(pushed.stdout).toContain("Native.swift:1:");
            expect(pushed.stdout).toContain("swift-wait-without-timeout");
            // The harness guard scans the whole tree; it reads the pushed commit too.
            expect(pushed.stdout).toContain("harness-guard: src/agent.ts");

            // The other way round: a clean pushed commit passes while the disk holds a broken edit.
            run(["add", "--", ...Object.keys(fixed)]);
            run(["commit", "-qm", "fix"]);
            const clean = run(["rev-parse", "HEAD"]);
            put(broken);
            const passed = lint("--changed", base, "--tip", clean);
            expect(passed.stdout).toContain(
                `3 file(s) differ on disk from the pushed commit ${clean}, so they are read from it`
            );
            expect(passed.stdout).not.toContain("harness-guard: src/agent.ts");
            expect(passed.stdout).not.toContain("src/offender.ts:1:");
            expect(passed.stdout).not.toContain("Native.swift:1:");

            // The rules load from disk: an unpushed edit of one would judge the push by rules it does not carry.
            writeFileSync(join(dir, "biome.json"), '{ "files": { "includes": ["!src"] } }');
            const rules = lint("--changed", base, "--tip", clean);
            expect(rules.status, rules.stdout).toBe(1);
            expect(rules.stdout).toContain("1 rule file(s) differ from the pushed commit");
            expect(rules.stdout).toContain("    biome.json");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 60_000);

    test("bun run lint:rules checks the changed files by default and every file with --all or under CI", () => {
        const changed = ["--no-rosters", "--changed", "origin/master", "--working-tree"];
        expect(lintRulesPlan({ ci: false }).args).toEqual(changed);
        expect(lintRulesPlan({ base: "feat/parent", ci: false }).args).toEqual([
            "--no-rosters",
            "--changed",
            "feat/parent",
            "--working-tree",
        ]);
        // The full audit still checks the ratchet lists against the base.
        expect(lintRulesPlan({ all: true, ci: false }).args).toEqual(["--ratchet-base", "origin/master"]);
        expect(lintRulesPlan({ ci: true }).args).toEqual(["--ratchet-base", "origin/master"]);
        expect(lintRulesPlan({ all: true, base: "feat/parent", ci: false }).args).toEqual([
            "--ratchet-base",
            "feat/parent",
        ]);
    });

    test("CI set to an empty value still means the full audit", async () => {
        await env.testing.withOverrides({ CI: "" }, () => {
            expect(isCiRun()).toBe(true);
        });
        await env.testing.withOverrides({ CI: undefined }, () => {
            expect(isCiRun()).toBe(false);
        });
    });

    test("a linked worktree and a shared clone of it wait in the original repository's slot", () => {
        const dir = mkdtempSync(join(tmpdir(), "lint-slot-"));
        const git = (cwd: string, args: string[]) => {
            const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
                cwd,
                encoding: "utf8",
                env: { ...process.env },
            });
            expect(result.status, result.stderr).toBe(0);
        };

        try {
            for (const name of ["main", "other"]) {
                mkdirSync(join(dir, name));
                git(join(dir, name), ["init", "-q"]);
                git(join(dir, name), [
                    "-c",
                    "user.name=Fixture User",
                    "-c",
                    "user.email=fixture@example.com",
                    "commit",
                    "-q",
                    "--allow-empty",
                    "-m",
                    "base",
                ]);
            }
            git(join(dir, "main"), ["worktree", "add", "-q", "--detach", join(dir, "linked")]);
            // The babysit integration gates run in such a snapshot of a worker's linked worktree.
            git(dir, ["clone", "-q", "--shared", "--no-checkout", join(dir, "linked"), join(dir, "snapshot")]);
            // A clone of that clone records the snapshot's objects, and still waits in the original's slot.
            git(dir, ["clone", "-q", "--shared", "--no-checkout", join(dir, "snapshot"), join(dir, "chained")]);

            const main = heavyCheckLockPath(join(dir, "main"));
            expect(main).toBe(join(realpathSync(join(dir, "main", ".git")), "genesis-heavy-check.lock"));
            expect(heavyCheckLockPath(join(dir, "linked"))).toBe(main);
            expect(heavyCheckLockPath(join(dir, "snapshot"))).toBe(main);
            expect(heavyCheckLockPath(join(dir, "chained"))).toBe(main);
            expect(heavyCheckLockPath(join(dir, "other"))).not.toBe(main);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 30_000);

    test("every module lint-rules.ts loads from this repository makes a change to it rescan the whole tree", () => {
        const loaded = new Set<string>();
        const queue = ["scripts/ci/lint-rules.ts"];

        while (queue.length > 0) {
            const file = queue.pop() ?? "";

            if (loaded.has(file)) {
                continue;
            }

            loaded.add(file);

            for (const [, specifier] of readFileSync(file, "utf8").matchAll(/\bfrom\s+"(\.{1,2}\/[^"]+)"/g)) {
                const base = join(dirname(file), specifier);
                const target = [`${base}.ts`, join(base, "index.ts")].find((path) => existsSync(path));

                if (target) {
                    queue.push(target);
                }
            }
        }

        expect(loaded.has("scripts/ci/rosters/define.ts")).toBe(true);
        expect([...loaded].filter((file) => !isRuleInput(file))).toEqual([]);
        expect(isRuleInput("src/utils/agent/identity/terminals.ts")).toBe(true);
        expect(isRuleInput("scripts/ci/rosters/generate.ts")).toBe(false);
        expect(isRuleInput("scripts/ci/rosters/rosters.test.ts")).toBe(false);
    });

    test("every file on a ratchet list still offends its rule, so a migrated file leaves the list", () => {
        const lists: [string, ReadonlySet<string>][] = [
            ["no-transcript-format-outside-readers", TRANSCRIPT_FORMAT_RATCHET],
            ["no-hand-built-claude-home", NATIVE_HOME_CLAUDE_RATCHET],
            ["no-hand-built-codex-grok-home", NATIVE_HOME_CODEX_GROK_RATCHET],
            ["no-model-id-literal-outside-catalog", MODEL_ID_LITERAL_RATCHET],
            ["no-model-price-table", MODEL_PRICE_TABLE_RATCHET],
            ["no-effort-vocabulary-list", EFFORT_LIST_RATCHET],
            ["no-harness-name-branch", HARNESS_BRANCH_RATCHET],
            ["no-hook-payload-read", HOOK_PAYLOAD_READ_RATCHET],
            ["no-agent-name-in-command-match", AGENT_PROCESS_MATCH_RATCHET],
            ...AGENT_CONTEXT_LISTS,
        ];

        expect(staleRatchetEntries(lists, (file) => readFileSync(file, "utf8"))).toEqual([]);
    }, 30_000);
});

const AGENT_CONTEXT_LISTS: [string, ReadonlySet<string>][] = [
    ["no-raw-agent-env", RAW_AGENT_ENV_RATCHET],
    ["no-raw-terminal-env", RAW_TERMINAL_ENV_RATCHET],
    ["no-hardcoded-account-env", HARDCODED_ACCOUNT_ENV_RATCHET],
    ["no-agent-binary-table", AGENT_BINARY_TABLE_RATCHET],
    ["no-parent-walk", PARENT_WALK_RATCHET],
];

describe("the agent-context rules (spec 2026-11-04, section 5)", () => {
    /** One planted violation per rule, an owner path that may hold it, and look-alikes that must pass. */
    const cases: {
        rule: string;
        hit: string[];
        owners: string[];
        misses: string[];
    }[] = [
        {
            rule: "no-raw-agent-env",
            hit: [
                "const id = process.env.CLAUDE_CODE_SESSION_ID;",
                'const id = env["CODEX_THREAD_ID"];',
                "const { GROK_SESSION_ID } = process.env;",
                "const flag = Bun.env.CLAUDECODE;",
                'const t3 = process.env["T3CODE_THREAD_ID"];',
                "const e = processEnv.CLAUDE_EFFORT;",
                'const who = getEnv("AI_AGENT");',
                "const c = process.env.COPILOT_AGENT_SESSION_ID ?? process.env.CODEX_TOOL_CALL_ID;",
            ],
            owners: [
                "src/utils/agent/identity/env.ts",
                "src/utils/agent/runtime.ts",
                "src/utils/ai/providers/plugins/anthropic-sub/harness.ts",
                "src/utils/t3code/host.ts",
                "src/utils/env/env-core.ts",
            ],
            misses: [
                'const note = "Set CLAUDE_CODE_SESSION_ID to resume";',
                "const id = process.env.CLAUDE_CODE_SESSION_IDS;",
                "const home = process.env.CLAUDE_CONFIG_DIR;",
                "// process.env.CLAUDE_CODE_SESSION_ID",
            ],
        },
        {
            rule: "no-raw-terminal-env",
            hit: [
                "const pane = process.env.TMUX_PANE;",
                'const surface = env["CMUX_SURFACE_ID"];',
                "const { TERM_PROGRAM } = process.env;",
                "const inTmux = Boolean(process.env.TMUX);",
                'const tab = getEnv("ITERM_SESSION_ID");',
                "const t = processEnv.TERM_SESSION_ID;",
                // The whole cmux family belongs to src/utils/cmux/, not only the ids a caller is named by.
                "const bundle = process.env.CMUX_BUNDLE_ID;",
                'const socket = env["CMUX_SOCKET_PATH"];',
            ],
            owners: [
                "src/utils/cmux/surface.ts",
                "src/utils/tmux/pane.ts",
                "src/utils/env/env-core.ts",
                "src/utils/agent/identity/terminal.ts",
            ],
            misses: [
                'const hint = "run inside TMUX_PANE";',
                "const t = process.env.TERM;",
                "const x = process.env.TMUX_PANEL;",
            ],
        },
        {
            rule: "no-hardcoded-account-env",
            hit: [
                "const a = process.env.TOOLS_CLAUDE_ACCOUNT;",
                'const key = "TOOLS_CODEX_ACCOUNT";',
                "const line = `TOOLS_GROK_ACCOUNT=${name}`;",
                "const key = `TOOLS_${provider}_ACCOUNT`;",
                "const env = { TOOLS_CLAUDE_ACCOUNT: account };",
            ],
            owners: ["src/utils/ai/account-env.ts"],
            misses: ['const key = "TOOLS_ACCOUNT";', 'const key = "TOOLS_CLAUDE_ACCOUNTS_DIR";'],
        },
        {
            rule: "no-agent-binary-table",
            hit: [
                "const AGENT_BINARIES = new Set(['claude', 'codex', 'grok']);",
                'const AGENT_BINARIES = ["claude", "codex"];',
                'const BINARY_AGENT = new Map([["claude", "claude-code"], ["codex", "codex"]]);',
                'const processAgents = { claude: "claude-code", codex: "codex" };',
                "const AGENT_PROGRAM = /(?:^|\\/)(?:claude|codex|copilot)(?=\\s|$)/;",
                'const live = ["claude", "grok"].includes(comm);',
                'const live = new Set(["codex", "copilot"]).has(command);',
                // A neutral name, applied to a command line where it is used.
                "const TAIL = /^\\s+(claude|codex|grok)\\s+run/; export const kind = (command: string) => TAIL.exec(command);",
                "const WORDS = /(claude|codex)/; export const strip = (command: string) => command.replace(WORDS, '');",
                'const NAMES = ["claude", "codex"]; export const live = (comm: string) => NAMES.includes(comm);',
            ],
            owners: ["src/utils/process/classify.ts", "src/utils/ai/providers/plugins/openai-sub/harness.ts"],
            misses: [
                'const AGENTS = ["claude", "codex", "grok"];',
                'const LABEL = { claude: "Claude", codex: "Codex" };',
                'const AGENT_BINARIES = ["claude"];',
                'const BIN = ["claude", "ls"];',
                'const AGENTS = ["claude", "codex"]; export const label = (name: string) => AGENTS.includes(name);',
            ],
        },
        {
            rule: "no-parent-walk",
            hit: [
                "for (let pid = process.ppid; pid > 1; pid = parentOf(pid)) {}",
                "function up() { let pid = process.ppid; while (pid > 1) { pid = parentOf(pid); } return pid; }",
                'const out = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)]);',
                'const columns = "pid,ppid,command";',
                "const cmd = `ps -o ppid= -p ${pid}`;",
            ],
            owners: ["src/utils/process/tree.ts"],
            misses: [
                "const line = `${row.pid} ${row.ppid}`;",
                'const word = "shipping";',
                "const p = other.ppid;",
                // One read of our own parent is no walk, and prose that says ppid asks `ps` for nothing.
                "const parent = process.ppid;",
                "const row = { ppid: process.ppid };",
                'const note = "the parent ppid is gone";',
                "function stamp() { const ppid = process.ppid; for (const x of xs) { use(x); } return ppid; }",
            ],
        },
    ];
    const scratchFile = "src/example/lib/caller.ts";

    for (const { rule, hit, owners, misses } of cases) {
        test(`${rule}: every planted violation is caught and named, the owners and look-alikes pass`, () => {
            for (const source of hit) {
                const findings = checkSource(scratchFile, source).filter((finding) => finding.rule === rule);
                expect({ source, found: findings.length > 0 }).toEqual({ source, found: true });
                expect(findings[0].file).toBe(scratchFile);
                expect(findings[0].message).toContain("scripts/ci/agent-context-ratchet.ts");
            }

            for (const owner of owners) {
                for (const source of hit) {
                    expect({ owner, source, found: rules(source, owner).includes(rule) }).toEqual({
                        owner,
                        source,
                        found: false,
                    });
                }
            }

            for (const source of misses) {
                expect({ source, found: rules(source, scratchFile).includes(rule) }).toEqual({ source, found: false });
            }
        });
    }

    test("no-raw-terminal-env takes every terminal key from the terminal table, and a terminal's own reader owns it", () => {
        for (const key of TERMINAL_ENV_KEYS) {
            expect({
                key,
                found: rules(`const value = process.env.${key};`, scratchFile).includes("no-raw-terminal-env"),
            }).toEqual({
                key,
                found: true,
            });
        }

        // A new terminal's reader in its own folder is an owner, as cmux and tmux are.
        expect(rules("const pane = process.env.TMUX_PANE;", "src/utils/wezterm/caller-enricher.ts")).not.toContain(
            "no-raw-terminal-env"
        );
        expect(rules("const pane = process.env.TMUX_PANE;", "src/utils/wezterm/other.ts")).toContain(
            "no-raw-terminal-env"
        );
    });

    test("tests, plugins, benchmarks and the lint scripts themselves are out of scope", () => {
        for (const { rule, hit } of cases) {
            for (const file of [
                "src/example/caller.test.ts",
                "plugins/example/caller.ts",
                "scripts/benchmarks/example.ts",
                "scripts/ci/example.ts",
            ]) {
                expect({ rule, file, found: rules(hit[0], file).includes(rule) }).toEqual({ rule, file, found: false });
            }
        }
    });

    test("a file on the ratchet passes while it is listed, and the same text fails in an unlisted file", () => {
        for (const { rule, hit } of cases) {
            const list = AGENT_CONTEXT_LISTS.find(([name]) => name === rule)?.[1];
            expect(list).toBeDefined();
            const [listed] = list ?? [];

            if (listed === undefined) {
                // The migration emptied this list: nothing is left to pass through it.
                continue;
            }

            expect({ rule, listed, found: rules(hit[0], listed).includes(rule) }).toEqual({
                rule,
                listed,
                found: false,
            });
            expect({
                rule,
                found: checkSource(listed, hit[0], { ratchets: false }).some((f) => f.rule === rule),
            }).toEqual({ rule, found: true });
            expect({ rule, found: rules(hit[0], scratchFile).includes(rule) }).toEqual({ rule, found: true });
        }
    });

    test("a ratchet entry that no longer offends is reported, a live one is not", () => {
        const sources: Record<string, string> = {
            "src/fixture/live.ts": "const id = process.env.CODEX_THREAD_ID;",
            "src/fixture/migrated.ts": "const id = identity.sessionId;",
        };
        const lists: [string, ReadonlySet<string>][] = [
            ["no-raw-agent-env", new Set(["src/fixture/live.ts", "src/fixture/migrated.ts", "src/fixture/gone.ts"])],
            ["no-parent-walk", new Set(["src/fixture/live.ts"])],
        ];

        expect(staleRatchetEntries(lists, (file) => sources[file])).toEqual([
            "no-raw-agent-env: src/fixture/migrated.ts",
            "no-raw-agent-env: src/fixture/gone.ts",
            "no-parent-walk: src/fixture/live.ts",
        ]);
    });
});

describe("no-proxy-provider-branch", () => {
    const rule = "no-proxy-provider-branch";

    test("flags a switch case and any comparison against a provider name that only the proxy uses", () => {
        for (const source of [
            'switch (account.provider) { case "openrouter": break; }',
            'const codex = accounts.filter((item) => item.provider !== "openai-subscription");',
            'if (type === "xai-api-key") {}',
            'if (provider.id === "openai") {}',
        ]) {
            expect({ source, flagged: rules(source, "src/ai-proxy/commands/x.ts").includes(rule) }).toEqual({
                source,
                flagged: true,
            });
        }
    });

    test("leaves the shared names alone unless the other side is a provider, and leaves other tools alone", () => {
        expect(rules('if (wire === "openrouter") {}', "src/ai-proxy/lib/x.ts")).not.toContain(rule);
        expect(rules('if (account.provider === "grok-subscription") {}', "src/utils/ai/x.ts")).not.toContain(rule);
    });

    test("a per-file count lets that many findings pass and reports every one of a file that has more", () => {
        const finding = (file: string, line: number, name = rule): Finding => ({
            file,
            line,
            column: 1,
            rule: name,
            severity: "error",
            message: "provider branch",
            text: "x",
        });
        const counts = new Map([[rule, new Map([["src/a.ts", 2]])]]);

        const atCount = withinCountRatchets([finding("src/a.ts", 1), finding("src/a.ts", 2)], counts);
        const overCount = withinCountRatchets(
            [finding("src/a.ts", 1), finding("src/a.ts", 2), finding("src/a.ts", 3)],
            counts
        );
        const unlisted = withinCountRatchets([finding("src/b.ts", 1), finding("src/a.ts", 1, "other-rule")], counts);

        expect([atCount.length, overCount.map((item) => item.line), unlisted.length]).toEqual([0, [1, 2, 3], 2]);
        expect(overCount[0].message).toContain("3 in this file");
    });

    test("an established count list rejects a new file and a higher count, and allows a lower one", () => {
        const list = (entries: [string, number][]) =>
            `export const EXAMPLE_RATCHET = new Map<string, number>(${SafeJSON.stringify(entries)});`;

        expect(
            ratchetAdditions(
                list([["src/a.ts", 2]]),
                list([
                    ["src/a.ts", 3],
                    ["src/b.ts", 1],
                ])
            )
        ).toEqual(["EXAMPLE_RATCHET: src/a.ts (2 → 3)", "EXAMPLE_RATCHET: src/b.ts"]);
        expect(ratchetAdditions(list([["src/a.ts", 2]]), list([["src/a.ts", 1]]))).toEqual([]);
        expect(() => ratchetAdditions(list([]), "export const EXAMPLE_RATCHET = new Map([[name, 1]]);")).toThrow(
            "literal"
        );
    });

    test("the empty proxy provider baseline parses and rejects a new entry", async () => {
        const baseline = await Bun.file("scripts/ci/proxy-provider-ratchet.ts").text();
        const grown = 'export const PROXY_PROVIDER_BRANCH_RATCHET = new Map([["src/new.ts", 1]]);';

        expect(ratchetAdditions(baseline, baseline)).toEqual([]);
        expect(ratchetAdditions(baseline, grown)).toEqual(["PROXY_PROVIDER_BRANCH_RATCHET: src/new.ts"]);
    });

    test("every count on the list is the file's real number of findings, so a fixed branch lowers its count", async () => {
        const stale: string[] = [];

        for (const [file, allowed] of PROXY_PROVIDER_BRANCH_RATCHET) {
            const source = await Bun.file(file).text();
            const found = checkSource(file, source, { ratchets: false }).filter((item) => item.rule === rule).length;

            if (found !== allowed) {
                stale.push(`${file}: listed ${allowed}, found ${found}`);
            }
        }

        expect(stale).toEqual([]);
    });
});

describe("no-exec-without-deadline", () => {
    const rule = "no-exec-without-deadline";
    const found = (source: string, file = "src/example/run.ts") =>
        checkSource(file, source, { ratchets: false })
            .filter((item) => item.rule === rule)
            .map((item) => item.text);

    test("an Executor call with no timeout is found, and one that names a bound, or another exec API, is not", () => {
        expect(
            found(
                [
                    'git.exec(["status"]);',
                    'executor.execOrThrow(args, "failed");',
                    "run.git.executor.exec(args, { cwd });",
                    'new Executor({ cwd }).exec(argv, { env: { A: "1" } });',
                    'git.exec(["fetch"], { timeout: { ms: 600_000, reason: "a fetch" } });',
                    'git.exec(["push"], { timeout });',
                    'executor.execOrThrow(args, "failed", { timeout: 5_000 });',
                    'git.exec(["status"], { ...options });',
                    "git.exec(args, options);",
                    "/^a(b)$/.exec(line);",
                    'db.exec("CREATE TABLE t (a)");',
                    "pattern.exec(text);",
                ].join("\n")
            )
        ).toEqual([
            'git.exec(["status"])',
            'executor.execOrThrow(args, "failed")',
            "run.git.executor.exec(args, { cwd })",
            'new Executor({ cwd }).exec(argv, { env: { A: "1" } })',
        ]);
        expect(found('git.exec(["status"]);', "src/utils/cli/executor.ts")).toEqual([]);
    });

    test("every count on the roster is the file's real number of calls, and the list only names files that exist", async () => {
        const stale: string[] = [];

        for (const [file, allowed] of EXEC_DEADLINE_RATCHET) {
            const count = found(await Bun.file(file).text(), file).length;

            if (count !== allowed) {
                stale.push(`${file}: listed ${allowed}, found ${count}`);
            }
        }

        expect(stale).toEqual([]);
    });

    test("a count above the file's calls is a finding, a file outside the scan is judged only when it is gone", () => {
        const finding = (file: string): Finding => ({
            file,
            line: 1,
            column: 1,
            rule,
            severity: "error",
            message: "",
            text: "",
        });
        const counts = new Map([
            [
                rule,
                new Map([
                    ["src/a.ts", 2],
                    ["scripts/ci/lint-rules.ts", 1],
                    ["src/gone.ts", 1],
                ]),
            ],
        ]);

        const shortfalls = countRatchetShortfalls([finding("src/a.ts")], new Set(["src/a.ts"]), counts);

        expect(shortfalls.map((item) => [item.file, item.message])).toEqual([
            ["src/a.ts", `The ratchet allows 2 findings of ${rule} here and the file has 1: lower its count to 1.`],
            ["src/gone.ts", `The ratchet allows 1 findings of ${rule} here and the file has 0: lower its count to 0.`],
        ]);
        expect(
            countRatchetShortfalls([finding("src/a.ts"), finding("src/a.ts")], new Set(["src/a.ts"]), counts)
        ).toHaveLength(1);
    });
});

describe("app checks only leave the actions migration list", () => {
    const rule = "no-hand-rolled-app-check";
    test("a new caller fails, the owner passes, and growing the list fails", () => {
        const source = "if (isGenesisAppBundleInstalled()) openWindow();";
        expect(rules(source, "src/new-app-check.ts")).toContain(rule);
        expect(rules(source, "src/utils/genesis-tools/capability/facts.ts")).not.toContain(rule);
        expect(rules("existsSync(genesisAppBundlePath())", "src/new-app-check.ts")).toContain(rule);
        expect(rules("existsSync(otherFile)", "src/new-app-check.ts")).not.toContain(rule);
        expect(rules('existsSync("genesisAppBundlePath() notes.txt")', "src/new-app-check.ts")).not.toContain(rule);
        expect(rules('existsSync(join(genesisAppBundlePath(), "Contents"))', "src/new-app-check.ts")).toContain(rule);
        expect(rules("if (app.isGenesisAppBundleInstalled()) openWindow();", "src/new-app-check.ts")).toContain(rule);
        expect(rules("macos.genesisApp.installedGenesisAppLauncher();", "src/new-app-check.ts")).toContain(rule);
        expect(rules("fs.existsSync(genesisAppBundlePath())", "src/new-app-check.ts")).toContain(rule);
        expect(rules("app.isGenesisAppBundleInstalledLater();", "src/new-app-check.ts")).not.toContain(rule);
        expect(
            ratchetAdditions(
                "export const APP_CHECK_RATCHET = new Map([]);",
                'export const APP_CHECK_RATCHET = new Map([["src/joined.ts", 1]]);'
            )
        ).toEqual(["APP_CHECK_RATCHET: src/joined.ts"]);
    });
    for (const [file, count] of APP_CHECK_RATCHET) {
        test(`${file}: its counted checks pass, another check fails`, async () => {
            const source = await Bun.file(file).text();
            expect(checkSource(file, source, { ratchets: false }).filter((f) => f.rule === rule).length).toBe(count);
            expect(checkSource(file, source).filter((f) => f.rule === rule)).toEqual([]);
            expect(checkSource(file, `${source}\nisGenesisAppBundleInstalled();`).some((f) => f.rule === rule)).toBe(
                true
            );
        });
    }
});
