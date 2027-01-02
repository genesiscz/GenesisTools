import Combine
import Foundation
import SwiftUI

/// A key of the web's table (`src/work/ui/lib/keys.ts`) that acts on the selected item, so both surfaces share one
/// set of keys: `s` the state menu, `a` the worker menu (Me first, so `a` then Return claims), `⇧D` the due day,
/// `t` or `l` the tags, `m` the move picker. Claim has no key of its own.
public enum WorkItemKey: String, CaseIterable, Sendable {
    case state, assign, claim, due, tags, move

    public var cap: String {
        switch self {
        case .state: return "S"
        case .assign: return "A"
        case .claim: return ""
        case .due: return "⇧D"
        case .tags: return "T"
        case .move: return "M"
        }
    }

    /// The action's words in a menu or the command palette.
    public var title: String {
        switch self {
        case .state: return "Change the state…"
        case .assign: return "Give it to a worker…"
        case .claim: return "Claim it"
        case .due: return "Set the due day…"
        case .tags: return "Edit the tags…"
        case .move: return "Move to another parent…"
        }
    }

    /// The key of a press. Another chord is nobody's.
    public init?(characters: String, shift: Bool, otherModifiers: Bool) {
        guard !otherModifiers else { return nil }
        switch (characters.lowercased(), shift) {
        case ("s", false): self = .state
        case ("a", false): self = .assign
        case ("d", true): self = .due
        case ("t", false), ("l", false): self = .tags
        case ("m", false): self = .move
        default: return nil
        }
    }

    public func isOffered(state: String, claimed: Bool) -> Bool {
        switch self {
        case .claim: return ["open", "reopened"].contains(state) && !claimed
        case .move: return WorkRowValue.openStates.contains(state)
        case .state, .assign, .due, .tags: return true
        }
    }
}

/// A menu of the selected item.
public struct WorkMenuRequest: Equatable, Sendable {
    public let ref: String
    public let key: WorkItemKey
    /// Each opening is its own request, so a write that ends late closes only the menu that started it.
    public let id = UUID()
}

/// A press of the move key, for the inspector button that holds the picker.
public struct WorkVerbRequest: Equatable, Sendable {
    public let ref: String
    /// Each press is a new request, so the same key twice closes what it opened.
    public let id = UUID()
}

/// The view options of the plan tree, kept in the app's defaults so they outlast the window.
@MainActor
public final class WorkOutlinePreferences: ObservableObject {
    public static let shared = WorkOutlinePreferences()
    static let openLevelsKey = "genesiskit.work.outline.openLevels"
    static let dragKey = "genesiskit.work.outline.dragToMove"
    static let rowActionsKey = "genesiskit.work.rowActions"
    static let oneLineRowsKey = "genesiskit.work.oneLineRows"
    static let verbKeysKey = "genesiskit.work.verbKeys"
    static let emptySectionsKey = "genesiskit.work.emptySections"
    /// The plan-tree rows a reader opened or closed against the open-levels setting, per project (`WorkFoldStore`).
    static let foldKey = "genesiskit.work.outline.fold"
    private let store: UserDefaults

    /// Rows on this many levels start open; 0 opens every level.
    @Published public var openLevels: Int {
        didSet { store.set(openLevels, forKey: Self.openLevelsKey) }
    }
    /// A plan-tree row can be dragged onto another row to move it below that one.
    @Published public var dragToMove: Bool {
        didSet { store.set(dragToMove, forKey: Self.dragKey) }
    }
    /// Every row of a list with an inspector draws its Finish and Drop under its title. Off: the selected item's
    /// inspector holds them, and a row is one line.
    @Published public var actionsOnRows: Bool {
        didSet { store.set(actionsOnRows, forKey: Self.rowActionsKey) }
    }

    /// A row of a list with an inspector is one line: severity, ref, state, title and facts. Off: a long title wraps,
    /// the ref shows while searching by words, and a spotted row keeps its words under it.
    @Published public var oneLineRows: Bool {
        didSet { store.set(oneLineRows, forKey: Self.oneLineRowsKey) }
    }
    /// S, A, ⇧D, T and M act on the selected item (`WorkItemKey`), and its buttons show the keys.
    @Published public var verbKeys: Bool {
        didSet { store.set(verbKeys, forKey: Self.verbKeysKey) }
    }
    /// The item details keep a section with nothing in it (waiting, blockers, triggers, close check). Off: a "+" chip
    /// adds it.
    @Published public var showsEmptySections: Bool {
        didSet { store.set(showsEmptySections, forKey: Self.emptySectionsKey) }
    }

    public init(store: UserDefaults = .standard) {
        self.store = store
        oneLineRows = store.object(forKey: Self.oneLineRowsKey) as? Bool ?? true
        verbKeys = store.object(forKey: Self.verbKeysKey) as? Bool ?? true
        showsEmptySections = store.object(forKey: Self.emptySectionsKey) as? Bool ?? false
        openLevels = store.object(forKey: Self.openLevelsKey) as? Int ?? WorkOutlineFolds.defaultOpenLevels
        dragToMove = store.object(forKey: Self.dragKey) as? Bool ?? true
        actionsOnRows = store.object(forKey: Self.rowActionsKey) as? Bool ?? false
    }

    /// Reads the options again: the settings window is another writer of the same store.
    public func refresh() {
        let levels = store.object(forKey: Self.openLevelsKey) as? Int ?? WorkOutlineFolds.defaultOpenLevels
        let drag = store.object(forKey: Self.dragKey) as? Bool ?? true
        if openLevels != levels { openLevels = levels }
        if dragToMove != drag { dragToMove = drag }
        let oneLine = store.object(forKey: Self.oneLineRowsKey) as? Bool ?? true
        let keys = store.object(forKey: Self.verbKeysKey) as? Bool ?? true
        let empty = store.object(forKey: Self.emptySectionsKey) as? Bool ?? false
        if oneLineRows != oneLine { oneLineRows = oneLine }
        if verbKeys != keys { verbKeys = keys }
        if showsEmptySections != empty { showsEmptySections = empty }
    }

    /// The depth above which rows start open.
    public var openDepth: Int { Self.depth(openLevels) }
    static func depth(_ levels: Int) -> Int { levels <= 0 ? .max : levels }

    /// The saved plan-tree rows per project. A value this build cannot read counts as none, so the setting decides.
    func savedFolds() -> [String: WorkSavedFolds] {
        WorkFoldStore.read(store.object(forKey: Self.foldKey)).store?.projects ?? [:]
    }

    /// Saves one project's rows and keeps the other projects as stored, so two windows keep each other's rows. A
    /// value a later build wrote stays as it is.
    func saveFolds(_ folds: WorkSavedFolds, project: String) {
        let stored = WorkFoldStore.read(store.object(forKey: Self.foldKey))
        guard !stored.newer else { return }
        var value = stored.store ?? WorkFoldStore()
        value.projects[project] = folds.isEmpty ? nil : folds
        guard value != (stored.store ?? WorkFoldStore()) else { return }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(value) else { return }
        store.set(String(decoding: data, as: UTF8.self), forKey: Self.foldKey)
    }
}

/// A move on the window's undo list. Its handlers hold it, so the undo manager's unowned target stays alive while
/// Undo or Redo can reach the step.
private final class WorkMoveStep: Sendable {
    let ref: String
    /// "Move “title”", the name Edit > Undo and Redo show.
    let name: String
    let from: WorkMovePlace
    let to: WorkMovePlace

    init(ref: String, name: String, from: WorkMovePlace, to: WorkMovePlace) {
        self.ref = ref; self.name = name; self.from = from; self.to = to
    }
}

/// How a selection came, which decides whether the list scrolls to it.
public enum WorkSelectionOrigin: Sendable {
    /// A click on a row the reader sees: the list stays where it is.
    case click
    /// Up or Down: the list scrolls only when the row is not wholly on screen, without a glide.
    case keyboard
    /// A link, the history, the inspector or a find: the list brings the row into view.
    case route
}

public enum WorkLiveState: Equatable, Sendable {
    case live, catchingUp, stopped(reason: String)
}

/// The state of the Work screen of one project. It loads through a `WorkSource` and runs the writes of the rows.
///
/// Every session writes the store (to-do rows, handoffs, spots), and one reload costs about 1.3 s of CPU in the
/// service at today's sizes. So a change of the store only marks the screen stale: one reload runs at the end of a
/// burst, at most once per `reloadInterval`, never two at once, and none while the screen cannot be seen
/// (`setVisible(false)`); the first look after that reloads once if anything changed.
@MainActor
public final class WorkScreenModel: ObservableObject {
    public enum Pane: String, CaseIterable, Sendable {
        case items, notify
        public var title: String { self == .items ? "Items" : "Notifications" }
    }

