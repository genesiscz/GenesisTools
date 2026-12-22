import SwiftUI
import GenesisToolsHost

/// One meeting: the header (title, time, project, labels, the editor and the export), the tabs, and the notices of
/// its actions floating over the tabs, so an answer never moves the rows under the pointer.
struct MeetingDetailView: View {
    @Bindable var detail: MeetingDetailModel
    let window: MeetingsWindowModel
    /// Below this width the header's two actions become icon buttons and the tabs share the width. At the window's
    /// minimum (900 pt) this column gets about 438 pt, and the labelled buttons and five 84 pt tabs needed more, so
    /// the split view drew the column wider than the window and cut Export, the last tab and the ends of lines.
    static let narrowWidth: CGFloat = 600
    @State private var narrow = false
    /// The Items tab's count: the open rows, the same count as the list's "All" filter; before the rows are read, the
    /// record's open items. Counted once per change of either, not in the header's body.
    @State private var openRows: Int?
    @State private var openItems: Int?
    /// The column's width, for the trailing pane's rule (`trailingPane`).
    @State private var width: CGFloat = 0
    /// The sheets of the "…" menu: the seats and microphones, and the voice tools that stood under the header.
    @State private var seatsOpen = false
    @State private var voiceToolsOpen = false
    /// The title of the meeting this one was copied from, looked up when the record or the list changes, not per redraw.
    @State private var copyTitle: String?
    @Environment(\.meetingsDockInset) private var dockInset
    @AppStorage(MeetingsPreferences.Panes.transcriptPane.key) private var transcriptPaneSetting =
        MeetingsPreferences.Panes.transcriptPane.defaultValue.rawValue

    /// What the trailing pane shows beside the tab: the transcript beside the review rows (decision 2 of WaveB-Plan.md),
    /// the settings side panel, the Voices pane (VoicesPane.swift) or the Summary pane (MeetingSummaryPane.swift); an
    /// inspector replaces the transcript while open.
    enum TrailingPane: Equatable { case transcript, settings, voices, summary }

    /// The pane width, and the column width from which `auto` shows the transcript beside the rows: the rows keep about
    /// 500 pt. At the window's smallest size (900 pt) the column is about 438 pt, so the Transcript tab answers there.
    static let paneWidth: CGFloat = 320
    static let transcriptPaneMinWidth: CGFloat = 820

    static func trailingPane(tab: MeetingDetailModel.Tab, width: CGFloat, setting: MeetingsPreferences.Panes.TranscriptPane,
                             sidePanelOpen: Bool, hasTranscript: Bool = true, voicesOpen: Bool = false,
                             summaryOpen: Bool = false) -> TrailingPane? {
        if sidePanelOpen { return .settings }
        if voicesOpen { return .voices }
        if summaryOpen { return .summary }
        // A meeting without a transcript has nothing for the pane: beside "No items yet" it was a second empty state
        // that said the same thing at another height.
        guard tab == .items, hasTranscript else { return nil }
        switch setting {
        case .always: return .transcript
        case .never: return nil
        case .auto: return width >= transcriptPaneMinWidth ? .transcript : nil
        }
    }

