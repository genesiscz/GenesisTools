import Combine
import Foundation
import SwiftUI

/// The view options of the plan tree, kept in the app's defaults so they outlast the window.
@MainActor
public final class WorkOutlinePreferences: ObservableObject {
    public static let shared = WorkOutlinePreferences()
    static let openLevelsKey = "genesiskit.work.outline.openLevels"
    static let dragKey = "genesiskit.work.outline.dragToMove"
    private let store: UserDefaults

    /// Rows on this many levels start open; 0 opens every level.
    @Published public var openLevels: Int {
        didSet { store.set(openLevels, forKey: Self.openLevelsKey) }
    }
    /// A plan-tree row can be dragged onto another row to move it below that one.
    @Published public var dragToMove: Bool {
        didSet { store.set(dragToMove, forKey: Self.dragKey) }
    }

    public init(store: UserDefaults = .standard) {
        self.store = store
        openLevels = store.object(forKey: Self.openLevelsKey) as? Int ?? WorkOutlineFolds.defaultOpenLevels
        dragToMove = store.object(forKey: Self.dragKey) as? Bool ?? true
    }

    /// The depth above which rows start open.
    public var openDepth: Int { Self.depth(openLevels) }
    static func depth(_ levels: Int) -> Int { levels <= 0 ? .max : levels }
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
                if pane == .notify { itemRef = nil; itemDetail = nil }
                read()
            }
        }
    }
    @Published public private(set) var itemRef: String?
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
        }
    }

    /// On entry, open the first matching candidate or the first listed project. Without an opening preference,
    /// keep the current selection. A choice made while the list loads takes precedence.
    public func activate(preferring projects: [String]? = nil) {
        guard !active else { return }
        active = true
        if projectsLoaded { projectsLoaded = false }
        if itemRef != nil, stale || companionReadNeeded { reload() }
        openingCandidates = projects
        if visible { listen() }
        wake = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification,
            object: nil, queue: .main) { [weak self] _ in Task { @MainActor in self?.reconnect() } }
        let previousLoad = loadToken
        opening = Task {
            guard visible, !Task.isCancelled else { return }
            projectsStale = false
            await loadProjects()
            if !Task.isCancelled && loadToken == previousLoad && itemRef == nil { read() }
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
            if projects != names { projects = names }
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

    // MARK: - Find and select

    @Published public var filter = WorkFilter.default {
        didSet {
            guard oldValue != filter else { return }
            collapsedMatches.removeAll()
            for project in outlineFolds.keys { outlineFolds[project]?.closedWhileFinding.removeAll() }
            archiveLimit = 200
            filterNotice = nil
            updateResults()
            loadIndexIfNeeded()
        }
    }
    @Published public private(set) var index: [WorkRowValue] = []
    @Published public private(set) var results: WorkItemsProjection?
    @Published public private(set) var indexLoading = false
    @Published public private(set) var indexFailure: String?
    @Published public private(set) var listFailure: String?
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
    /// The plan-tree rows the reader opened or closed, per project, while the window lives.
    private var outlineFolds: [String: WorkOutlineFolds] = [:]
    private var openDepth = WorkOutlineFolds.defaultOpenLevels
    private var preferenceWatch: AnyCancellable?
    private var archiveLimit = 200
    private var cachedDetails: [String: WorkItemDetail] = [:]
    private var recentRefs: [String] = []
    private var companionReadNeeded = false

    private func resetFind() {
        parentRef = nil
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

    /// Opens or closes one plan-tree row by its node key. The choice lasts while the window lives.
    public func setOutline(_ key: String, open: Bool) {
        guard let project = snapshot?.project else { return }
        var folds = outlineFolds[project] ?? .init()
        if filter.isActive {
            if open { folds.closedWhileFinding.remove(key) } else { folds.closedWhileFinding.insert(key) }
        } else if open {
            folds.opened.insert(key)
            folds.closed.remove(key)
        } else {
            folds.closed.insert(key)
            folds.opened.remove(key)
        }
        outlineFolds[project] = folds
        updateResults()
    }

    /// Right and Left on the selected plan-tree row: open or close it, and Left on a closed row selects the row above
    /// it. False when the selection is no plan-tree row, so the key can do its other work.
    @discardableResult
    public func foldSelection(open: Bool) -> Bool {
        guard let ref = itemRef, let row = results?.outline.first(where: { $0.ref == ref }) else { return false }
        if row.isExpandable && row.isExpanded != open {
            setOutline(row.id, open: open)
        } else if !open, let above = row.node.above {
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
        return WorkMoveTarget.candidates(for: ref, outline: outline?.nodes ?? [], rows: rows, excluding: children)
    }

    public func select(_ ref: String?) {
        guard let ref else { closeItem(); return }
        guard ref != itemRef else { return }
        routeToReveal = nil
        movedFrom = nil
        parentRef = nil
        itemRef = ref
        let cached = cachedDetails[ref]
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
        select(refs[next])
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
        guard let results else { return }
        if results.visibleRefs.contains(ref) { routeToReveal = nil; return }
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
        let next: WorkFilter
        if onTree {
            next = .default
        } else if detail.item.state == "done" {
            next = WorkFilter(states: [.done])
        } else if detail.item.state == "dropped" {
            next = WorkFilter(states: [.dropped])
        } else {
            next = WorkFilter(states: [])
        }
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
        guard itemRef != nil else { return }
        routeToReveal = nil
        parentRef = nil
        itemRef = nil
        itemDetail = nil
        failure = nil
        if project == nil, let first = projects.first { project = first }
        else { reload() }
    }

    // MARK: - Reload

    public func reload() {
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
                    let rows = try await self.source.notify(project: project)
                    guard !Task.isCancelled, self.project == project else { return }
                    if self.notifyRows != rows { self.notifyRows = rows }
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
        let project = itemRef == action.ref ? (itemDetail?.item.project ?? self.project) : self.project
        guard let project, !pending.contains(action.ref) else { return false }
        let item = rowInfo(for: action.ref)
        let itemTitle = item?.title ?? (itemDetail?.item.id == action.ref ? itemDetail?.item.title : nil) ?? "Work item"
        let target: String
        if case let .addMember(_, handoff) = action { target = rowInfo(for: handoff)?.title ?? "handoff" }
        else { target = "" }
        let accepting = snapshot?.spotted.contains(where: { $0.ref == action.ref }) == true
        pending.insert(action.ref)
        defer { pending.remove(action.ref) }
        switch action {
        case .finish: pendingItemStates[action.ref] = "done"
        case .drop: pendingItemStates[action.ref] = "dropped"
        case .accept: pendingItemStates[action.ref] = "open"
        case .reopen: pendingItemStates[action.ref] = "reopened"
        default: break
        }
        showPendingItemStates()
        let result: WorkActionOutcome
        do {
            result = try await source.perform(action, project: project)
        } catch {
            result = WorkActionOutcome(ok: false, message: error.localizedDescription)
        }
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
            case let .move(_, parent):
                if case let .under(target) = parent {
                    shown.message = "Moved “\(itemTitle)” below “\(title(for: target) ?? target)”"
                } else {
                    shown.message = "“\(itemTitle)” has no parent now"
                }
            case let .addChild(_, childTitle, _):
                shown.message = "Added “\(childTitle)” below “\(itemTitle)”"
            }
        } else if result.partial {
            shown.message = "“\(itemTitle)” · \(result.message)"
        } else {
            shown.message = "Could not \(action.verb) “\(itemTitle)”"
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
        stackedNotices[notice.id] = result.ok
            ? noticeStack.push(.init(text: shown.message), replacing: replacing)
            : noticeStack.push(.init(text: shown.message, tone: .error, actions: failure.map { [.details($0)] } ?? []),
                               replacing: replacing)
        if notices.count > Self.retainedItemNoticeLimit, let oldest = notices.first {
            clearNotice(oldest.id)
        }
        if let state = pendingItemStates.removeValue(forKey: action.ref), result.ok,
           let confirmedSnapshot, confirmedSnapshot.project == project {
            // Another write can preview its state before this read completes. Keep the acknowledged state in that
            // preview until a newer service snapshot arrives.
            self.confirmedSnapshot = confirmedSnapshot.previewing([action.ref: state])
        }
        if !result.ok { showPendingItemStates() }
        invalidateFindReads()
        // The live source bounds each RPC and CLI read. Navigation may replace this read without delaying the editor.
        // The same read refreshes the list beside an open item, so no separate list read is left to cancel.
        read()
        return result.ok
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