    @Published public private(set) var projects: [String] = []
    /// The first project read for this activation ended, whatever it found. An empty store settles here.
    @Published public private(set) var projectsLoaded = false
    @Published public var project: String? {
        didSet {
            // Whatever the branches below decide, a project that opened reads its sessions and the web's looks.
            defer { if project != oldValue { openedProjectLooks() } }
            openingCandidates = nil // A row click or history navigation takes precedence over the pending opening choice.
            if adoptingItemProject {
                // A later read can discover a move. Keep the reader in the original list until they follow it.
                if let movedFrom, project == movedFrom { return }
                if let oldValue, project != oldValue, itemDetail?.item.project == oldValue || movedFrom == oldValue {
                    movedFrom = oldValue
                    project = oldValue
                } else if project != oldValue {
                    resetFind()
                    clearProjectEdits()
                }
                return
            }
            if project != oldValue || itemRef != nil {
                resetFind()
                itemRef = nil
                itemDetail = nil
                snapshot = nil
                notifyRows = []
                clearProjectEdits()
                if failure != nil { failure = nil }
                isFirstLoad = true
                read()
            }
        }
    }
    @Published public var pane: Pane = .items {
        didSet {
            if pane != oldValue {
                if failure != nil { failure = nil }
                if pane == .notify { clearMultiSelection(); itemRef = nil; itemDetail = nil }
                read()
            }
        }
    }
    @Published public private(set) var itemRef: String? {
        didSet { if itemRef != oldValue { verbRequest = nil; menu = nil } }
    }
    /// The selected row's own fields while its read runs, so the inspector shows its title in the frame of the click.
    @Published public private(set) var itemPreview: WorkItemDetail.Item?
    /// How the newest selection came; the list reads it to decide whether to scroll.
    public private(set) var selectionOrigin: WorkSelectionOrigin = .route
    /// The rows of a multi-row selection (⌘-click, ⇧-click, ⌘A) in list order; empty while one row or none is selected.
    /// The open item (`itemRef`) stays as it was, and the inspector shows a summary of these instead.
    @Published public private(set) var selectedRefs: [String] = []
    /// Where a ⇧-click extends from: the newest row clicked.
    private var selectionAnchor: String?
    @Published public private(set) var itemDetail: WorkItemDetail? {
        didSet { if let itemDetail { receivedDetail(itemDetail) } }
    }
    private var adoptingItemProject = false
    @Published public private(set) var snapshot: WorkSnapshotValue? {
        didSet {
            updateResults()
            if snapshot != nil { loadIndexIfNeeded(); revealRouteIfReady() }
        }
    }
    private var confirmedSnapshot: WorkSnapshotValue?
    private var pendingItemStates: [String: String] = [:]
    public private(set) var rowAnimation: Bool?
    @Published public private(set) var notifyRows: [WorkNotifyRow] = []
    @Published public private(set) var notifyLoaded = false
    /// The trigger checks and reminders of this Mac, read with the notify rules; nil until read or when the service has
    /// none.
    @Published public private(set) var machine: WorkMachineSettings?
    /// The machine settings whose write is on its way.
    @Published public private(set) var machinePending: Set<WorkMachineSetting> = []
    /// The install of the daemon task that runs the trigger checks: idle, on its way, or failed with its report.
    @Published public private(set) var triggersInstall: WorkTriggersTaskState = .idle
    /// The uninstall of that daemon task: idle, on its way, or failed with its report.
    @Published public private(set) var triggersUninstall: WorkTriggersTaskState = .idle
    @Published public private(set) var isLoading = false
    @Published public private(set) var isFirstLoad = true
    @Published public private(set) var live: WorkLiveState = .live
    @Published public private(set) var failure: String?
    /// The newest retained outcome. Dismissing it may reveal an older outcome.
    @Published public private(set) var notice: WorkActionOutcome?
    @Published public private(set) var notices: [WorkActionNotice] = [] {
        didSet { notice = notices.last?.outcome }
    }
    /// Items with a write on its way; their row shows it and refuses a second click.
    @Published public private(set) var pending: Set<String> = []
    /// A verb key pressed for the open item, for the inspector button that opens a popover.
    @Published public private(set) var verbRequest: WorkVerbRequest?
    /// The open menu of the selected item.
    @Published public private(set) var menu: WorkMenuRequest?
    @Published public private(set) var notifyPending: [String: String] = [:]
    @Published public private(set) var notifyCommand: String?
    public let noticeStack = NoticeStackModel()
    private static let retainedItemNoticeLimit = 8
    /// The stacked copy of each item notice, so closing or replacing one closes its card too.
    private var stackedNotices: [UUID: StackedNotice.ID] = [:]
    private var notifyGeneration = UUID()

    private let source: WorkSource
    private var openingCandidates: [String]?
    /// The shortest time between two reloads that a change of the store starts.
    let reloadInterval: TimeInterval
    /// How long a burst must be quiet before its reload, within `reloadInterval`.
    let settle: TimeInterval
    private var listening: Task<Void, Never>?
    private var active = false
    private var wake: NSObjectProtocol?
    private var retry: Task<Void, Never>?
    private var retryIndex = 0
    private let retryDelays: [TimeInterval]
    private let catchUpDelay: TimeInterval
    private var opening: Task<Void, Never>?
    private var loading: Task<Void, Never>?
    /// The load that owns `loading`; a cancelled older one never clears it.
    private var loadToken = UUID()
    private var lastReload = Date.distantPast
    private var trailing: Task<Void, Never>?
    /// A change arrived that no reload has read yet.
    private var stale = false
    private var projectsStale = false
    public private(set) var visible = true
    /// Reloads that a change of the store started, for tests and the bench.
    private(set) var changeReloads = 0