    var body: some View {
        HStack(spacing: 0) {
            if inspectorAlone, let pane = trailingPane {
                // Too narrow for the meeting beside it (900 x 600 left the header 280 pt and cut it): the pane takes the
                // column until it closes, with the notices of its Confirm and Undo.
                trailing(pane)
                    .noticeStack(detail.notices, alignment: window.noticePlace.alignment)
                    .safeAreaPadding(.bottom, dockInset)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
            VStack(spacing: 0) {
                header
                Divider()
                // The notices float inside the dock's inset too: put on the padded view, a bottom stack sat under the
                // playing dock, and an answer's Undo was never seen while the next row played.
                tabContent
                    .noticeStack(detail.notices, alignment: window.noticePlace.alignment)
                    // A status bar under the content: the rows and the header keep their place when it comes and goes.
                    .safeAreaInset(edge: .bottom, spacing: 0) { MeetingEngineStrip(detail: detail, window: window) }
                    .safeAreaPadding(.bottom, dockInset)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .frameProbe("meetings.detail.content")
            }
            .onGeometryChange(for: Bool.self, of: { $0.size.width < Self.narrowWidth }) { narrow = $0 }
            }
            if !inspectorAlone, let pane = trailingPane {
                Divider()
                trailing(pane)
                    .safeAreaPadding(.bottom, dockInset)
                    .frame(width: Self.paneWidth)
                    .frame(maxHeight: .infinity)
                    .frameProbe("meetings.detail.trailing")
            }
        }
        .onGeometryChange(for: CGFloat.self, of: { $0.size.width }) { width = $0 }
        // The "This also affects" card is drawn in the window, not as a sheet: a window-modal sheet runs its slide as a
        // loop on the main thread, and opening or closing it froze the window for 0.5 to 1 s (stall stacks of
        // 2026-11-11, NSSheetMoveHelper).
        .overlay { ReachOverlay(detail: detail) }
        .sheet(item: $detail.history) { history in HistorySheetView(detail: detail, history: history) }
        .modifier(MenuSheets(detail: detail, seatsOpen: $seatsOpen, voiceToolsOpen: $voiceToolsOpen))
        .sheet(item: Bindable(window.jobs).openLog) { log in engineLog(log) }
        .onChange(of: window.meeting(detail.id)?.id) { _, _ in detail.listLanded(window.meeting(detail.id)) }
        .onChange(of: detail.rows.value?.rows, initial: true) { _, rows in openRows = rows.map { $0.lazy.filter(\.isOpen).count } }
        .onChange(of: CopySourceKey(source: detail.record.value?.copySource, meetings: window.overview.value?.meetings.count ?? 0),
                  initial: true) { _, key in
            copyTitle = key.source.map { window.meeting($0)?.displayTitle ?? $0 }
        }
        .onChange(of: detail.record.value?.items, initial: true) { _, items in
            openItems = items.map { $0.lazy.filter { $0.status == "suggested" }.count }
        }
        .navigationTitle(detail.record.value?.displayTitle ?? window.meeting(detail.id)?.displayTitle ?? "Meeting")
    }

    /// Below this column width the Voices or the Summary pane takes the whole column instead of standing beside the meeting.
    static let inspectorBesideMinWidth: CGFloat = 760

    /// One of them is open in a column too narrow to show it beside the meeting (the settings panel goes first).
    private var inspectorAlone: Bool {
        Self.inspectorAlone(open: detail.voices.open || detail.summary.open, width: width, sidePanelOpen: window.sidePanelOpen)
    }

    static func inspectorAlone(open: Bool, width: CGFloat, sidePanelOpen: Bool) -> Bool {
        open && !sidePanelOpen && width > 0 && width < inspectorBesideMinWidth
    }

    private var trailingPane: TrailingPane? {
        Self.trailingPane(tab: detail.tab, width: width,
                          setting: MeetingsPreferences.Panes.TranscriptPane(rawValue: transcriptPaneSetting) ?? .auto,
                          sidePanelOpen: window.sidePanelOpen, hasTranscript: window.meeting(detail.id)?.hasTranscript ?? true,
                          voicesOpen: detail.voices.open, summaryOpen: detail.summary.open)
    }

    @ViewBuilder
    private func trailing(_ pane: TrailingPane) -> some View {
        switch pane {
        case .transcript: TranscriptPane(detail: detail)
        case .settings: MeetingsSidePanel(window: window, detail: detail)
        case .voices: VoicesPane(detail: detail) { detail.voices.open = false }
        case .summary: MeetingSummaryPane(detail: detail, showLine: showCited) { detail.summary.open = false }
        }
    }

    /// Goes to a cited line. A pane that covers the meeting closes first, and opens again at the same point.
    private func showCited(_ line: MeetingSummary.CitedLine) {
        if inspectorAlone { detail.summary.open = false }
        detail.showTranscript(line: line.line)
    }

