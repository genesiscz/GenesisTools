import SwiftUI

/// The Hub section of the settings window: the hub window's preferences (`HubPreferences`). The hub reads the same
/// values and follows a change at once, and a change made in the hub (⌘⇧G) shows here.
@MainActor
public enum HubSettingsPages {
    public static let inboxKindsChanged = Notification.Name("hub.inbox.kindsChanged")
    public static let appearancePageID = "hub.appearance"
    public static let inboxPageID = "hub.inbox"
    public static let panesPageID = "hub.panes"
    public static let historyPageID = "hub.history"

    public static func section(preferences: HubPreferences? = nil) -> NativeSettingsSection {
        let preferences = preferences ?? .shared
        return NativeSettingsSection(
            id: "hub", title: "Hub",
            pages: [
                NativeSettingsPage(
                    id: appearancePageID, title: "Appearance", symbol: "macwindow", tint: .indigo,
                    subtitle: "Choose how the hub window looks."
                ) {
                    HubAppearanceSettings(preferences: preferences)
                },
                NativeSettingsPage(
                    id: panesPageID, title: "Panes", symbol: "rectangle.split.3x1", tint: .teal,
                    subtitle: "Defaults for Work, the diff, the Inbox, the PR overview, Activity, the Agents list, the Agent processes pane and Worktree cleanup."
                ) {
                    // Hub UX wave 2 design sketches (Sketches/UsageSettingsSketch*.swift); nil draws the current page.
                    HubLayoutView(.usageSettings) {
                        UsageSettingsSketchPanesA(preferences: preferences)
                    } compact: {
                        UsageSettingsSketchPanesB(preferences: preferences)
                    } classic: {
                        HubPaneSettings(preferences: preferences)
                    }
                    .environmentObject(preferences)
                },
                NativeSettingsPage(id: inboxPageID, title: "Inbox", symbol: "tray", tint: .indigo,
                                   subtitle: "Choose what the hub and widget show and count.") {
                    HubInboxKindSettings()
                },
                NativeSettingsPage(
                    id: historyPageID, title: "History", symbol: "clock.arrow.circlepath", tint: .purple,
                    subtitle: "Back, Forward and the list of places the hub showed, yours and the agents'."
                ) {
                    HubHistorySettings(preferences: preferences)
                },
            ], order: 35)
    }
}

@MainActor
private struct HubAppearanceSettings: View {
    @ObservedObject var preferences: HubPreferences
    @EnvironmentObject private var appearance: NativeSettingsAppearance
    @EnvironmentObject private var store: NativeSettingsStore
    @Environment(\.accessibilityReduceTransparency) private var systemOpaque
    @AppStorage(GenScrollBarStyle.key) private var scrollBars = GenScrollBarStyle.genesis.rawValue

    private var native: Bool { preferences.style == .native }