    public init(source: WorkSource, reloadInterval: TimeInterval = 3, settle: TimeInterval = 0.5,
                retryDelays: [TimeInterval] = [5, 15, 60], catchUpDelay: TimeInterval = 1,
                outlinePreferences: WorkOutlinePreferences? = nil) {
        self.source = source
        self.reloadInterval = reloadInterval
        self.settle = settle
        self.retryDelays = retryDelays
        self.catchUpDelay = catchUpDelay
        let preferences = outlinePreferences ?? .shared
        self.outlinePreferences = preferences
        openDepth = preferences.openDepth
        let saved = preferences.savedFolds()
        outlineFolds = saved.mapValues { WorkOutlineFolds(opened: Set($0.open), closed: Set($0.closed)) }
        // A launch keeps no time for each row, so the saved open rows count as older than the saved closed ones.
        foldOrder = saved.mapValues { $0.open + $0.closed }
        // `@Published` sends before it stores, so the new value comes from the publisher.
        preferenceWatch = preferences.$openLevels.dropFirst().sink { [weak self] levels in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.openDepth = WorkOutlinePreferences.depth(levels)
                self.updateResults()
            }
        }
    }

    // MARK: - Live

    /// Whether anyone can see the screen (the hub window is not covered, minimized or hidden). Hidden, a change
    /// waits; shown again, one reload reads what changed meanwhile.
    public func setVisible(_ next: Bool) {
        guard next != visible else { return }
        visible = next
        guard active else { return }
        if next {
            reconnect()
        } else {
            opening?.cancel()
            stopListening()
            cancelRead()
            cancelLooksRead()
        }
    }

    /// On entry, open the first matching candidate or the first listed project. Without an opening preference,
    /// keep the current selection. A choice made while the list loads takes precedence.
    public func activate(preferring projects: [String]? = nil) {
        guard !active else { return }
        active = true
        if projectsLoaded { projectsLoaded = false }
        outlinePreferences.refresh()
        if itemRef != nil, stale || companionReadNeeded { reload() }
        openingCandidates = projects
        looksStale = true
        if visible { listen() }
        wake = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification,
            object: nil, queue: .main) { [weak self] _ in Task { @MainActor in self?.reconnect() } }
        let previousLoad = loadToken
        opening = Task {
            guard visible, !Task.isCancelled else { return }
            projectsStale = false
            await loadProjects()
            if !Task.isCancelled && loadToken == previousLoad && itemRef == nil { read() }
            // The screen shows after time away; a project that opened meanwhile has started this read already.
            if !Task.isCancelled { readLooksIfNeeded() }
        }
    }

    /// The screen left: no more reloads while nobody sees it.
    public func deactivate() {
        active = false
        if let wake { NSWorkspace.shared.notificationCenter.removeObserver(wake); self.wake = nil }
        invalidateFindReads()
        opening?.cancel()
        opening = nil
        stopListening()
        cancelRead()
        cancelLooksRead()
    }

    private func cancelRead() {
        loading?.cancel()
        loading = nil
        loadToken = UUID()
        if isLoading { isLoading = false }
        if live == .catchingUp { live = .live }
        stale = true
        projectsStale = true
    }

    private func stopListening() {
        listening?.cancel()
        listening = nil
        trailing?.cancel()
        trailing = nil
        retry?.cancel()
        retry = nil
        retryIndex = 0
    }

    public func reconnect() {
        guard active, visible else { return }
        stopListening()
        restart()
        readLooksSoon()
    }

    private func restart() {
        PerfSpans.measure("work.live.reconnect") { listen() }
        if projectsStale {
            schedule()
        } else {
            read()
        }
    }

    private func listen() {
        listening?.cancel()
        if live != .live { live = .live }
        let stream = source.changes()
        listening = Task { [weak self] in
            for await event in stream {
                guard !Task.isCancelled, let self else { return }
                switch event {
                case .localChange:
                    self.changed()
                case .serviceChange:
                    self.retryIndex = 0
                    self.changed()
                case .serviceDisconnected:
                    self.serviceDisconnected()
                }
            }
            guard !Task.isCancelled, let self else { return }
            self.listening = nil
            self.serviceDisconnected()
        }
    }

    private func serviceDisconnected() {
        live = .stopped(reason: "The GenesisTools service stopped.")
        guard retry == nil, retryDelays.indices.contains(retryIndex) else { return }
        let delay = retryDelays[retryIndex]
        retryIndex += 1
        retry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self else { return }
            self.retry = nil
            self.restart()
        }
    }

    public func loadProjects() async {
        do {
            let names = try await source.projects()
            guard !Task.isCancelled else { return }
            if project == nil && itemRef == nil && failure != nil { failure = nil }
            if projects != names {
                projects = names
                updateLabelWorld()
            }
            if itemRef != nil {
                // The item owns its project, even when the default project's list finishes last.
                openingCandidates = nil
                if !projectsLoaded { projectsLoaded = true }
                return
            }
            let candidates = openingCandidates ?? [project].compactMap { $0 }
            let match = candidates.lazy.compactMap { candidate in
                names.first { $0 == candidate } ?? names.first { $0.caseInsensitiveCompare(candidate) == .orderedSame }
            }.first
            openingCandidates = nil
            let next = match ?? names.first
            if project != next { project = next }
        } catch {
            guard !Task.isCancelled else { return }
            if itemRef == nil { failure = error.localizedDescription }
        }
        if !projectsLoaded { projectsLoaded = true }
    }

    // MARK: - Sessions, label looks and the web's settings

    /// The agent sessions of the open project (the `sessions` read), so a worker, an assignee or a maker reads by its
    /// session's title. They are read when a project opens, with its first list read, on Retry and when the screen
    /// shows again; a change of the store does not read them. A failed read keeps what the last read of the same
    /// project found, and a project whose first read failed has none.
    @Published public private(set) var sessions: [WorkSessionValue] = []
    /// The looks of the type, severity and project labels: the web's saved looks ("web.labels"), the label fill of its
    /// settings and the store's project names. It is built again only when one of the three changed.
    @Published public private(set) var labelWorld: WorkLabelWorld = .empty
    /// The web's saved settings ("web.settings") for the open project: the time tones, the label fill and the history
    /// time. A document nobody saved gives the web's defaults; a failed read keeps the last values.
    @Published public private(set) var webSettings: WorkWebSettings = .defaults
    /// The sessions, the label looks and the time settings as the item list's rows draw them. It is a new value only
    /// when one of them changed, so the rows compare it by identity.
    @Published public private(set) var rowLooks: WorkRowLooks = .plain
    static let webDocumentKeys = ["web.labels", "web.settings"]
    /// The read of the sessions and the web's documents beside the list read; a test awaits it.
    private(set) var looksRead: Task<Void, Never>?
    private var looksStale = true
    /// A part of the last read failed, so a Retry reads both again.
    private var looksFailed = false
    /// The project whose sessions `sessions` holds.
    private var sessionsProject: String?
    private var savedLooks = WorkLabelsDoc.empty
    private var savedSettings: Data?
    /// What `labelWorld` was built from. The project names are a set: their order does not change a colour.
    private var worldInputs = WorldInputs(doc: .empty, projects: [], fill: WorkLabelWorld.empty.fill)
    private struct WorldInputs: Equatable {
        var doc: WorkLabelsDoc
        var projects: Set<String>
        var fill: WorkLabelFill
        var severityColors: WorkSeverityColors = .shared
    }

    /// Shows only the items of one worker: a whole session id, the store's worker label ("claude-code 3f4e9da4") or a
    /// name ("Owner · web"). Nil shows every worker's items again. The find bar shows it as a facet with a clear
    /// control.
    public func showWorker(_ worker: String?) {
        let value = worker?.trimmingCharacters(in: .whitespacesAndNewlines)
        let next = value?.isEmpty == false ? value : nil
        if next != nil, pane != .items { pane = .items }
        if filter.worker != next { filter.worker = next }
    }

    /// A project opened: its own settings from the saved document at once, then a read of its sessions and the looks.
    private func openedProjectLooks() {
        // The sessions of another project name nobody here: the rows read without them until this project's read.
        if sessionsProject != project {
            sessionsProject = project
            if !sessions.isEmpty { sessions = [] }
        }
        updateWebSettings()
        readLooksSoon()
    }

    private func readLooksSoon() {
        looksStale = true
        readLooksIfNeeded()
    }

    /// Reads the sessions and the web's documents when they are due and somebody can see the screen.
    private func readLooksIfNeeded() {
        guard looksStale, active, visible, let project else { return }
        looksStale = false
        looksRead?.cancel()
        looksRead = Task { [weak self] in
            guard let self else { return }
            async let sessionsRead = self.fetchSessions(project: project)
            let documents = await self.fetchDocuments()
            let sessions = await sessionsRead
            guard !Task.isCancelled, self.project == project else { return }
            self.adoptLooks(sessions, documents, project: project)
        }
    }

    private func cancelLooksRead() {
        looksRead?.cancel()
        looksRead = nil
        looksStale = true
    }

    private func fetchSessions(project: String) async -> Result<[WorkSessionValue], Error> {
        do { return .success(try await source.sessions(project: project, query: nil)) } catch { return .failure(error) }
    }

    private func fetchDocuments() async -> Result<[String: Data], Error> {
        do { return .success(try await source.uiState(keys: Self.webDocumentKeys)) } catch { return .failure(error) }
    }

    /// Takes what the read found. A part that failed keeps its values and sets no failure: the list reads without it.
    private func adoptLooks(_ read: Result<[WorkSessionValue], Error>, _ documents: Result<[String: Data], Error>,
                            project: String) {
        var failed = false
        switch read {
        case let .success(rows):
            sessionsProject = project
            if sessions != rows { sessions = rows }
        case .failure:
            failed = true
            // The sessions of another project name nobody here.
            if sessionsProject != project {
                sessionsProject = project
                if !sessions.isEmpty { sessions = [] }
            }
        }
        if case let .success(values) = documents {
            savedLooks = WorkLabelsDoc(jsonData: values["web.labels"])
            savedSettings = values["web.settings"]
        } else {
            failed = true
        }
        looksFailed = failed
        updateWebSettings()
    }

    /// The open project's settings from the saved document, and the label world when its fill changed.
    private func updateWebSettings() {
        let next = WorkWebSettings(jsonData: savedSettings, project: project)
        if webSettings != next { webSettings = next }
        updateLabelWorld()
    }

    private func updateLabelWorld() {
        let inputs = WorldInputs(doc: savedLooks, projects: Set(projects), fill: webSettings.labelFill,
                                 severityColors: webSettings.severityColors)
        if inputs != worldInputs {
            worldInputs = inputs
            let next = WorkLabelWorld(doc: savedLooks, projects: projects, fill: webSettings.labelFill,
                                      severityColors: webSettings.severityColors)
            if labelWorld != next { labelWorld = next }
        }
        updateRowLooks()
    }

    private func updateRowLooks() {
        let next = WorkRowLooks(world: labelWorld, sessions: sessions, time: webSettings.time,
                                stateDays: webSettings.stateDays)
        if rowLooks != next { rowLooks = next }
    }

    // MARK: - Find and select

    @Published public var filter = WorkFilter.default {
        didSet {
            guard oldValue != filter else { return }
            // A selection the reader cannot see any more is not one to act on.
            if !selectedRefs.isEmpty { clearMultiSelection() }
            collapsedMatches.removeAll()
            for project in outlineFolds.keys { outlineFolds[project]?.closedWhileFinding.removeAll() }
            archiveLimit = 200
            filterNotice = nil
            updateResults()
            loadIndexIfNeeded()
            lookUpElsewhere()
        }
    }
    /// The item that a full ref in the find field names, when it is in another project: the list of this project
    /// cannot show it, so the empty list says where it is.
    @Published public private(set) var foundElsewhere: WorkItemDetail?
    private var elsewhereLookup: Task<Void, Never>?

    private func lookUpElsewhere() {
        elsewhereLookup?.cancel()
        if foundElsewhere != nil { foundElsewhere = nil }
        guard let ref = filter.fullRef else { return }
        elsewhereLookup = Task { [weak self] in
            // A ref of no item is the usual case while the reader types, so a failed read shows nothing.
            guard let detail = try? await self?.source.detail(ref: ref), !Task.isCancelled, let self,
                  self.filter.fullRef == ref, let home = detail.item.project, home != self.project else { return }
            self.foundElsewhere = detail
        }
    }
    @Published public private(set) var index: [WorkRowValue] = []
    @Published public private(set) var results: WorkItemsProjection?
    @Published public private(set) var indexLoading = false
    @Published public private(set) var indexFailure: String?
    @Published public private(set) var listFailure: String?
    /// When the rows on screen were read. It changes with every read, and only a failure shows it, so it does not
    /// publish.
    public private(set) var listReadAt: Date?
    /// A read of the list that failed while the rows of an earlier read stay on screen: the list draws one line over
    /// them that says so and from when. A first read that failed has no rows to keep, so it is nil there.
    public var staleRead: WorkStaleRead? {
        guard snapshot != nil, let reason = listFailure ?? (itemRef == nil ? failure : nil) else { return nil }
        return WorkStaleRead(reason: reason, readAt: listReadAt)
    }

    /// The Try again of that line: the list again, beside the open item when one is open.
    public func retryList() {
        if itemRef == nil { reload() } else { readListBesideDetail() }
    }
    @Published public private(set) var movedFrom: String?
    @Published public private(set) var filterNotice: String?
    public var selection: String? { itemRef }
    public var visibleRefs: [String] { results?.visibleRefs ?? [] }

    private var indexedProject: String?
    private var indexTask: Task<Void, Never>?
    private var indexDirtyDuringRead = false
    private var expanded: Set<String> = []
    private var collapsedMatches: Set<String> = []
    /// The plan tree of the project on screen.
    @Published public private(set) var outline: WorkOutlineValue?
    @Published public private(set) var outlineFailure: String?
    public let outlinePreferences: WorkOutlinePreferences
    /// The plan-tree rows the reader opened or closed, per project. The ones that differ from the open-levels setting
    /// are saved, so they outlast the app (`WorkOutlinePreferences.foldKey`).
    private var outlineFolds: [String: WorkOutlineFolds] = [:]
    /// The keys of `outlineFolds` in the order they were last opened or closed, oldest first, per project: the saved
    /// rows are the newest ones.
    private var foldOrder: [String: [String]] = [:]
    /// The undo manager of the window the screen shows in, the one Edit > Undo reaches. A move files its step there.
    public weak var undoManager: UndoManager?
    private weak var newestMoveStep: WorkMoveStep?
    /// Undo and Redo steps that wait for a write of their item to end, so they run after it instead of being refused.
    private var turnWaiters: [String: [(id: UUID, continuation: CheckedContinuation<Void, Never>)]] = [:]
    /// Where each moved item is now, for a second move before the tree is read again.
    private var acknowledgedPlaces: [String: WorkMovePlace] = [:]
    private var openDepth = WorkOutlineFolds.defaultOpenLevels
    private var preferenceWatch: AnyCancellable?
    private var archiveLimit = 200
    private var cachedDetails: [String: WorkItemDetail] = [:]
    private var recentRefs: [String] = []
    private var companionReadNeeded = false

    private func resetFind() {
        parentRef = nil
        clearMultiSelection()
        indexTask?.cancel()
        indexTask = nil
        indexDirtyDuringRead = false
        indexedProject = nil
        indexLoading = false
        indexFailure = nil
        listFailure = nil
        index = []
        expanded.removeAll()
        collapsedMatches.removeAll()
        outline = nil
        outlineFailure = nil
        filter = .default
        filterNotice = nil
        movedFrom = nil
    }

    private func updateResults() {
        results = snapshot.map { WorkItemsProjection(snapshot: $0, filter: filter, index: index,
                                                     archiveLimit: archiveLimit, expanded: expanded,
                                                     collapsed: collapsedMatches, outline: outline,
                                                     outlineFolds: outlineFolds[$0.project] ?? .init(),
                                                     openDepth: openDepth, outlineFailure: outlineFailure) }
    }

    public func toggleContainer(_ ref: String) {
        guard let container = results?.containers.first(where: { $0.value.ref == ref }) else {
            // A plan-tree row comes by its node key, which no container shares.
            if let row = results?.outline.first(where: { $0.id == ref }) { setOutline(row.id, open: !row.isExpanded) }
            return
        }
        if container.isExpanded {
            expanded.remove(ref)
            collapsedMatches.insert(ref)
        } else {
            expanded.insert(ref)
            collapsedMatches.remove(ref)
        }
        updateResults()
    }

    /// Opens or closes one plan-tree row by its node key. Without a find the choice is saved for the project; a find's
    /// own choices last until the next find and are never saved.
    public func setOutline(_ key: String, open: Bool) {
        guard let project = snapshot?.project else { return }
        var folds = outlineFolds[project] ?? .init()
        if filter.isActive {
            if open { folds.closedWhileFinding.remove(key) } else { folds.closedWhileFinding.insert(key) }
            outlineFolds[project] = folds
        } else {
            if open {
                folds.opened.insert(key)
                folds.closed.remove(key)
            } else {
                folds.closed.insert(key)
                folds.opened.remove(key)
            }
            outlineFolds[project] = folds
            var order = foldOrder[project] ?? []
            order.removeAll { $0 == key }
            order.append(key)
            foldOrder[project] = order
            saveFolds(project)
        }
        updateResults()
    }

    /// Saves the project's rows that differ from the open-levels setting, the newest `WorkSavedFolds.limit`. The tree
    /// on screen holds open items only, so a row it lacks can be a closed one that comes back: only the limit drops
    /// an old row.
    private func saveFolds(_ project: String) {
        let saved = WorkSavedFolds(outlineFolds[project] ?? .init(), order: foldOrder[project] ?? [], openDepth: openDepth)
        outlinePreferences.saveFolds(saved, project: project)
    }

    /// Right and Left on the selected plan-tree row, the way an outline takes them. Right opens a closed row and, on
    /// an open one, selects its first child. Left closes an open row and, on a closed row or a leaf, selects the row
    /// above it. False when the selection is no plan-tree row, so the key can do its other work.
    @discardableResult
    public func foldSelection(open: Bool) -> Bool {
        guard let ref = itemRef, let rows = results?.outline,
              let index = rows.firstIndex(where: { $0.ref == ref }) else { return false }
        let row = rows[index]
        if open {
            if row.isExpandable && !row.isExpanded {
                setOutline(row.id, open: true)
            } else if row.isExpanded, index + 1 < rows.count, rows[index + 1].node.depth > row.node.depth {
                select(rows[index + 1].ref)
            }
        } else if row.isExpanded {
            setOutline(row.id, open: false)
        } else if let above = row.node.above {
            select(above)
        }
        return true
    }

    /// The plan tree, read beside the list. A failure keeps the list as it was, with its epics in their own section.
    private func fetchOutline(project: String) async -> Result<WorkOutlineValue, Error> {
        do { return .success(try await source.outline(project: project, root: nil)) } catch { return .failure(error) }
    }

    /// True when the tree on screen changed.
    private func applyOutline(_ read: Result<WorkOutlineValue, Error>) -> Bool {
        switch read {
        case let .success(value):
            acknowledgedPlaces.removeAll()
            guard outline != value || outlineFailure != nil else { return false }
            outline = value
            outlineFailure = nil
        case let .failure(error):
            guard outlineFailure != error.localizedDescription else { return false }
            outlineFailure = error.localizedDescription
        }
        return true
    }

    public func showMore() {
        archiveLimit += 200
        updateResults()
    }

    public func loadIndexIfNeeded() {
        guard let project, filter.requiresIndex, indexedProject != project, indexTask == nil else { return }
        indexLoading = true
        indexFailure = nil
        indexTask = Task {
            do {
                let rows = try await source.list(project: project)
                guard !Task.isCancelled, self.project == project else { return }
                index = rows
                indexedProject = indexDirtyDuringRead ? nil : project
                updateResults()
                revealRouteIfReady()
            } catch {
                guard !Task.isCancelled, self.project == project else { return }
                indexFailure = error.localizedDescription
            }
            indexLoading = false
            indexTask = nil
            let needsFollowUp = indexDirtyDuringRead
            indexDirtyDuringRead = false
            if needsFollowUp && !stale { loadIndexIfNeeded() }
        }
    }

    private func receivedDetail(_ detail: WorkItemDetail) {
        guard let ref = itemRef else { return }
        recentRefs.removeAll { $0 == ref }
        recentRefs.append(ref)
        cachedDetails[ref] = detail
        if recentRefs.count > 20 { cachedDetails.removeValue(forKey: recentRefs.removeFirst()) }
        revealRouteIfReady()
    }

    public func readListBesideDetail() {
        companionReadNeeded = true
        reload()
    }

    private func invalidateFindReads(cancelIndex: Bool = true) {
        cachedDetails.removeAll()
        recentRefs.removeAll()
        indexedProject = nil
        if cancelIndex {
            indexTask?.cancel()
            indexTask = nil
            indexDirtyDuringRead = false
            if indexLoading { indexLoading = false }
        } else if indexTask != nil {
            indexDirtyDuringRead = true
        }
        companionReadNeeded = true
    }

    @Published public private(set) var parentRef: String?

    public func selectMember(_ ref: String) {
        let container = selection
        select(ref)
        parentRef = container
    }

    public func returnToContainer() {
        if let parentRef { select(parentRef) }
    }

    public func openMovedItem() {
        guard movedFrom != nil, let ref = itemRef, let destination = itemDetail?.item.project else { return }
        project = destination
        select(ref)
    }

    public func pairings(for ref: String) -> [WorkPairingValue] {
        guard let snapshot else { return [] }
        for container in snapshot.containers {
            if container.ref == ref { return container.pairings ?? [] }
            if let member = container.members.first(where: { $0.ref == ref }) { return member.pairings ?? [] }
        }
        return snapshot.triage.first { $0.ref == ref }?.pairings ?? []
    }

    public func title(for ref: String) -> String? {
        if let title = cachedDetails[ref]?.item.title { return title }
        if let snapshot {
            for container in snapshot.containers {
                if container.ref == ref { return container.title }
                if let row = container.members.first(where: { $0.ref == ref }) { return row.title }
            }
            if let row = snapshot.triage.first(where: { $0.ref == ref }) { return row.title }
        }
        if let node = outline?.nodes.first(where: { $0.ref == ref }) { return node.title }
        return index.first { $0.ref == ref }?.title
    }

    /// The items `ref` can move below, for the "Move to" chooser: the open items read so far, never the item itself
    /// and never an item below it.
    public func moveTargets(for ref: String) -> [WorkMoveTarget] {
        var rows: [WorkRowValue] = []
        if let snapshot {
            for container in snapshot.containers {
                rows.append(WorkRowValue(ref: container.ref, state: container.state, type: container.type,
                                         title: container.title))
                rows.append(contentsOf: container.members)
            }
            rows.append(contentsOf: snapshot.triage.map {
                WorkRowValue(ref: $0.ref, state: $0.state, type: $0.type, title: $0.title)
            })
        }
        rows.append(contentsOf: index)
        let children = itemRef == ref ? Set(itemDetail?.children.map(\.ref) ?? []) : []
        // Until it is known what sits below `ref`, a local row could be one of those items; the search still finds rows.
        if !ref.isEmpty, !knowsEverythingBelow(ref) { return [] }
        return WorkMoveTarget.candidates(for: ref, outline: outline?.nodes ?? [], rows: rows, excluding: children)
    }

    /// True when every item below `ref` is known: the plan tree was read whole, or the item's details list no child.
    private func knowsEverythingBelow(_ ref: String) -> Bool {
        if let outline, !outline.truncated, !outline.isDepthCut { return true }
        guard itemRef == ref, let detail = itemDetail, detail.item.id == ref else { return false }
        return detail.children.isEmpty
    }

    /// The most rows one "Move to" search reads.
    static let moveSearchLimit = 200

    /// "Move to" over every project: the open items whose words match `query`, never `ref` and never an item below it
    /// on any level. A failed read throws, so the chooser can say so.
    public func searchMoveTargets(for ref: String, query: String) async throws -> [WorkMoveTarget] {
        let below = Set(try await source.below(ref: ref))
        var rows = try await source.findOpen(query: query, limit: Self.moveSearchLimit)
        if below.count >= LiveWorkSource.belowLimit {
            // The list of items below is cut short and cannot be paged: each found item says what is above it.
            var checked: [WorkRowValue] = []
            for row in rows where !below.contains(row.ref) {
                try Task.checkCancellation()
                guard let detail = try? await source.detail(ref: row.ref),
                      !detail.ancestors.contains(where: { $0.ref == ref }) else { continue }
                checked.append(row)
            }
            rows = checked
        }
        return WorkMoveTarget.candidates(for: ref, outline: [], rows: rows, excluding: below)
    }

    public var isMultiSelection: Bool { selectedRefs.count > 1 }

    /// Runs a key on the selected item: opens its menu, asks the inspector for the move picker, or claims. False
    /// when there is no one item, or it does not offer the action.
    @discardableResult
    public func press(_ key: WorkItemKey) -> Bool {
        guard !isMultiSelection, let ref = itemRef else { return false }
        let item = itemDetail?.item.id == ref ? itemDetail?.item : nil
        if key == .claim || key == .move {
            guard let item, !pending.contains(ref),
                  key.isOffered(state: item.state, claimed: item.worker?.isEmpty == false || item.state == "active")
            else { return false }
        }
        switch key {
        case .claim: Task { await write(.claim(ref: ref)) }
        case .move: verbRequest = WorkVerbRequest(ref: ref)
        case .state, .assign, .due, .tags:
            // The same key on the open menu keeps it, with what is typed in it.
            if menu?.ref != ref || menu?.key != key {
                menu = WorkMenuRequest(ref: ref, key: key)
            }
        }
        return true
    }

    public func closeMenu() { menu = nil }

    /// The tag edits of each item while they are written, so a tags menu opened again before the item is read builds on
    /// the last edit.
    private var tagEdits: [String: WorkTagWrites] = [:]

    func tagWrites(for ref: String) -> WorkTagWrites {
        if let writes = tagEdits[ref] { return writes }
        if tagEdits.count >= 50 { tagEdits = tagEdits.filter { $0.value.shown != nil } }
        let writes = WorkTagWrites()
        tagEdits[ref] = writes
        return writes
    }

    /// The write of a tag edit. The controls show the edit already, so another write of the item delays it and does not
    /// refuse it. `project` is the item's, because the screen can show another item when the turn comes.
    func writeTags(ref: String, tags: [String], project: String?) async -> Bool {
        guard await awaitTurn(ref) else {
            noticeStack.push(.init(text: "The tags of \(ref) were not saved: another change of it still runs",
                                   tone: .error))
            return false
        }
        return await write(.setTags(ref: ref, tags: tags), history: nil, in: project)
    }

    /// Closes `request` only while it is still the open menu.
    public func closeMenu(_ request: WorkMenuRequest?) {
        if let request, menu == request {
            menu = nil
        }
    }

    /// A key press on the selected item. With the web's `assignKey` "claim", A claims at once.
    @discardableResult
    public func pressKey(_ key: WorkItemKey) -> Bool {
        press(key == .assign && webSettings.claimsAtOnce ? .claim : key)
    }

    /// What a state verb would do, in the item's own project.
    public func dryRun(_ action: WorkScreenAction) async -> WorkDryAnswer {
        let project = itemDetail?.item.id == action.ref ? itemDetail?.item.project ?? self.project : self.project
        guard let project else { return WorkDryAnswer(refusal: "No project is open.") }
        do { return try await source.dryRun(action, project: project) }
        catch { return WorkDryAnswer(refusal: error.localizedDescription) }
    }


    /// The selected rows as the list read them (title, type, state); a row it cannot find is left out.
    public var selectedItems: [WorkItemDetail.Item] { selectedRefs.compactMap(previewItem(for:)) }

    /// A click on a row: ⌘ adds or removes it, ⇧ selects the rows from the anchor to it, a plain click selects it alone.
    public func click(_ ref: String, command: Bool = false, shift: Bool = false) {
        if command { toggleSelection(ref) } else if shift { extendSelection(to: ref) } else { select(ref, origin: .click) }
    }

    /// ⌘-click: the row joins the selection, or leaves it. The open row is the first member.
    public func toggleSelection(_ ref: String) {
        var refs = selectedRefs.isEmpty ? (itemRef.map { [$0] } ?? []) : selectedRefs
        if let index = refs.firstIndex(of: ref) { refs.remove(at: index) } else { refs.append(ref) }
        applySelection(refs, anchor: ref)
    }

    /// ⇧-click: every shown row from the anchor (the newest clicked row, else the open one) to `ref`.
    public func extendSelection(to ref: String) {
        let shown = visibleRefs
        guard let anchor = selectionAnchor ?? itemRef, let from = shown.firstIndex(of: anchor),
              let to = shown.firstIndex(of: ref) else {
            if holdsOneRow { applySelection([ref], anchor: ref) } else { select(ref, origin: .click) }
            return
        }
        applySelection(Array(shown[min(from, to)...max(from, to)]), anchor: anchor)
    }

    /// ⌘A: every row the list shows.
    public func selectAllShown() {
        guard !visibleRefs.isEmpty else { return }
        applySelection(visibleRefs, anchor: itemRef ?? visibleRefs.first)
    }

    /// True while opening an item would take the list's place (the narrow placement): a first ⌘- or ⇧-click then
    /// marks the row and keeps the list, so a second one can add to it.
    public var listIsReplacedByDetail = false
    private var holdsOneRow: Bool { listIsReplacedByDetail && itemRef == nil }

    /// Back to the one open row (Esc), or none.
    public func clearMultiSelection() {
        selectedRefs = []
        selectionAnchor = nil
    }

    private func applySelection(_ refs: [String], anchor: String?) {
        let chosen = Set(refs)
        let shown = visibleRefs
        let ordered = shown.filter(chosen.contains) + refs.filter { !shown.contains($0) }
        guard ordered.count > 1 || (ordered.count == 1 && holdsOneRow) else {
            clearMultiSelection()
            if let one = ordered.first { select(one, origin: .click) } else { closeItem() }
            selectionAnchor = ordered.first
            return
        }
        selectedRefs = ordered
        selectionAnchor = anchor
    }

    public func select(_ ref: String?, origin: WorkSelectionOrigin = .route) {
        if !selectedRefs.isEmpty { clearMultiSelection() }
        guard let ref else { closeItem(); return }
        selectionAnchor = ref
        guard ref != itemRef else { return }
        selectionOrigin = origin
        routeToReveal = nil
        movedFrom = nil
        parentRef = nil
        itemRef = ref
        let cached = cachedDetails[ref]
        // An uncached item shows its row's fields at once; the read fills in the rest.
        itemPreview = cached == nil ? previewItem(for: ref) : nil
        itemDetail = cached
        failure = nil
        if pane != .items { pane = .items }
        else if cached == nil || isLoading || cached?.item.project != project { reload() }
    }

    public func moveSelection(_ step: Int) {
        guard step != 0, !visibleRefs.isEmpty else { return }
        let refs = visibleRefs
        let current = itemRef.flatMap { refs.firstIndex(of: $0) }
        let next = current.map { min(max(0, $0 + (step > 0 ? 1 : -1)), refs.count - 1) }
            ?? (step > 0 ? 0 : refs.count - 1)
        select(refs[next], origin: .keyboard)
    }

    /// What the rows on screen already know of `ref`: the inspector's first frame, before `work.show` answers.
    func previewItem(for ref: String) -> WorkItemDetail.Item? {
        func item(_ row: WorkRowValue) -> WorkItemDetail.Item {
            WorkItemDetail.Item(id: row.ref, title: row.title, type: row.type, state: row.state,
                                project: row.project ?? snapshot?.project ?? project, severity: row.severity, worker: row.worker)
        }
        if let snapshot {
            if let row = snapshot.triage.first(where: { $0.ref == ref }) {
                var fields: [String: String] = [:]
                if let value = row.where { fields["where"] = value }
                if let value = row.why { fields["why"] = value }
                if let value = row.userSees { fields["userSees"] = value }
                return WorkItemDetail.Item(id: ref, title: row.title, type: row.type, state: row.state, project: snapshot.project,
                                           severity: row.severity, worker: row.worker, fields: fields.isEmpty ? nil : fields)
            }
            for container in snapshot.containers {
                if container.ref == ref {
                    return WorkItemDetail.Item(id: ref, title: container.title, type: container.type, state: container.state,
                                               project: snapshot.project)
                }
                if let row = container.members.first(where: { $0.ref == ref }) { return item(row) }
            }
        }
        if let node = outline?.nodes.first(where: { $0.ref == ref }) {
            return WorkItemDetail.Item(id: ref, title: node.title, type: node.type, state: node.state, project: node.project,
                                       severity: node.severity, worker: node.worker, tags: node.tags.isEmpty ? nil : node.tags)
        }
        return index.first { $0.ref == ref }.map(item)
    }

    private var routeToReveal: String?
    private var routeHadFilter = false

    public func openItem(_ ref: String) {
        let hadFilter = filter.isActive
        select(ref)
        routeToReveal = ref
        routeHadFilter = hadFilter
        revealRouteIfReady()
    }

    private func revealRouteIfReady() {
        guard let ref = routeToReveal, ref == itemRef, let detail = itemDetail,
              let snapshot, snapshot.project == detail.item.project else { return }
        guard var results else { return }
        if results.visibleRefs.contains(ref) { routeToReveal = nil; return }
        // A snoozed item is out of the list until its day: opening it shows the snoozed items and keeps the filter.
        if snapshot.snoozed[ref] != nil, !filter.showsSnoozed {
            filter.showsSnoozed = true
            guard let shown = self.results else { return }
            results = shown
            if results.visibleRefs.contains(ref) { routeToReveal = nil; return }
        }
        if let parent = results.containers.first(where: { !$0.isExpanded && $0.members.contains(where: { $0.ref == ref }) }) {
            routeToReveal = nil
            toggleContainer(parent.ref)
            return
        }
        let indexed = indexedProject == project
        if filter.requiresIndex && !indexed { return }
        routeToReveal = nil
        let wasFiltered = routeHadFilter
        let onTree = snapshot.containers.contains { $0.ref == ref || $0.members.contains { $0.ref == ref } }
            || snapshot.spotted.contains { $0.ref == ref } || snapshot.reopened.contains { $0.ref == ref }
        var next: WorkFilter
        if onTree {
            next = .default
        } else if detail.item.state == "done" {
            next = WorkFilter(states: [.done])
        } else if detail.item.state == "dropped" {
            next = WorkFilter(states: [.dropped])
        } else {
            next = WorkFilter(states: [])
        }
        next.showsSnoozed = filter.showsSnoozed
        if let container = snapshot.containers.first(where: { $0.members.contains { $0.ref == ref } }) {
            expanded.insert(container.ref)
            collapsedMatches.remove(container.ref)
        }
        // A closed item's archive page is part of its route. Reveal it even beyond the first 200.
        if let position = index.firstIndex(where: { $0.ref == ref }), ["done", "dropped"].contains(detail.item.state) {
            if !results.archive.contains(where: { $0.ref == ref }) && filter != next {
                filter = next
            }
            archiveLimit = max(archiveLimit, ((position / 200) + 1) * 200)
        } else {
            filter = next
        }
        updateResults()
        if wasFiltered { filterNotice = "Filter cleared to show \(ref)" }
        if !indexed, filter.requiresIndex {
            routeToReveal = ref
            routeHadFilter = false
            loadIndexIfNeeded()
        }
    }

    public func closeItem() {
        if !selectedRefs.isEmpty { clearMultiSelection() }
        guard itemRef != nil else { return }
        routeToReveal = nil
        parentRef = nil
        itemRef = nil
        itemDetail = nil
        itemPreview = nil
        failure = nil
        if project == nil, let first = projects.first { project = first }
        else { reload() }
    }

    // MARK: - Reload

    public func reload() {
        // A Retry (something on screen failed, or the last read of the sessions or the looks did) reads those again.
        if failure != nil || listFailure != nil || looksFailed { looksStale = true }
        readLooksIfNeeded()
        read(explicit: true)
    }

    private func read(explicit: Bool = false, change: Bool = false, retryOnFailure: Bool = true) {
        guard active, visible else {
            stale = true
            return
        }
        loading?.cancel()
        if live == .catchingUp { live = .live }
        let project = project
        let ref = itemRef
        guard project != nil || ref != nil else {
            loading = nil
            if isLoading { isLoading = false }
            return
        }
        stale = false
        lastReload = Date()
        let showLoading = explicit || isFirstLoad
        if isLoading != showLoading { isLoading = showLoading }
        let token = UUID()
        loadToken = token
        let pane = pane
        loading = Task { [weak self] in
            guard let self else { return }
            let span = PerfSpans.begin("work.live.reload", awaits: true)
            var failed = false
            let slow = change ? Task { [weak self, catchUpDelay] in
                try? await Task.sleep(for: .seconds(catchUpDelay))
                guard !Task.isCancelled, let self, self.loadToken == token, self.live == .live else { return }
                self.live = .catchingUp
            } : nil
            defer {
                slow?.cancel()
                span.end()
                if self.loadToken == token {
                    if self.isLoading { self.isLoading = false }
                    if self.live == .catchingUp { self.live = .live }
                    self.loading = nil
                    // Changes that came during this reload get one more, by the same rules.
                    if self.stale || self.projectsStale {
                        self.schedule()
                    } else if failed, change, retryOnFailure, self.active {
                        // A failed read after a store change retries once by itself; a second failure waits for the
                        // next change.
                        self.stale = true
                        self.schedule(retryOnFailure: false)
                    }
                }
            }
            do {
                if let ref {
                    let detail = try await self.source.detail(ref: ref)
                    guard !Task.isCancelled, self.itemRef == ref else { return }
                    self.adoptingItemProject = true
                    if self.project != detail.item.project {
                        self.project = detail.item.project
                        if self.snapshot?.project != self.project {
                            self.snapshot = nil
                            self.notifyRows = []
                        }
                    }
                    self.adoptingItemProject = false
                    if self.itemDetail != detail { self.itemDetail = detail }
                } else if let project, pane == .items {
                    async let plan = self.fetchOutline(project: project)
                    let confirmed = try await self.source.snapshot(project: project)
                    let tree = await plan
                    guard !Task.isCancelled, self.project == project else { return }
                    let treeChanged = self.applyOutline(tree)
                    self.adopt(confirmed)
                    if treeChanged { self.updateResults() }
                } else if let project {
                    async let machineRead = self.fetchMachine()
                    let rows = try await self.source.notify(project: project)
                    let machine = await machineRead
                    guard !Task.isCancelled, self.project == project else { return }
                    if self.notifyRows != rows { self.notifyRows = rows }
                    // A write on its way keeps the value it shows until its own read.
                    if let machine, self.machinePending.isEmpty, self.machine != machine { self.machine = machine }
                    if !self.notifyLoaded { self.notifyLoaded = true }
                }
                if self.isFirstLoad { self.isFirstLoad = false }
                if self.failure != nil { self.failure = nil }
            } catch {
                guard !Task.isCancelled else { return }
                failed = true
                if self.failure != error.localizedDescription { self.failure = error.localizedDescription }
            }
            if !Task.isCancelled, ref != nil, let project = self.project,
               self.snapshot == nil || self.companionReadNeeded {
                self.companionReadNeeded = false
                if self.listFailure != nil { self.listFailure = nil }
                do {
                    async let plan = self.fetchOutline(project: project)
                    let confirmed = try await self.source.snapshot(project: project)
                    let tree = await plan
                    guard !Task.isCancelled, self.project == project else { return }
                    let treeChanged = self.applyOutline(tree)
                    self.adopt(confirmed)
                    if treeChanged { self.updateResults() }
                } catch {
                    guard !Task.isCancelled, self.project == project else { return }
                    self.listFailure = error.localizedDescription
                }
            }
        }
    }

    /// The one way a read list reaches the screen: beside an open item too, so a pending state change previews over
    /// the newest confirmed list and a small change animates its rows.
    private func adopt(_ confirmed: WorkSnapshotValue) {
        PerfSpans.measure("work.reload") {
            confirmedSnapshot = confirmed
            listReadAt = Date()
            // A read that came back clears the line of an earlier failed one, whichever path read it.
            if listFailure != nil { listFailure = nil }
            let next = confirmed.previewing(pendingItemStates)
            if snapshot != next {
                PerfMainBusy.measure("work.reload")
                rowAnimation = snapshot.flatMap { previous in
                    let old = previous.rowRefs, new = next.rowRefs
                    let count = old.symmetricDifference(new).count
                    return (1...GenMotion.maxAnimatedRows).contains(count) ? new.count >= old.count : nil
                }
                snapshot = next
            }
        }
        // An unchanged list sets no snapshot, so a store change that dropped the index reads it here.
        loadIndexIfNeeded()
    }

    /// A change of the store: the screen is stale, and one reload follows by the rules above.
    func changed() {
        PerfSpans.measure("work.live.tick") {
            invalidateFindReads(cancelIndex: false)
            stale = true
            projectsStale = true
            schedule()
        }
    }

    /// One reload after the burst settles, no sooner than `reloadInterval` after the last one, never beside a running
    /// one, never while hidden. A burst that keeps going still reloads once per interval.
    private func schedule(retryOnFailure: Bool = true) {
        guard active, visible, trailing == nil, loading == nil else { return }
        let wait = max(settle, reloadInterval - Date().timeIntervalSince(lastReload))
        trailing = Task { [weak self] in
            try? await Task.sleep(for: .seconds(wait))
            guard let self, !Task.isCancelled else { return }
            guard self.active, self.visible, self.stale || self.projectsStale, self.loading == nil else {
                self.trailing = nil
                return
            }
            self.changeReloads += 1
            let previousLoad = self.loadToken
            if self.projectsStale {
                self.projectsStale = false
                await self.loadProjects()
            }
            guard !Task.isCancelled else { return }
            self.trailing = nil
            guard self.active, self.visible, self.loadToken == previousLoad else { return }
            self.read(change: true, retryOnFailure: retryOnFailure)
        }
    }

    public func perform(_ action: WorkScreenAction) async { _ = await write(action) }

    /// The one write of the screen. It acts on the item's own project and previews the new state at once. It answers
    /// true only when the service acknowledged this specific write, so a reason editor keeps its draft until then.
    @discardableResult
    public func write(_ action: WorkScreenAction) async -> Bool {
        await write(action, history: nil, inverse: snoozeInverse(action))
    }

    /// A snooze from a row's menu is taken back like one from the inspector: to the day it had before, or to no snooze.
    private func snoozeInverse(_ action: WorkScreenAction) -> WorkScreenAction? {
        let before = snapshot?.snoozed[action.ref]
        switch action {
        case let .snooze(ref, _): return before.map { .snooze(ref: ref, until: $0) } ?? .unsnooze(ref: ref)
        case let .unsnooze(ref): return before.map { .snooze(ref: ref, until: $0) }
        default: return nil
        }
    }

    /// A write whose notice offers Undo, which runs `inverse` as a write of its own.
    @discardableResult
    public func write(_ action: WorkScreenAction, undo inverse: WorkScreenAction?) async -> Bool {
        await write(action, history: nil, inverse: inverse)
    }

    /// A move that Undo takes back or Redo does again; neither is a new step on the undo list.
    private enum MoveHistory { case undo, redo }

    private func write(_ action: WorkScreenAction, history: MoveHistory?, inverse: WorkScreenAction? = nil,
                       retry: WorkMoveStep? = nil, in owner: String? = nil) async -> Bool {
        let project: String?
        if let owner { project = owner }
        else if case let .create(newItem) = action { project = newItem.project }
        else { project = itemRef == action.ref ? (itemDetail?.item.project ?? self.project) : self.project }
        guard let project, !action.refs.contains(where: pending.contains) else { return false }
        let item = rowInfo(for: action.ref)
        var itemTitle = action.refs.count > 1 ? Plural.count(action.refs.count, "item")
            : item?.title ?? (itemDetail?.item.id == action.ref ? itemDetail?.item.title : nil) ?? "Work item"
        if case let .create(newItem) = action { itemTitle = newItem.title }
        let target: String
        if case let .addMember(_, handoff) = action { target = rowInfo(for: handoff)?.title ?? "handoff" }
        else { target = "" }
        let accepting = snapshot?.spotted.contains(where: { $0.ref == action.ref }) == true
        // Where a move takes the item from, read before the service changes it: its Undo puts it back there.
        var origin: WorkMovePlace?
        if history == nil, case .move = action { origin = movePlace(of: action.ref) }
        let chosenBefore = selectedRefs
        pending.formUnion(action.refs)
        defer { for ref in action.refs { endTurn(ref) } }
        switch action {
        case .finish: pendingItemStates[action.ref] = "done"
        case .drop: pendingItemStates[action.ref] = "dropped"
        case .accept: pendingItemStates[action.ref] = "open"
        case let .acceptMany(refs): for ref in refs { pendingItemStates[ref] = "open" }
        case let .dropMany(refs, _): for ref in refs { pendingItemStates[ref] = "dropped" }
        case .reopen: pendingItemStates[action.ref] = "reopened"
        case let .confirm(refs): for ref in refs { pendingItemStates[ref] = "done" }
        case .unaccept: pendingItemStates[action.ref] = "spotted"
        default: break
        }
        showPendingItemStates()
        let result: WorkActionOutcome
        do {
            result = try await source.perform(action, project: project)
        } catch {
            result = WorkActionOutcome(ok: false, message: error.localizedDescription)
        }
        lastOutcome = result
        var shown = result
        if result.ok {
            switch action {
            case .addMember:
                shown.message = "\(accepting ? "Accepted and added" : "Added") “\(itemTitle)” to “\(target)”"
            case let .unpair(_, connector, _):
                let name = item?.pairings?.first(where: { $0.connector == connector })?.displayName ?? connector
                shown.message = "\(result.message) “\(itemTitle)” from \(name)"
            case .sync, .reopen:
                shown.message = "“\(itemTitle)” · \(result.message)"
            case .accept, .drop, .finish, .claim, .release, .comment:
                shown.message = "\(action.done): \(itemTitle)"
            case let .move(_, parent, _, _):
                let back = history == .undo
                if case let .under(target) = parent {
                    shown.message = "Moved “\(itemTitle)”\(back ? " back" : "") below “\(title(for: target) ?? target)”"
                } else {
                    shown.message = "“\(itemTitle)” has no parent \(back ? "again" : "now")"
                }
            case .confirm:
                shown.message = action.refs.count > 1 ? "Confirmed \(itemTitle)" : "Confirmed: \(itemTitle)"
            case let .addChild(_, childTitle, _):
                shown.message = "Added “\(childTitle)” below “\(itemTitle)”"
            case .setTags, .edit, .trigger, .untrigger, .snooze, .unsnooze, .block, .unblock, .unaccept, .setDue:
                shown.message = "\(action.done): \(itemTitle)"
            case .acceptMany, .dropMany:
                shown.message = action.refs.count > 1 ? "\(action.done) \(itemTitle)" : "\(action.done): \(itemTitle)"
            case let .create(newItem):
                let below = newItem.parent.map { " below “\(title(for: $0) ?? $0)”" } ?? ""
                shown.message = "Added “\(itemTitle)”\(below)"
            }
            if !result.skipped.isEmpty {
                shown.message = "\(action.done) \(action.refs.count - result.skipped.count) of \(action.refs.count): "
                    + "\(Plural.count(result.skipped.count, "item")) had changed already"
            }
        } else if result.partial {
            shown.message = "“\(itemTitle)” · \(result.message)"
        } else {
            shown.message = action.refs.count > 1 ? "Could not \(action.verb) \(itemTitle)"
                : "Could not \(action.verb) “\(itemTitle)”"
        }
        let failure = result.ok ? nil : FailureReport.unexpected(result.message, outcome: shown.message,
                                                                action: action.verb.capitalized, area: "work", app: .launch)
        // One notice per item: a newer outcome for the same item takes the older one's place in the stack.
        let previous = notices.filter { $0.ref == action.ref && $0.project == project }
        let replacing = previous.compactMap { stackedNotices[$0.id] }.last
        for old in previous {
            if let id = stackedNotices.removeValue(forKey: old.id), id != replacing { noticeStack.dismiss(id) }
        }
        notices.removeAll { $0.ref == action.ref && $0.project == project }
        let notice = WorkActionNotice(project: project, ref: action.ref, outcome: shown, failure: failure)
        notices.append(notice)
        var undo: [StackedNotice.Action] = []
        if result.ok, case let .move(ref, parent, before, after) = action {
            // Where the store has the item now, until a newer tree says so: a second move undoes to this place.
            acknowledgedPlaces[ref] = WorkMovePlace(parent: parent, before: before, after: after)
        }
        if result.ok, let origin, case let .move(ref, parent, before, after) = action,
           let step = recordMove(ref: ref, title: itemTitle, from: origin,
                                 to: WorkMovePlace(parent: parent, before: before, after: after)) {
            undo = [.undo { [weak self] _ in self?.undoFromNotice(step) }]
        } else if result.ok, let inverse {
            undo = [.undo { [weak self] _ in Task { @MainActor in await self?.write(inverse) } }]
        }
        stackedNotices[notice.id] = result.ok
            ? noticeStack.push(.init(text: shown.message, actions: undo), replacing: replacing)
            : noticeStack.push(.init(text: shown.message, tone: .error,
                                     actions: (failure.map { [.details($0)] } ?? []) + retryActions(retry)),
                               replacing: replacing)
        if notices.count > Self.retainedItemNoticeLimit, let oldest = notices.first {
            clearNotice(oldest.id)
        }
        var acknowledged: [String: String] = [:]
        for ref in action.refs {
            if let state = pendingItemStates.removeValue(forKey: ref), !result.skipped.contains(ref) {
                acknowledged[ref] = state
            }
        }
        if !acknowledged.isEmpty, result.ok, let confirmedSnapshot, confirmedSnapshot.project == project {
            // Another write can preview its state before this read completes. Keep the acknowledged state in that
            // preview until a newer service snapshot arrives.
            self.confirmedSnapshot = confirmedSnapshot.previewing(acknowledged)
        }
        if !result.ok || !result.skipped.isEmpty { showPendingItemStates() }
        // A verb on the whole selection ends it: the notice says what happened to the rows. A selection made while
        // the write ran stays.
        if result.ok, !selectedRefs.isEmpty, selectedRefs == chosenBefore {
            switch action {
            case .confirm, .acceptMany, .dropMany: clearMultiSelection()
            default: break
            }
        }
        invalidateFindReads()
        // A new item opens: the select reads it and the project with it.
        if result.ok, case let .create(newItem) = action, let created = result.created {
            if self.project != newItem.project { self.project = newItem.project }
            openItem(created)
            return true
        }
        // The live source bounds each RPC and CLI read. Navigation may replace this read without delaying the editor.
        // The same read refreshes the list beside an open item, so no separate list read is left to cancel.
        read()
        return result.ok
    }

    /// The new item of the open create sheet; nil while no sheet is open.
    @Published public var newItem: WorkNewItem?

    /// Opens the create sheet (⌘N): a task of the project on screen, or of the open item's project.
    public func beginNewItem() {
        guard newItem == nil, let project = itemDetail?.item.project ?? project ?? projects.first else { return }
        newItem = WorkNewItem(project: project)
    }

    /// The newest write's outcome as the source gave it, so a sheet can say why the store refused it.
    public private(set) var lastOutcome: WorkActionOutcome?

    /// Adds a new item and opens it. Nil when the store took it, else the reason it gave.
    public func create(_ item: WorkNewItem) async -> String? {
        await write(.create(item)) ? nil : (lastOutcome?.message ?? "The work service could not add it")
    }

    /// The tag registry for a tag picker: `project`'s tags and counts, or the screen's project's.
    public func tagOptions(_ query: String, project: String? = nil) async throws -> [WorkTagValue] {
        try await source.tags(project: project ?? self.project, query: query)
    }

    /// The triggers read of one item: each trigger's words and last check, and the kinds a new trigger may have.
    public func triggers(for ref: String) async throws -> WorkTriggers {
        let project = itemDetail?.item.id == ref ? itemDetail?.item.project : nil
        return try await source.triggers(item: ref, project: project ?? self.project)
    }

    /// The parents a new item can take: the open items read on screen.
    public func parentTargets() -> [WorkMoveTarget] { moveTargets(for: "") }

    /// The open items of every project whose words match `query`, as parents of a new item.
    public func searchParents(_ query: String) async throws -> [WorkMoveTarget] {
        let rows = try await source.findOpen(query: query, limit: Self.moveSearchLimit)
        return WorkMoveTarget.candidates(for: "", outline: [], rows: rows)
    }

    // MARK: - Undo of a move

    /// Where the item sits now: its parent and its neighbour among the siblings in the plan tree, or the parent its
    /// details name when the tree does not hold it. Nil when neither is read; the move gets no Undo then.
    private func movePlace(of ref: String) -> WorkMovePlace? {
        if let place = acknowledgedPlaces[ref] { return place }
        if let place = WorkMovePlace.current(of: ref, in: outline?.nodes ?? []) { return place }
        let detail = cachedDetails[ref] ?? (itemDetail?.item.id == ref ? itemDetail : nil)
        return detail.map { found in
            WorkMovePlace(parent: found.planParent.map { WorkParentChoice.under($0) } ?? .noParent)
        }
    }

    /// Files a done move on the window's undo list as "Move “title”". A move that changed nothing gets no step.
    private func recordMove(ref: String, title: String, from: WorkMovePlace, to: WorkMovePlace) -> WorkMoveStep? {
        guard from.parent != to.parent || to.before != nil || to.after != nil else { return nil }
        let step = WorkMoveStep(ref: ref, name: "Move “\(title)”", from: from, to: to)
        newestMoveStep = step
        if let undoManager {
            undoManager.beginUndoGrouping()
            register(step, back: true, on: undoManager)
            undoManager.endUndoGrouping()
        }
        return step
    }

    /// Files `step` on `manager` as the move that takes it back (`back`) or does it again. Inside an Undo the manager
    /// files it as the Redo, inside a Redo as the Undo.
    private func register(_ step: WorkMoveStep, back: Bool, on manager: UndoManager) {
        // The manager holds its target unowned: this closure keeps the step alive while the step is on a list.
        manager.registerUndo(withTarget: step) { [weak self, weak manager] _ in
            MainActor.assumeIsolated {
                guard let self, let manager else { return }
                self.run(step, back: back, on: manager)
            }
        }
        manager.setActionName(step.name)
    }

    /// One Undo or Redo of a move. Its counterpart goes on the other list at once, before the service answers, so an
    /// edit made meanwhile lands above it (swift gotchas: an asynchronous Undo owns its step).
    private func run(_ step: WorkMoveStep, back: Bool, on manager: UndoManager) {
        register(step, back: !back, on: manager)
        Task { [weak self] in
            guard let self else { return }
            guard await self.awaitTurn(step.ref) else {
                self.reportUnrun(step, retry: nil)
                self.restore(step, back: back, on: manager)
                return
            }
            let place = back ? step.from : step.to
            guard !(await self.write(place.action(step.ref), history: back ? .undo : .redo)) else { return }
            self.restore(step, back: back, on: manager)
        }
    }

    /// After a refused Undo or Redo, whose notice shows the store's words: its counterpart leaves the other list. A
    /// refused Undo goes back on the Undo list when its counterpart was the only Redo, so it lands where it was.
    /// NSUndoManager files nothing on the Redo list outside an Undo, so a refused Redo is gone.
    private func restore(_ step: WorkMoveStep, back: Bool, on manager: UndoManager) {
        let alone = back && manager.canRedo && manager.redoActionName == step.name
        manager.removeAllActions(withTarget: step)
        guard alone, !manager.canRedo else { return }
        manager.beginUndoGrouping()
        register(step, back: true, on: manager)
        manager.endUndoGrouping()
    }

    /// The Undo of a move's notice: Edit > Undo when the move is the newest step there, else the move back by itself,
    /// and the step leaves the list.
    private func undoFromNotice(_ step: WorkMoveStep) {
        if let undoManager, newestMoveStep === step, undoManager.canUndo, undoManager.undoActionName == step.name {
            undoManager.undo()
            return
        }
        Task { [weak self] in
            guard let self else { return }
            guard await self.awaitTurn(step.ref) else {
                self.reportUnrun(step, retry: step)
                return
            }
            // The step leaves the undo list once the store took the move back; a refusal keeps it, with a retry.
            guard await self.write(step.from.action(step.ref), history: .undo, retry: step) else { return }
            self.undoManager?.removeAllActions(withTarget: step)
        }
    }

    private func retryActions(_ step: WorkMoveStep?) -> [StackedNotice.Action] {
        guard let step else { return [] }
        return [.retry { [weak self] in self?.undoFromNotice(step) }]
    }

    /// An Undo that gave up waiting for an earlier write of its item.
    private func reportUnrun(_ step: WorkMoveStep, retry: WorkMoveStep?) {
        _ = noticeStack.push(.init(text: "Could not run \(step.name): an earlier change of the item has not finished",
                                   tone: .error, actions: retryActions(retry)))
    }

    /// The longest an Undo or Redo waits for the write ahead of it.
    var turnDeadline: Duration = .seconds(30)

    /// Waits while a write of `ref` runs; Undo pressed during a move then runs after it. False when the wait ran past
    /// `turnDeadline` or its task was cancelled.
    private func awaitTurn(_ ref: String) async -> Bool {
        let deadline = ContinuousClock.now + turnDeadline
        while pending.contains(ref) {
            if Task.isCancelled || ContinuousClock.now >= deadline { return false }
            let id = UUID()
            let expiry = Task { [weak self] in
                try? await Task.sleep(until: deadline, clock: .continuous)
                if !Task.isCancelled { self?.resumeWaiter(ref, id: id) }
            }
            await withTaskCancellationHandler {
                await withCheckedContinuation { turnWaiters[ref, default: []].append((id, $0)) }
            } onCancel: {
                Task { @MainActor [weak self] in self?.resumeWaiter(ref, id: id) }
            }
            expiry.cancel()
        }
        return true
    }

    private func resumeWaiter(_ ref: String, id: UUID) {
        guard let index = turnWaiters[ref]?.firstIndex(where: { $0.id == id }) else { return }
        turnWaiters[ref]?.remove(at: index).continuation.resume()
    }

    private func endTurn(_ ref: String) {
        pending.remove(ref)
        for waiter in turnWaiters.removeValue(forKey: ref) ?? [] { waiter.continuation.resume() }
    }

    private func rowInfo(for ref: String) -> (title: String, pairings: [WorkPairingValue]?)? {
        if let row = snapshot?.triage.first(where: { $0.ref == ref }) { return (row.title, row.pairings) }
        for container in snapshot?.containers ?? [] {
            if container.ref == ref { return (container.title, container.pairings) }
            if let row = container.members.first(where: { $0.ref == ref }) { return (row.title, row.pairings) }
        }
        // A done or dropped row of the find results is only in the index.
        if let row = index.first(where: { $0.ref == ref }) { return (row.title, row.pairings) }
        if let node = outline?.nodes.first(where: { $0.ref == ref }) { return (node.title, nil) }
        return nil
    }

    public func clearNotice(_ id: UUID) {
        if let stacked = stackedNotices.removeValue(forKey: id) { noticeStack.dismiss(stacked) }
        notices.removeAll { $0.id == id }
    }
    public func clearNotice() { if let last = notices.last { clearNotice(last.id) } }

    private func showPendingItemStates() {
        guard let confirmedSnapshot, confirmedSnapshot.project == project, snapshot != nil else { return }
        let next = confirmedSnapshot.previewing(pendingItemStates)
        if snapshot != next {
            rowAnimation = nil
            snapshot = next
        }
    }

    /// A notification edit shows its command for the rules it read back, so it waits for that read.
    private func readAfterWrite() async {
        read()
        // An explicit read or a navigation may supersede our read while it is in flight.
        while let current = loading { await current.value }
    }

    func finishCurrentRead() async {
        await loading?.value
    }

    // MARK: - Notify

    private func clearProjectEdits() {
        notifyGeneration = UUID()
        if notifyLoaded { notifyLoaded = false }
        if !notifyPending.isEmpty { notifyPending = [:] }
        if notifyCommand != nil { notifyCommand = nil }
        let remaining = pending.filter { !$0.hasPrefix("notify:") }
        if remaining != pending { pending = remaining }
    }

    public func setNotify(scope: WorkNotifyScope, type: String, action: String, level: String?) async {
        guard let project, pane == .notify else { return }
        if case .stopped = live { return }
        let layer = scope.layer
        let rank = WorkNotifyScope.layerOrder.firstIndex(of: layer) ?? 0
        var previews: [String: String] = [:]
        var exposesRepository = Set<String>()
        for row in notifyRows where type == "*" || type == row.type {
            for cell in row.cells where cell.writable(at: scope) && (action == "*" || action == cell.action) {
                let key = "notify:\(row.type):\(cell.action)"
                // A stronger layer stays visible when a weaker one is edited (a project override over the global
                // default, a hub override over the project rule).
                if (WorkNotifyScope.layerOrder.firstIndex(of: cell.from) ?? 0) > rank {
                    previews[key] = cell.level
                } else if let level {
                    previews[key] = level
                } else {
                    let inherited = cell.inheriting(scope)
                    previews[key] = inherited.level
                    if inherited.layer == "config.repo" { exposesRepository.insert(key) }
                }
            }
        }
        let keys = Set(previews.keys).union(["notify:\(type):\(action)"])
        guard !previews.isEmpty, pending.isDisjoint(with: keys) else { return }
        pending.formUnion(keys)
        notifyPending.merge(previews) { _, new in new }
        let generation = notifyGeneration
        defer {
            if notifyGeneration == generation {
                pending.subtract(keys)
                notifyPending = notifyPending.filter { !keys.contains($0.key) }
            }
        }
        do {
            let result = try await source.setNotify(project: project, scope: scope, type: type, action: action, level: level)
            guard result.ok else { throw WorkSourceError(result.message) }
            var message = result.message
            if notifyGeneration == generation {
                await readAfterWrite()
                if notifyGeneration == generation, pane == .notify, failure == nil {
                    if let change = result.changes.last {
                        notifyCommand = command(for: change, scope: scope, project: project)
                    }
                    let conflicts = result.changes.contains { change in
                        guard let row = notifyRows.first(where: { $0.type == change.type }),
                              let cell = row.cells.first(where: { $0.action == change.action }) else { return true }
                        let stored = cell.layers.first { $0.layer == layer && !$0.wildcard }?.rule ?? .inherit
                        return stored != change.to
                    }
                    if conflicts { message = "Changed by another writer" }
                    else if !result.changes.isEmpty {
                        let name = type == "*" ? WorkNotifyWords.action(action) : WorkNotifyWords.type(type)
                        let affected = Plural.count(result.changes.count, type == "*" ? "type" : "rule")
                        let effect = level == "off" ? "nobody hears about it" : level.map(WorkNotifyWords.level)?.lowercased() ?? "inherited level"
                        message = "\(name): \(effect) for \(affected)"
                    }
                } else if pane == .notify && failure != nil {
                    message = "Rules saved. The updated rules could not be read."
                }
            }
            let canRestore = !result.changes.isEmpty && !result.changes.contains {
                exposesRepository.contains("notify:\($0.type):\($0.action)")
            }
            let fixes: [StackedNotice.Action] = !canRestore ? [] : [
                .undo { [weak self] id in Task {
                    await self?.undoNotify(project: project, scope: scope, changes: result.changes, noticeID: id)
                } }
            ]
            noticeStack.push(.init(text: message, actions: fixes))
        } catch {
            showNotifyFailure(error, outcome: "The notification rules could not be saved")
        }
    }

    private func fetchMachine() async -> WorkMachineSettings? {
        try? await source.machine()
    }

    /// Writes one setting of this Mac. The control shows the new value at once; a refused write puts the old one back,
    /// and a saved one leaves a notice with an Undo that writes the value before.
    public func setMachine(_ setting: WorkMachineSetting, to value: WorkMachineValue) async {
        if case .stopped = live { return }
        guard let before = machine, !machinePending.contains(setting), before.value(setting) != value else { return }
        machinePending.insert(setting)
        let shown = before.setting(setting, to: value)
        machine = shown
        do {
            let change = try await source.setMachine(setting, to: value)
            await readMachineAfterWrite(setting)
            let undo: [StackedNotice.Action] = change.from == change.to ? [] : [
                .undo { [weak self] id in Task { await self?.undoMachine(change, noticeID: id) } }
            ]
            noticeStack.push(.init(text: WorkMachineWords.saved(change), actions: undo))
        } catch {
            machinePending.remove(setting)
            if machine == shown { machine = before }
            let outcome = "\(setting.words.prefix(1).uppercased() + setting.words.dropFirst()) could not be saved"
            let report = FailureReport.unexpected(error.localizedDescription, outcome: outcome,
                                                  action: "Change a setting of this Mac")
            noticeStack.push(.init(text: outcome, tone: .error, actions: [.details(report)]))
        }
    }

    private func undoMachine(_ change: WorkMachineChange, noticeID: StackedNotice.ID) async {
        if case .stopped = live { return }
        machinePending.insert(change.setting)
        do {
            _ = try await source.setMachine(change.setting, to: change.from)
            await readMachineAfterWrite(change.setting)
            noticeStack.push(.init(text: "Put back \(change.setting.words)"), replacing: noticeID)
        } catch {
            machinePending.remove(change.setting)
            let report = FailureReport.unexpected(error.localizedDescription, outcome: "The previous value could not be put back",
                                                  action: "Change a setting of this Mac")
            noticeStack.push(.init(text: "The previous value could not be put back", tone: .error, actions: [.details(report)]),
                             replacing: noticeID)
        }
    }

    /// Installs the daemon task that runs the trigger checks. The button shows progress while the service works and a
    /// second press starts nothing; a failure stays in place under it, and a success reads the settings again, so the
    /// section shows the task installed.
    public func installTriggers() async {
        if case .stopped = live { return }
        guard triggersInstall != .running else { return }
        triggersInstall = .running
        do {
            let task = try await source.installTriggers()
            if let read = await fetchMachine() {
                machine = read
            } else if var shown = machine {
                shown.scheduled = true
                machine = shown
            }
            triggersInstall = .idle
            triggersUninstall = .idle
            noticeStack.push(.init(text: WorkMachineWords.installed(task)))
        } catch {
            triggersInstall = .failed(.unexpected(error.localizedDescription, outcome: "The trigger checks could not be installed",
                                                  action: "Install the trigger checks"))
        }
    }

    /// Removes the daemon task that runs the trigger checks, after the pane's confirm. The button shows progress while the
    /// service works and a second press starts nothing; a failure stays in place under it, and a success reads the
    /// settings again, so the section shows the Install button.
    public func uninstallTriggers() async {
        if case .stopped = live { return }
        guard triggersUninstall != .running else { return }
        triggersUninstall = .running
        do {
            let result = try await source.uninstallTriggers()
            if let read = await fetchMachine() {
                machine = read
            } else if var shown = machine {
                shown.scheduled = false
                machine = shown
            }
            triggersUninstall = .idle
            triggersInstall = .idle
            noticeStack.push(.init(text: WorkMachineWords.uninstalled(result)))
        } catch {
            triggersUninstall = .failed(.unexpected(error.localizedDescription,
                                                    outcome: "The trigger checks could not be uninstalled",
                                                    action: "Uninstall the trigger checks"))
        }
    }

    /// The read after a machine write: the service's values, a built-in value after a reset included.
    private func readMachineAfterWrite(_ setting: WorkMachineSetting) async {
        let read = await fetchMachine()
        machinePending.remove(setting)
        if let read, machine != read { machine = read }
    }

    private func undoNotify(project: String, scope: WorkNotifyScope, changes: [WorkNotifyChange],
                            noticeID: StackedNotice.ID) async {
        do {
            let result = try await source.restoreNotify(project: project, scope: scope, changes: changes)
            guard result.ok else { throw WorkSourceError(result.message) }
            if self.project == project, pane == .notify { await readAfterWrite() }
            noticeStack.push(.init(text: "Restored the previous notification rules"), replacing: noticeID)
        } catch {
            showNotifyFailure(error, outcome: "The previous rules could not be restored", replacing: noticeID)
        }
    }

    private func showNotifyFailure(_ error: Error, outcome: String, replacing: StackedNotice.ID? = nil) {
        let report = FailureReport.unexpected(error.localizedDescription, outcome: outcome, action: "Change notification rules")
        noticeStack.push(.init(text: outcome, tone: .error, actions: [.details(report)]), replacing: replacing)
    }

    private func command(for change: WorkNotifyChange, scope: WorkNotifyScope, project: String) -> String? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let json = try? String(decoding: encoder.encode(change.to), as: UTF8.self) else { return nil }
        if scope != .global && project.contains(".") {
            // A dotted CLI path cannot represent this project. The typed command takes the name as one word.
            let newLevel: String?
            switch change.to {
            case .inherit: newLevel = nil
            case .level(let value), .threshold(let value, _): newLevel = value
            }
            let object: [String: Any] = ["type": change.type, "action": change.action, "level": newLevel as Any]
            guard let bytes = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return nil }
            return "tools work config-set --scope project --project " + ShellWords.word(project) +
                (scope.surface.map { " --surface " + $0 } ?? "") +
                " --notify " + ShellWords.quoted(String(decoding: bytes, as: UTF8.self))
        }
        return "tools work config set " + ShellWords.word(change.path) + " " + ShellWords.quoted(json)
    }
}

extension WorkSnapshotValue {
    func previewing(_ states: [String: String]) -> Self {
        guard !states.isEmpty else { return self }
        var result = self
        for i in containers.indices {
            if let state = states[containers[i].ref] { result.containers[i].state = state }
            for j in containers[i].members.indices {
                if let state = states[containers[i].members[j].ref] { result.containers[i].members[j].state = state }
            }
        }
        for i in triage.indices {
            if let state = states[triage[i].ref] { result.triage[i].state = state }
        }
        return result
    }

    var rowRefs: Set<String> {
        Set(containers.map(\.ref) + containers.flatMap { $0.members.map(\.ref) } + triage.map(\.ref))
    }
}