    /// The summary has a place in the header while the service knows summaries and there is a transcript to read or a
    /// summary to show.
    private func showsSummary(_ meeting: OverviewMeeting?) -> Bool {
        detail.summary.isSupported && (meeting?.hasTranscript ?? true || detail.summary.saved != nil)
    }

    private var summaryIsShown: Bool { detail.summary.open && !window.sidePanelOpen }

    // MARK: The engine

    /// The engine's part of the "…" menu: a run on request while the meeting has none, and the log.
    static func engineItems(jobs: EngineJobsModel, meeting: String) -> [MenuButtonItem] {
        guard jobs.isSupported else { return [] }
        var items: [MenuButtonItem] = [.divider]
        if jobs.newest(of: meeting)?.isActive != true {
            items.append(.action("Let the engine guess", enabled: !jobs.starting.contains(meeting)) { jobs.start(meeting) })
        }
        items.append(.action("Engine log…") { jobs.showLog(meeting: meeting) })
        return items
    }

    private func engineLog(_ log: EngineLogModel) -> some View {
        let jobs = window.jobs
        return EngineLogSheet(log: log, runs: jobs.jobs(of: log.meeting),
                              meetingTitle: window.meeting(log.meeting)?.displayTitle ?? "",
                              isCancelling: log.job.map(jobs.cancelling.contains) ?? false,
                              cancel: { jobs.cancel($0) }, close: { jobs.openLog = nil })
            .meetingsLook()
    }

    // MARK: Header