    var body: some View {
        VStack(spacing: 18) {
            HubLayoutSettings()
            NativeSettingsCard(
                "Window style", subtitle: "Hub keeps the hub's own dark look. Native uses the look of this window."
            ) {
                NativeSettingsTilePicker(
                    selection: $preferences.style, options: HubWindowStyle.allCases, title: \.title,
                    accessibilityLabel: { "Window style: \($0.title)" }, identifier: { "hub.style.\($0.id)" }
                ) { style in
                    switch style {
                    case .hub: Color(nsColor: KitPalette.background)
                    case .native: NativeSettingsThemePicker.preview(appearance.theme)
                    }
                }
                if native {
                    Divider()
                    NativeSettingsRow("Theme: \(appearance.theme.title)", detail: "The hub follows General → Theme.") {
                        Button("Open General") { store.select(pageID: "general") }
                            .buttonStyle(.bordered)
                            .nativeSettingsPointer()
                            .accessibilityIdentifier("hub.style.openGeneral")
                    }
                    if appearance.reduceTransparency || systemOpaque {
                        Text("Reduce transparency is on, so the hub shows solid surfaces.")
                            .font(.system(size: 11)).foregroundStyle(.secondary)
                    }
                } else {
                    // Glass belongs to the Hub style, so its switch shows only there, under the style it changes. The
                    // Native style takes its whole look from General → Theme (the row above), and a dimmed Glass switch
                    // beside "Theme: Glass" read as a contradiction (hub UX pass C54, 2026-11-10).
                    Divider()
                    NativeSettingsToggle(
                        "Glass",
                        detail: "Let the desktop show through the hub, blurred. ⌘⇧G in the hub does the same.",
                        identifier: "hub.glass", isOn: $preferences.glass)
                }
            }
            NativeSettingsCard("Scroll bars", subtitle: "The bars of the hub's lists, panes and diffs.") {
                NativeSettingsSegmented(
                    "Style", identifier: "hub.scrollBars",
                    options: GenScrollBarStyle.allCases.map { NativeSettingsOption($0, $0.title, detail: $0.detail) },
                    selection: Binding(
                        get: { GenScrollBarStyle(stored: scrollBars) },
                        set: { scrollBars = $0.rawValue }),
                    minSegmentWidth: 100)
            }
            Text("Changes apply to a running hub at once.")
                .font(.system(size: 11)).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

@MainActor
struct HubWorkOpeningProjectPicker: View {
    @EnvironmentObject private var preferences: HubPreferences
    @AppStorage(HubWorkOpeningProject.key) private var choice: HubWorkOpeningProject = .recentSession
    @AppStorage(HubWorkSections.foldLongListsKey) private var foldLongLists = true
    @ObservedObject private var outline = WorkOutlinePreferences.shared

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            NativeSettingsPicker(
                "Opening project", detail: "Work opens the first project in the list if your choice is unavailable.",
                identifier: HubWorkOpeningProject.key,
                options: [
                    NativeSettingsOption(.recentSession, "Most recently active session’s project"),
                    NativeSettingsOption(.lastOpened, "Project I opened last"),
                    NativeSettingsOption(.firstInList, "First in the list"),
                ],
                selection: $choice, width: 245)
            Divider()
            NativeSettingsPicker(
                "Item details", detail: "Beside the list, or in place of the list",
                identifier: HubPreferences.Key.workDetailPlacement,
                options: [
                    NativeSettingsOption("beside", "Beside the list"),
                    NativeSettingsOption("replace", "In place of the list"),
                ],
                selection: $preferences.workDetailPlacement, width: 245)
            Divider()
            NativeSettingsToggle("Fold long handoff lists", detail: "When more than ten handoffs and epics precede items needing attention, start with the group folded.",
                                 identifier: HubWorkSections.foldLongListsKey, isOn: $foldLongLists)
            Divider()
            NativeSettingsPicker(
                "Plan tree levels open at first", detail: "Rows below these levels start closed.",
                identifier: "work-outline-open-levels",
                options: [NativeSettingsOption(1, "1 level"), NativeSettingsOption(2, "2 levels"),
                          NativeSettingsOption(3, "3 levels"), NativeSettingsOption(0, "Every level")],
                selection: $outline.openLevels, width: 245)
            Divider()
            NativeSettingsToggle("Drag a plan-tree row to move it", detail: "Drop it on another row to put it below that item.",
                                 identifier: "work-outline-drag-to-move", isOn: $outline.dragToMove)
        }
    }
}

@MainActor
private struct HubPaneSettings: View {
    @ObservedObject var preferences: HubPreferences
    @AppStorage(GitCommitClickMode.defaultsKey) private var commitClick = GitCommitClickMode.chooseThenShow.rawValue
    @AppStorage(HubResizeGrips.key) private var resizeGrips = HubResizeGrips.auto.rawValue
    @AppStorage(HubDiffLayout.key) private var diffLayout = HubDiffLayout.auto.rawValue
    @AppStorage(HubInboxCards.contextOpenKey) private var inboxContextOpen = false
    @AppStorage(HubAgentsEntry.openNewestKey) private var agentsOpenNewest = true
    @AppStorage(HubAgentsEntry.foldFinishedKey) private var agentsFoldFinished = true
    @AppStorage(HubPROverview.descriptionWholeKey) private var prDescriptionWhole = false
    @AppStorage(HubActivityRows.allActionsKey) private var activityAllActions = false
    @AppStorage(HubActivityRows.commitPrefixKey) private var activityCommitPrefix = false
    @AppStorage(HubSessionRows.hideSharedKey) private var sessionsHideShared = true
    @AppStorage(HubPRRowCI.key) private var prRowCI = HubPRRowCI.unusual.rawValue
    @AppStorage(HubPRRowHoverChecks.key) private var prHoverChecks = HubPRRowHoverChecks.onRest.rawValue
    @AppStorage(HubPRDetailOpeningTab.key) private var prOpeningTab = HubPRDetailOpeningTab.auto.rawValue
    @AppStorage(HubFileTreeFold.key) private var filesFoldAbove = HubFileTreeFold.defaultAbove
    @AppStorage(TranscriptOutputFold.key) private var transcriptOutputFold = TranscriptOutputFold.defaultLines
    @AppStorage(HubChrome.glassButtonKey) private var glassButton = false