    @ViewBuilder
    private var header: some View {
        let overview = window.meeting(detail.id)
        let record = detail.record.value
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                MeetingHeaderTitle(title: record?.displayTitle ?? overview?.displayTitle ?? "",
                                   editable: record?.title ?? overview?.title ?? "",
                                   editing: Binding(get: { window.renamingMeetingID == detail.id },
                                                    set: { window.renamingMeetingID = $0 ? detail.id : nil }),
                                   rename: { detail.rename(to: $0) })
                Spacer(minLength: 8)
                MenuButton(style: .genHoverPlain(), items: {
                    [.action("Open in New Window") { MeetingsWindow.openExtra(meeting: detail.id) },
                     .action("Duplicate", enabled: !window.duplicating.contains(detail.id)) { window.duplicate(detail.id) },
                     .action("Duplicate clean copy", enabled: !window.duplicating.contains(detail.id)) { window.duplicate(detail.id, withoutItems: true) },
                     .action("Rename…") { window.renamingMeetingID = detail.id },
                     .divider,
                     .action("Seats and microphones…", enabled: record != nil) { seatsOpen = true },
                     .action("Voice tools…", enabled: record != nil) { voiceToolsOpen = true },
                     .action("Voices…", enabled: record != nil) { detail.voices.open = true }]
                        + Self.engineItems(jobs: window.jobs, meeting: detail.id)
                }) {
                    Image(systemName: "ellipsis.circle").font(.system(size: 14)).foregroundStyle(.secondary)
                        .frame(width: 24, height: 22).contentShape(Rectangle())
                }
                .instantTooltip("More: open in a new window, duplicate, rename, seats and microphones, voice tools, voices, the engine")
                .accessibilityLabel("More meeting actions")
                .accessibilityIdentifier("meetings.detail.more")
                if overview?.hasRecording == true, AppParts.isLinked("recorder") {
                    headerAction("Open in the recorder editor", symbol: "film",
                                 tooltip: "Open the screen recording as an editor project, with the transcript as captions",
                                 identifier: "meetings.detail.recorder") { detail.openInRecorder() }
                        .disabled(detail.isBusy("recorder"))
                }
                if showsSummary(overview) {
                    headerAction("Summary", symbol: "checklist", tooltip: detail.summary.tooltip,
                                 identifier: "meetings.detail.summary", isOn: summaryIsShown) {
                        if summaryIsShown { detail.summary.open = false } else { detail.showSummary() }
                    }
                }
                headerAction("History", symbol: "clock.arrow.circlepath",
                             tooltip: "Every decision on this meeting: who made it, when and why, each with an Undo",
                             identifier: "meetings.detail.history") { detail.openHistory() }
                headerAction("Export", symbol: "square.and.arrow.up", tooltip: exportTooltip(record),
                             identifier: "meetings.detail.export") { detail.export() }
                    .disabled(record == nil || detail.isBusy("export"))
            }
            if window.liveUpdatesOff {
                // R36, G46: without events a row decided elsewhere would not change; say so, with the way back.
                WrapLayout(spacing: 8, lineSpacing: 4) {
                    Label("Live updates off: changes made elsewhere show after a reload", systemImage: "antenna.radiowaves.left.and.right.slash")
                        .font(.system(size: 12)).foregroundStyle(KitPalette.modified)
                    if let lastRead = detail.lastSuccessfulRead {
                        (Text("Last read ") + Text(lastRead, style: .relative) + Text(" ago"))
                            .font(.system(size: 11)).foregroundStyle(.secondary)
                            .accessibilityIdentifier("meetings.detail.lastRead")
                    }
                    Button("Reload") { window.reloadAll() }.buttonStyle(.link).font(.system(size: 12))
                        .accessibilityIdentifier("meetings.detail.reload")
                }
            }
            // The time, the badges, the project, the labels and the people share one wrapping line: the header is the
            // title line and this line (window audit, change 1). The people strip under it, a seats button and a constant
            // "Suggested agent findings: not applied" took three more rows and were cut at the right edge.
            WrapLayout(spacing: 8, lineSpacing: 8) {
                Text(verbatim: whenLine(overview)).font(.system(size: 12).monospacedDigit()).foregroundStyle(.secondary)
                if let overview { MeetingBadgesView(meeting: overview, open: { detail.show($0) }) }
                if let reason = record?.recording?.stopReason, reason == "failed" || reason == "error" {
                    Badge("Recording failed", color: KitPalette.removed, symbol: "exclamationmark.triangle")
                        .instantTooltip("The screen recording stopped by itself (\(reason)); the frames until then are kept.")
                }
                if let source = record?.copySource { copyChip(source, title: copyTitle ?? source) }
                if Self.headerShowsProjectPicker(project: record?.project, tab: detail.tab) { projectPicker(record) }
                labelsPicker(record)
                MeetingPeopleChip(detail: detail)
                if let record, record.seats == nil {
                    Button { seatsOpen = true } label: {
                        Label("Seats not set: voice naming is off", systemImage: "chair")
                            .font(.system(size: 12))
                    }
                    .buttonStyle(.genHoverPlain())
                    .instantTooltip("Review suggested seats")
                    .accessibilityIdentifier("meetings.seats.review")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if let failure = detail.record.failure {
                NoticePill(text: failure.sentence, more: failure.detail, tone: .error,
                           fixes: [.button("Retry", symbol: "arrow.clockwise") { detail.reloadRecord() },
                                   failure.detailsFix { detail.reloadRecord() }])
            }
            // The picker lists the proposals and the known projects; a failed read of either says so here, so a short
            // list is never mistaken for the whole one.
            ForEach(MeetingsUnread.of([(.proposals, detail.proposals.failure), (.projects, window.settings.failure)]), id: \.source) { unread in
                NoticePill(text: unread.text, more: unread.failure.detail, tone: .error,
                           fixes: [.button("Retry", symbol: "arrow.clockwise") {
                               if unread.source == .proposals { detail.loadProposals() } else { window.loadSettings() }
                           }, unread.failure.detailsFix {
                               if unread.source == .proposals { detail.loadProposals() } else { window.loadSettings() }
                           }])
            }
            GenSegmentedTabs("Meeting tab", items: MeetingDetailModel.Tab.allCases.map { tabItem($0, record) },
                             selection: Binding(get: { detail.tab }, set: { detail.show($0) }), minSegmentWidth: narrow ? 0 : 84,
                             identifier: "meetings.detail.tabs", fillsWidth: narrow, size: narrow ? .regular : .large)
                .frameProbe("meetings.detail.tabs")
        }
        .padding(.horizontal, 16).padding(.top, 12).padding(.bottom, 10)
        .frameProbe("meetings.detail.header")
    }


    /// A labelled action, or its icon with the same words as tooltip and label when the column is narrow.
    @ViewBuilder
    private func headerAction(_ title: String, symbol: String, tooltip: String, identifier: String,
                              isOn: Bool = false, action: @escaping () -> Void) -> some View {
        if narrow {
            IconButton(systemName: symbol, tooltip: "\(title): \(tooltip)", tint: isOn ? Color.accentColor : nil, action: action)
                .accessibilityLabel(title)
                .accessibilityIdentifier(identifier)
                .accessibilityAddTraits(isOn ? .isSelected : [])
        } else {
            GhostButton(title, symbol: symbol, tooltip: tooltip, hue: isOn ? .play : .neutral, identifier: identifier, action: action)
                .accessibilityAddTraits(isOn ? .isSelected : [])
        }
    }

    private func whenLine(_ meeting: OverviewMeeting?) -> String {
        guard let meeting else { return "" }
        return [MeetingsFormat.dayTitle(meeting.day), MeetingsFormat.time(meeting.start), MeetingsFormat.length(meeting.durationSec)]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    private func exportTooltip(_ record: MeetingRecordView?) -> String {
        guard let project = record?.project else { return "Write the polished transcript as a markdown note; it asks where" }
        if let folder = window.settings.value?.projects[project]?.export?.folder {
            return "Write the polished transcript into \((folder as NSString).abbreviatingWithTildeInPath)"
        }
        return "Write the polished transcript as a markdown note; it asks for the \(project) folder once"
    }

    /// A tab with its glyph (a wide header only) and its count: the open rows of Items in the colour of a question,
    /// the files of Context without one.
    private func tabItem(_ tab: MeetingDetailModel.Tab, _ record: MeetingRecordView?) -> GenSegmentedTabs<MeetingDetailModel.Tab>.Item {
        var count: Int?
        var hue = KitHue.neutral
        if let record {
            switch tab {
            case .items:
                count = openRows ?? openItems
                hue = .ask
            case .context: count = record.context.count
            default: break
            }
        }
        return .init(tab, tab.title, symbol: narrow ? nil : tab.symbol, count: count == 0 ? nil : count, hue: hue)
    }

    private func projectPicker(_ record: MeetingRecordView?) -> some View {
        MeetingProjectPicker(detail: detail, record: record, known: window.settings.value?.projectNames ?? [],
                             select: { [detail] in detail.setProject($0) })
    }

    /// The header holds the project menu, except on the Items tab of a meeting without one: that tab's empty state
    /// holds it instead, so the menu shows once.
    static func headerShowsProjectPicker(project: String?, tab: MeetingDetailModel.Tab) -> Bool {
        project != nil || tab != .items
    }

    private func labelsPicker(_ record: MeetingRecordView?) -> some View {
        let labels = record?.labels ?? []
        let known = record?.project.flatMap { window.settings.value?.projects[$0]?.labels } ?? []
        let all = (known + labels.filter { !known.contains($0) })
        // The labels are items of the header's wrapping line, so many labels wrap to a new row; in an HStack the last
        // ones were squeezed until "+ Label" broke into two lines (2026-11-05).
        return Group {
            ForEach(all, id: \.self) { label in
                let on = labels.contains(label)
                Button {
                    detail.toggleLabel(label, on: !on)
                } label: {
                    Badge(label, color: on ? KitPalette.renamed : KitPalette.faint, look: on ? .filled : .tag,
                          symbol: on ? "checkmark" : "plus")
                }
                .buttonStyle(.genHoverPlain())
                .disabled(detail.isBusy("label.\(label)"))
                .instantTooltip(on ? "Remove the label \(label)" : "Add the label \(label)")
                .accessibilityAddTraits(on ? .isSelected : [])
            }
            AddLabelButton(enabled: record?.project != nil, labels: record?.labels ?? []) { detail.toggleLabel($0, on: true) }
        }
    }

    /// "Copy of <title>": the meeting this one was duplicated from, one click away. It stood as the source's record id
    /// in a line of its own.
    private func copyChip(_ source: String, title: String) -> some View {
        let short = title.count > 34 ? String(title.prefix(32)) + "…" : title
        return Button { window.select(source) } label: {
            Badge("Copy of \(short)", color: KitPalette.dim, symbol: "doc.on.doc")
        }
        .buttonStyle(.genHoverPlain())
        .instantTooltip("This meeting is a copy of \(title). Open that meeting")
        .accessibilityLabel("Copy of \(title), open it")
        .accessibilityIdentifier("meetings.detail.copySource")
    }

    static func pickerLabel(symbol: String, text: String, warn: Bool) -> some View {
        HStack(spacing: 5) {
            Image(systemName: symbol).font(.system(size: 11))
            Text(verbatim: text).font(.system(size: 12, weight: .medium))
            Image(systemName: "chevron.up.chevron.down").font(.system(size: 8, weight: .semibold)).foregroundStyle(.secondary)
        }
        .foregroundStyle(warn ? AnyShapeStyle(KitPalette.modified) : AnyShapeStyle(.primary))
        .padding(.horizontal, 8).padding(.vertical, 4)
        .background(.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 6))
    }