    var body: some View {
        VStack(spacing: 18) {
            NativeSettingsCard("Diff", subtitle: "The Split / Unified button in a review's header picks for that review only.") {
                NativeSettingsSegmented(
                    "Layout", identifier: "hub.diff.layout",
                    options: HubDiffLayout.allCases.map { NativeSettingsOption($0, $0.title, detail: $0.detail) },
                    selection: Binding(
                        get: { HubDiffLayout(rawValue: diffLayout) ?? .auto },
                        set: { diffLayout = $0.rawValue }),
                    minSegmentWidth: 90)
            }
            NativeSettingsCard("Inbox") {
                NativeSettingsToggle(
                    "Show each decision's context in full",
                    detail: "Off: a card shows five lines of its context and Show more; a code block in it shows five lines and opens on its own.",
                    identifier: "hub.inbox.contextOpen", isOn: $inboxContextOpen)
            }
            NativeSettingsCard("PR overview") {
                NativeSettingsToggle(
                    "Show each PR's whole description",
                    detail: "Off: a long description shows as much as fits in 60% of the column, then Show description. The hub remembers what you open per PR.",
                    identifier: "hub.prs.descriptionWhole", isOn: $prDescriptionWhole)
            }
            NativeSettingsCard("Activity") {
                NativeSettingsToggle(
                    "Show every action on a row",
                    detail: "Off: a hovered row shows open and copy, and one menu holds the rest. The right-click menu always lists every action.",
                    identifier: "hub.activity.allActions", isOn: $activityAllActions)
                Divider()
                NativeSettingsToggle(
                    "Start commit titles with their type and scope",
                    detail: "Off: a commit row starts with what changed, and its tooltip and open row keep the whole title.",
                    identifier: "hub.activity.commitPrefix", isOn: $activityCommitPrefix)
            }
            NativeSettingsCard("Agents list") {
                NativeSettingsToggle(
                    "Open the newest live agent",
                    detail: "Entering Agents with nothing open shows the newest running sub-agent, or the newest live session.",
                    identifier: "hub.agents.openNewest", isOn: $agentsOpenNewest)
                Divider()
                NativeSettingsToggle(
                    "Fold finished sub-agents",
                    detail: "A session's finished sub-agents sit in one row under its running ones until you open it.",
                    identifier: "hub.agents.foldFinished", isOn: $agentsFoldFinished)
                Divider()
                NativeSettingsSegmented(
                    "When a refresh moves a row", identifier: "hub.agents.motion",
                    options: HubListMotion.allCases.map { NativeSettingsOption($0, $0.title, detail: $0.detail) },
                    selection: $preferences.agentsMotion, minSegmentWidth: 80)
            }
            NativeSettingsCard("Agent processes") {
                NativeSettingsToggle(
                    "Measure energy impact",
                    detail: "Adds macOS energy impact to each process. Every refresh takes one top sample of about 1 s.",
                    identifier: "hub.procs.energy", isOn: $preferences.processEnergy)
            }
            NativeSettingsCard("Work") { HubWorkOpeningProjectPicker() }
                .nativeSettingsAnchor("work")
            NativeSettingsCard("Worktree cleanup") {
                NativeSettingsRow(
                    "Idle for at least",
                    detail: "Only worktrees idle this long count as removable. 0 days means any idle time."
                ) {
                    NativeSettingsNumberPicker(
                        "Idle days",
                        range: HubPreferences.cleanupIdleDaysRange.lowerBound
                            ..< (HubPreferences.cleanupIdleDaysRange.upperBound + 1),
                        identifier: "hub.cleanup.idleDays", suffix: .counted("day"), value: $preferences.cleanupIdleDays)
                }
            }
            NativeSettingsCard("Commit list") {
                NativeSettingsSegmented(
                    "A click on a commit",
                    identifier: "hub.commitPicker.click",
                    options: [
                        NativeSettingsOption(
                            GitCommitClickMode.chooseThenShow, "Choose",
                            detail: "The first click chooses it and a second click shows it. A click on another commit chooses every commit between the two."),
                        NativeSettingsOption(
                            GitCommitClickMode.showAtOnce, "Show",
                            detail: "A click shows the commit at once. Shift-click chooses a run of commits."),
                    ],
                    selection: Binding(
                        get: { GitCommitClickMode(rawValue: commitClick) ?? .chooseThenShow },
                        set: { commitClick = $0.rawValue }))
            }
            NativeSettingsCard("Resize handles") {
                NativeSettingsSegmented(
                    "Show the grip", identifier: "hub.resizeGrips",
                    options: HubResizeGrips.allCases.map { NativeSettingsOption($0, $0.title, detail: $0.detail) },
                    selection: Binding(
                        get: { HubResizeGrips(rawValue: resizeGrips) ?? .auto },
                        set: { resizeGrips = $0.rawValue }),
                    minSegmentWidth: 80)
            }
            NativeSettingsCard("Lists and transcript") {
                NativeSettingsToggle(
                    "Hide what every session in a group shares",
                    detail: "A project, account or app chip that every row of a group shows appears on the group's first row only.",
                    identifier: "hub.sessions.hideShared", isOn: $sessionsHideShared)
                Divider()
                NativeSettingsSegmented(
                    "PR rows show CI", identifier: "hub.prs.rowCI",
                    options: HubPRRowCI.allCases.map { NativeSettingsOption($0, $0.title, detail: $0.detail) },
                    selection: Binding(get: { HubPRRowCI.stored(prRowCI) }, set: { prRowCI = $0.rawValue }),
                    minSegmentWidth: 90)
                Divider()
                NativeSettingsSegmented(
                    "Load failed checks for a PR row's tooltip", identifier: "hub.prs.hoverChecks",
                    options: HubPRRowHoverChecks.allCases.map { NativeSettingsOption($0, $0.title, detail: $0.detail) },
                    selection: Binding(
                        get: { HubPRRowHoverChecks.stored(prHoverChecks) }, set: { prHoverChecks = $0.rawValue }),
                    minSegmentWidth: 90)
                Divider()
                NativeSettingsSegmented(
                    "Open a PR on (redesign layouts)", identifier: HubPRDetailOpeningTab.key,
                    options: HubPRDetailOpeningTab.allCases.map { NativeSettingsOption($0, $0.title, detail: $0.detail) },
                    selection: Binding(
                        get: { HubPRDetailOpeningTab.stored(prOpeningTab) }, set: { prOpeningTab = $0.rawValue }),
                    minSegmentWidth: 90)
                Divider()
                NativeSettingsRow(
                    "Fold a files folder above",
                    detail: "A folder with more changed files starts folded, unless it holds half of the change or more. 0 never folds."
                ) {
                    NativeSettingsNumberPicker(
                        "Files", range: HubFileTreeFold.range.lowerBound ..< (HubFileTreeFold.range.upperBound + 1),
                        identifier: "hub.files.foldAbove", suffix: .counted("file"), value: $filesFoldAbove)
                }
                Divider()
                NativeSettingsRow(
                    "Fold tool output after",
                    detail: "Longer output shows these lines and \"… +N lines\" at every transcript level, Verbose too. 0 shows it all in Verbose."
                ) {
                    NativeSettingsNumberPicker(
                        "Lines", range: TranscriptOutputFold.range.lowerBound ..< (TranscriptOutputFold.range.upperBound + 1),
                        identifier: "sessionTranscript.outputFold", suffix: .counted("line"), value: $transcriptOutputFold)
                }
                Divider()
                NativeSettingsToggle(
                    "Show a Glass button beside Settings",
                    detail: "Off: Glass stays in View → Glass (⌘⇧G), the command palette and Appearance.",
                    identifier: "hub.chrome.glassButton", isOn: $glassButton)
            }
            // `hub.panes#lists` opens the page at this card: its PR row settings sit far below the fold.
            .nativeSettingsAnchor("lists")
            Text("The panes in the hub show the same controls. Changes apply to a running hub at once.")
                .font(.system(size: 11)).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

@MainActor
private struct HubHistorySettings: View {
    @ObservedObject var preferences: HubPreferences

    /// Where `tools hub nav` keeps the places.
    static let logPath = GenesisToolsHome.path("hub/data.db")

    var body: some View {
        VStack(spacing: 18) {
            NativeSettingsCard(
                "When an agent opens something",
                subtitle: "An agent or a link names a PR, a commit, a worktree or a session (tools hub nav open)."
            ) {
                NativeSettingsSegmented(
                    "Agent navigation", identifier: "hub.nav.agentNavigation",
                    options: HubAgentNavigation.allCases.map { NativeSettingsOption($0, $0.title, detail: $0.detail) },
                    selection: $preferences.agentNavigation, minSegmentWidth: 90)
            }
            NativeSettingsCard("History") {
                NativeSettingsRow("Keep the last", detail: "Older places leave History, Back and Forward.") {
                    NativeSettingsNumberPicker(
                        "Places kept",
                        range: HubPreferences.navigationLimitRange.lowerBound
                            ..< (HubPreferences.navigationLimitRange.upperBound + 1),
                        identifier: "hub.nav.limit", suffix: .counted("place"), value: $preferences.navigationLimit)
                }
                Divider()
                // The database path is a diagnostic detail: it sits behind a button, not in the retention choice's text.
                NativeSettingsRow("History log", detail: "The places live in the hub's database, kept by tools hub nav.") {
                    Button("Reveal in Finder") { PathOpener.reveal(Self.logPath) }
                        .buttonStyle(.bordered)
                        .nativeSettingsPointer()
                        .instantTooltip((Self.logPath as NSString).abbreviatingWithTildeInPath)
                        .contextMenu {
                            Button("Copy Path") { Clipboard.copy(Self.logPath, what: "path") }
                        }
                        .accessibilityIdentifier("hub.nav.revealLog")
                }
            }
            Text("⌘[ and ⌘] go back and forward; ⌘Y lists every place. Changes apply to a running hub at once.")
                .font(.system(size: 11)).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

@MainActor
private struct HubInboxKindSettings: View {
    private struct Policy: Decodable { let show: Bool; let countInBadge: Bool }
    private struct Kinds: Decodable {
        struct Todos: Decodable { let forHuman: Policy; let forAgent: Policy }
        let decision, form, answer, message: Policy
        let todo: Todos
        var entries: [(String, String, Policy)] {
            [("decision", "Decisions", decision), ("form", "Forms and dialogs", form),
             ("answer", "Answers", answer), ("message", "Messages", message),
             ("todo.forHuman", "Tasks for you", todo.forHuman), ("todo.forAgent", "Tasks for agents", todo.forAgent)]
        }
    }

    @State private var kinds: Kinds?
    @State private var saving = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let kinds {
                NativeSettingsCard("Inbox items", subtitle: "The same choices apply in the hub and widget.") {
                    ForEach(kinds.entries.indices, id: \.self) { index in
                        let (key, label, policy) = kinds.entries[index]
                        HStack {
                            Text(label)
                            Spacer()
                            Toggle("Show", isOn: setting(key, "show", policy.show))
                                .accessibilityLabel("Show \(label)")
                            Toggle("Count in badge", isOn: setting(key, "countInBadge", policy.countInBadge))
                                .accessibilityLabel("Count \(label) in badge")
                                .disabled(!policy.show)
                        }
                    }
                }
                let shown = kinds.entries.filter { $0.2.show }
                let badge = shown.filter { $0.2.countInBadge }.count
                Text("Preview with one item of each kind: \(shown.count) visible, badge \(badge).")
            } else if error == nil { ProgressView() }
            if let error {
                Text(error).foregroundStyle(.red)
                Button("Reload") { Task { await request([]) } }
            }
        }.disabled(saving).task { await request([]) }
    }

    private func setting(_ key: String, _ field: String, _ current: Bool) -> Binding<Bool> {
        Binding(get: { current }, set: { value in
            Task { await request([key, field, value ? "on" : "off"]) }
        })
    }

    private func request(_ args: [String]) async {
        guard !saving else { return }
        saving = true
        defer { saving = false }
        do {
            let result = try await ToolsBridge(binaryPath: ToolsBridge.defaultBinaryPath()).run(
                subcommand: "hub", args: ["config", "inbox"] + args + ["--json"], timeoutSeconds: 15)
            guard result.exitCode == 0 else { throw ToolsBridgeError.refused(result.stderr) }
            kinds = try JSONDecoder().decode(Kinds.self, from: Data(result.stdout.utf8))
            if !args.isEmpty { NotificationCenter.default.post(name: HubSettingsPages.inboxKindsChanged, object: nil) }
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}