    // MARK: Tabs

    @ViewBuilder
    private var tabContent: some View {
        switch detail.tab {
        case .transcript: TranscriptTab(detail: detail)
        case .screen: ScreenTab(detail: detail)
        case .items: ItemsTab(detail: detail, projectPicker: AnyView(projectPicker(detail.record.value)))
        case .speakers: SpeakersTab(detail: detail)
        case .context: ContextTab(detail: detail)
        }
    }
}

/// The meeting's project menu, in the header and in the Items tab's no-project state. `select` writes the pick.
struct MeetingProjectPicker: View {
    let detail: MeetingDetailModel
    let record: MeetingRecordView?
    let known: [String]
    let select: (String?) -> Void

    var body: some View {
        let current = record?.project
        MenuButton(items: {
            // A meeting with a project reads its proposals only now (or on the hover before): say so in the menu.
            detail.ensureProposals()
            let read = detail.proposals.value?.proposals
            return Self.items(current: current, proposed: read?.projects ?? [], likely: read?.likely,
                              reading: detail.proposals.isLoading, known: known, select: select)
        }) {
            MeetingDetailView.pickerLabel(symbol: "folder", text: current ?? "No project", warn: current == nil)
        }
        .disabled(record == nil || detail.isBusy("project"))
        .onHover { if $0 { detail.ensureProposals() } }
        .instantTooltip("The meeting's project: its dictionary, labels and export folder apply")
        .accessibilityLabel("Project: \(current ?? "none")")
    }

    /// The menu at the click: the proposed projects with their points, each with its strongest reasons under it, the
    /// other known projects, then "No project".
    static func items(current: String?, proposed: [AssignProposals.Project], likely: String? = nil, reading: Bool, known: [String],
                      select: @escaping (String?) -> Void) -> [MenuButtonItem] {
        var items: [MenuButtonItem] = []
        if proposed.isEmpty, reading {
            items.append(.note("Reading the proposed projects…"))
            items.append(.divider)
        }
        if !proposed.isEmpty {
            items.append(.note(current == nil ? likely.map { "This looks like \($0)" } ?? "Proposed" : "Proposed"))
            for proposal in proposed {
                items.append(.action("\(proposal.project)  (\(Int(proposal.score.rounded())) points)", checked: proposal.project == current) {
                    select(proposal.project)
                })
                items += (proposal.because ?? []).prefix(3).map { .note("     \(Self.short($0))") }
            }
            items.append(.divider)
        }
        items += known.filter { name in !proposed.contains { $0.project == name } }.map { name in
            .action(name, checked: name == current) { select(name) }
        }
        items.append(.divider)
        items.append(.action("No project", checked: current == nil) { select(nil) })
        return items
    }

    /// A menu is as wide as its longest line, and a reason can list many people.
    private static func short(_ text: String) -> String { text.count > 80 ? String(text.prefix(78)) + "…" : text }
}

/// What the copy chip's title depends on: the source id and the list it is looked up in.
private struct CopySourceKey: Equatable {
    let source: String?
    let meetings: Int
}

/// The sheets of the header's "…" menu: the seats and microphones, and the voice tools.
private struct MenuSheets: ViewModifier {
    @Bindable var detail: MeetingDetailModel
    @Binding var seatsOpen: Bool
    @Binding var voiceToolsOpen: Bool

    func body(content: Content) -> some View {
        content
            .sheet(isPresented: $seatsOpen) {
                MeetingSeatsEditor(seats: detail.record.value?.seats, load: { try await detail.suggestedSeats() },
                                   save: { try await detail.saveSeats($0, ifAbsent: $1) }, saved: { seatsOpen = false })
            }
            .sheet(isPresented: $voiceToolsOpen) { MeetingVoiceToolsSheet(detail: detail) { voiceToolsOpen = false } }
    }
}

/// "+ Label": a popover with one field; Return adds, Esc closes. A new label joins the project's labels.
private struct AddLabelButton: View {
    let enabled: Bool
    /// The meeting's labels: the field clears and the popover closes once the new one is among them and the field still
    /// shows it, so a refused label, or one typed while the add ran, keeps what was typed.
    let labels: [String]
    let add: (String) -> Void
    @State private var open = false
    @State private var text = ""
    @State private var pending = SentDraft<String>()
    @FocusState private var focused: Bool

    var body: some View {
        Button {
            open = true
        } label: {
            Label("Label", systemImage: "plus").font(.system(size: 12)).labelStyle(.titleAndIcon)
        }
        .buttonStyle(.genHoverPlain())
        .disabled(!enabled)
        .instantTooltip(enabled ? "Add a new label to this meeting and its project" : "Choose a project first: labels belong to a project")
        .popover(isPresented: $open, arrowEdge: .bottom) {
            HStack {
                TextField("New label", text: $text)
                    .textFieldStyle(.roundedBorder).frame(width: 180)
                    .focused($focused)
                    .onSubmit(commit)
                Button("Add", action: commit).disabled(text.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            .padding(12)
            .onAppear { focused = true }
        }
        .onChange(of: labels) { _, now in
            guard pending.clears(form: text.trimmingCharacters(in: .whitespaces), saved: { now.contains($0) }) else { return }
            text = ""
            open = false
        }
        .onChange(of: open) { _, isOpen in
            if !isOpen { pending.reset() }
        }
    }

    private func commit() {
        switch LabelCommit(typed: text, labels: labels) {
        case .nothing:
            return
        case .present:
            pending.reset()
            text = ""
            open = false
        case .add(let label):
            pending.send(label)
            add(label)
        }
    }
}

/// What a pane says for a meeting with no source that has a transcript or audio, where the CLI answers
/// `[no-transcript-source]`: an empty state, not the refusal as an error.
struct NoTranscriptSource {
    /// What the pane would list ("transcript", "speakers").
    let what: String
    /// Opens the Screen tab; nil when the meeting has no screen recording either.
    let showScreen: (() -> Void)?
    /// The meeting a source can be linked to ("Link a meeting…"); nil where nothing can link one.
    var linkTo: MeetingDetailModel? = nil

    static let code = "no-transcript-source"
}

/// A pane's read state in one place: the content, a spinner with what is being read, or the error with Retry.
struct LoadablePane<Value: Equatable, Content: View>: View {
    let state: Loadable<Value>
    let reading: String
    let retry: () -> Void
    var noSource: NoTranscriptSource? = nil
    @ViewBuilder let content: (Value) -> Content
    @State private var linking = false

    var body: some View {
        if let noSource, state.failure?.code == NoTranscriptSource.code {
            // Linking is the next step; the screen recording is the other way on, when there is one (audit M9).
            let link: (() -> Void)? = noSource.linkTo == nil ? nil : { linking = true }
            EmptyState(symbol: "waveform.slash", text: "This meeting has no \(noSource.what)",
                       detail: "It has no linked source with a transcript or audio, so there is nothing to list yet. Its Wispr Flow meeting brings both.",
                       actionTitle: link == nil ? (noSource.showScreen == nil ? nil : "Show the screen recording") : "Link a meeting…",
                       action: link ?? noSource.showScreen,
                       secondary: link == nil ? nil : noSource.showScreen.map { EmptyState.Secondary("Show the screen recording", symbol: "display", perform: $0) })
                .sheet(isPresented: $linking) {
                    if let meeting = noSource.linkTo { LinkSourceSheet(detail: meeting) { linking = false } }
                }
        } else {
            pane
        }
    }

    private var pane: some View {
        VStack(spacing: 0) {
            if let failure = state.failure {
                NoticePill(text: failure.sentence, more: failure.detail, tone: .error,
                           fixes: [.button("Retry", symbol: "arrow.clockwise", perform: retry), failure.detailsFix(retry: retry)])
                    .padding(12)
            }
            if let value = state.value {
                content(value)
            } else if state.failure == nil {
                VStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(reading).font(.system(size: 12)).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                Spacer()
            }
        }
    }
}

/// The meeting's title in the header. A double click edits it in place (Rename… in a menu too): Return or a click
/// elsewhere saves it, Escape keeps the old one.
private struct MeetingHeaderTitle: View {
    /// What the header shows ("Untitled meeting" for an empty title), and the title the field starts from.
    let title: String
    let editable: String
    @Binding var editing: Bool
    let rename: (String) -> Void
    @State private var draft = ""
    @State private var cancelled = false
    @FocusState private var focused: Bool
    @FocusState private var titleFocused: Bool
    @AccessibilityFocusState private var titleAccessibilityFocused: Bool

    var body: some View {
        if editing {
            TextField("Meeting title", text: $draft)
                .textFieldStyle(.plain)
                .font(.system(size: 17, weight: .semibold))
                .focused($focused)
                .onSubmit { finish(save: true, restoreFocus: true) }
                .onExitCommand { finish(save: false, restoreFocus: true) }
                .onAppear {
                    draft = editable
                    cancelled = false
                    // A menu action inserts this field before AppKit restores the menu's old responder.
                    DispatchQueue.main.async {
                        guard editing else { return }
                        focused = true
                    }
                }
                .onChange(of: focused) { _, now in
                    if !now { finish(save: !cancelled) }
                }
                .accessibilityIdentifier("meetings.detail.title.field")
        } else {
            Text(verbatim: title)
                .font(.system(size: 17, weight: .semibold)).lineLimit(2)
                .contentShape(Rectangle())
                .onTapGesture(count: 2) { editing = true }
                .instantTooltip("Double-click to rename")
                .focusable()
                .focused($titleFocused)
                .onKeyPress(.return) {
                    editing = true
                    return .handled
                }
                .onKeyPress(.space) {
                    editing = true
                    return .handled
                }
                .accessibilityAddTraits(.isButton)
                .accessibilityAction { editing = true }
                .accessibilityAction(named: "Rename") { editing = true }
                .accessibilityFocused($titleAccessibilityFocused)
                .accessibilityIdentifier("meetings.detail.title")
        }
    }

    private func finish(save: Bool, restoreFocus: Bool = false) {
        guard editing else { return }
        cancelled = !save
        if save { rename(draft) }
        editing = false
        if restoreFocus {
            DispatchQueue.main.async {
                guard !editing else { return }
                titleFocused = true
                titleAccessibilityFocused = true
            }
        }
    }
}

enum LabelCommit: Equatable {
    case nothing
    case present
    case add(String)

    init(typed: String, labels: [String]) {
        let label = typed.trimmingCharacters(in: .whitespaces)
        if label.isEmpty {
            self = .nothing
        } else if labels.contains(label) {
            self = .present
        } else {
            self = .add(label)
        }
    }
}
