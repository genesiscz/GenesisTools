import Combine
import GenesisKit
import SwiftUI

/// The Work mode (work-items P8 decision 1): one screen per project with its handoffs and their tasks, the spotted
/// items, the reopened items nobody works on, and who hears about each change. The data and the writes go through the
/// `work` area of the actions service (GenesisKit Work/); the hub only places the screen.
@MainActor
final class HubWorkModel: ObservableObject {
    let screen: WorkScreenModel
    private let defaults: UserDefaults
    private static let lastOpenedKey = "hub.work.lastOpenedProject"
    /// Called once when the screen has something to show (its first snapshot, a failure, or no project at all): a
    /// launch with `--mode work` settles there, as the Timeline and Inbox modes settle on their first load.
    var onLoaded: (() -> Void)? { didSet { watchFirstLoad() } }
    private var loadWatch: AnyCancellable?
    private var requestedProject: String?

    init(source: WorkSource? = nil, defaults: UserDefaults = HubDefaults.store) {
        self.defaults = defaults
        // A caller's own store holds the outline options too, so a scratch store never reaches the shared one.
        let outline = defaults === HubDefaults.store ? HubDefaults.workOutline : WorkOutlinePreferences(store: defaults)
        screen = WorkScreenModel(source: source ?? LiveWorkSource(), outlinePreferences: outline)
        // No reload while nobody can see the hub (Hub/HubVisibility.swift); one when it shows again.
        screen.setVisible(HubVisibility.shared.visible)
        HubVisibility.shared.onChange(self) { model, visible in model.screen.setVisible(visible) }
    }

    func activate(sessions: [HubSession] = []) {
        let candidates: [String]
        switch HubWorkOpeningProject.stored(defaults.string(forKey: HubWorkOpeningProject.key)) {
        case .recentSession:
            // A transcript's metadata can change after its last turn. Older rows have only the file time.
            let latest = sessions.max { ($0.lastCacheAt ?? $0.mtime) < ($1.lastCacheAt ?? $1.mtime) }
            candidates = latest.map { session in
                // A session in a subfolder or linked worktree can carry that folder's name as its project.
                // Match the named project first, then the closest Work project in the cached path.
                let folders = (session.cwd as NSString).pathComponents
                let named = session.project.flatMap { $0.isEmpty ? nil : $0 }
                return [named].compactMap { $0 } + folders.reversed().filter { $0 != named }
            } ?? []
        case .lastOpened:
            candidates = [defaults.string(forKey: Self.lastOpenedKey)].compactMap { $0 }
        case .firstInList:
            candidates = []
        }
        screen.activate(preferring: requestedProject.map { [$0] } ?? candidates)
        requestedProject = nil
    }

    func openLinkedProject(_ name: String) {
        requestedProject = name
        openProject(name)
        screen.pane = .items
    }

    func openProject(_ name: String) {
        defaults.set(name, forKey: Self.lastOpenedKey)
        screen.project = name
    }

    private func watchFirstLoad() {
        guard onLoaded != nil else { loadWatch = nil; return }
        let screen = screen
        loadWatch = screen.$snapshot.combineLatest(screen.$failure, screen.$projectsLoaded, screen.$itemDetail)
            .first { snapshot, failure, loaded, detail in
                if screen.itemRef != nil { return detail != nil || failure != nil }
                return snapshot != nil || failure != nil || (loaded && screen.project == nil)
            }
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                let done = self?.onLoaded
                self?.onLoaded = nil
                done?()
            }
    }
    func deactivate() { requestedProject = nil; screen.deactivate() }
}

/// The Work mode's answers to the hub (Hub/HubModeModel.swift).
extension HubWorkModel: HubModeModel {
    var navSelection: String? { screen.project }
    func navTitle(selection: String) -> String { "Work: \(selection)" }
    var showsTitlebarHeader: Bool { true }
    func reload() { screen.reload() }
}

/// The sidebar: the projects that have items in the work store.
struct WorkProjectsList: View {
    @ObservedObject var screen: WorkScreenModel
    let filter: String
    let openProject: (String) -> Void
    var clearFilter: (() -> Void)?
    @FocusState private var focused: Bool

    private func readProjectsAgain() {
        Task { await screen.loadProjects() }
    }

    /// The list could not be read: the reason, and Retry unless the pane beside the list already offers it, so that
    /// one Retry is on screen.
    private func projectsFailure(_ failure: String) -> some View {
        let paneRetries = screen.project == nil && screen.itemRef == nil
        var retry: (@MainActor () -> Void)?
        if !paneRetries {
            retry = { readProjectsAgain() }
        }
        return FailureInline(.unexpected(failure, outcome: "The projects did not load", action: "Read the Work projects"),
                             form: .compact, identifier: "work.projects.failure", retry: retry)
            .padding(.horizontal, 4)
    }

    var body: some View {
        let words = filter.lowercased().split(whereSeparator: \.isWhitespace)
        let shown = screen.projects.filter { name in words.allSatisfy { name.lowercased().contains($0) } }
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    if screen.projects.isEmpty, let failure = screen.failure {
                        projectsFailure(failure)
                    } else if screen.projects.isEmpty {
                        Text(screen.projectsLoaded ? "No projects with work items" : "Reading the projects…")
                            .font(.system(size: 11)).foregroundStyle(.secondary).padding(.horizontal, 10)
                    } else if shown.isEmpty {
                        EmptyState(text: "No matching projects", detail: filter.trimmingCharacters(in: .whitespacesAndNewlines),
                                   actionTitle: clearFilter == nil ? nil : "Clear filter", action: clearFilter)
                    }
                    ForEach(shown, id: \.self) { name in
                        WorkProjectRow(name: name, selected: screen.project == name, world: screen.labelWorld) {
                            openProject(name)
                        }
                            .equatable()
                            .id(name)
                            .contextMenu {
                                Button("Read the work again") {
                                    if screen.project == name, screen.itemRef == nil { screen.reload() }
                                    else { openProject(name) }
                                }
                                .accessibilityIdentifier("work.project.reload.\(name)")
                            }
                    }
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 8)
                .genScrollBars()
            }
            .modifier(SidebarArrowKeys(ids: { shown }, selection: { screen.project }, select: openProject,
                                         proxy: proxy, focused: $focused, focusOnClick: true))
        }
    }
}

struct WorkProjectRow: View, Equatable {
    let name: String
    let selected: Bool
    /// The label looks: the mark beside the name wears the project's look, as its label does in the inspector.
    var world: WorkLabelWorld = .empty
    let action: () -> Void

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.name == rhs.name && lhs.selected == rhs.selected
            && lhs.world.look(.project, lhs.name) == rhs.world.look(.project, rhs.name)
    }

    var body: some View {
        HStack(spacing: 8) {
            WorkLabelChip(kind: .project, value: name, world: world, compact: true)
                .frame(width: 18)
            Text(name)
                .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
                .foregroundColor(Color.white.opacity(selected ? 0.95 : 0.78))
                .lineLimit(1)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 8)
        .frame(height: 26)
        .contentShape(Rectangle())
        .rowButton(cornerRadius: 6, action)
        .background(RoundedRectangle(cornerRadius: 6).fill(selected ? Color.white.opacity(0.1) : .clear))
        .instantTooltip("The work items of \(name)")
        .liveRow(selected: selected)
        .accessibilityAddTraits(selected ? [.isSelected, .isButton] : .isButton)
    }
}

/// The main view: the header in the title bar, then the Items or the Notifications pane.
struct WorkMain: View {
    @State private var findRequest = 0
    @State private var findClearRequest = 0
    @State private var focusAfterReturn = false
    @FocusState private var workFocus: Bool
    @GenReduceMotion private var reduceMotion
    /// One draft store for the rows and the inspector, outside the beside/replace branches.
    @StateObject private var drafts: WorkItemInspectorDrafts
    @ObservedObject var screen: WorkScreenModel
    /// A section a title bar count asked for; the Items scroll view brings its header to the top.
    private struct SectionJump: Equatable {
        let id = UUID()
        let section: String
    }
    @State private var jump: SectionJump?
    /// Where the selected row is, for a key step that scrolls only when the row is not wholly on screen.
    @State private var reveal = WorkSelectionReveal()
    /// The folded sections, with the project they were set for. Until a reset or the reader sets them for the shown
    /// project, the body draws that project's starting folds, so its first frame already has a long Handoffs section
    /// folded. Folded one frame later, the section built its rows and then faded them out: about 100 ms of the main
    /// thread on every switch to Work (w_3nod2504).
    @State private var folds = SectionFolds()
    private struct SectionFolds: Equatable {
        var project: String?
        var sections: Set<String> = []
    }
    @AppStorage(HubWorkSections.foldLongListsKey, store: HubDefaults.store) private var foldLongLists = true

    @ObservedObject var preferences: HubPreferences
    var mainCheckout: String?
    let openCommit: (String, String?) -> Void
    let openPullRequest: (String) -> Void

    init(screen: WorkScreenModel, preferences: HubPreferences? = nil, mainCheckout: String? = nil,
         openCommit: @escaping (String, String?) -> Void = { _, _ in },
         openPullRequest: @escaping (String) -> Void = { _ in }) {
        self.screen = screen
        // The screen's own store: a hub mode switch removes this view, and a half-typed edit must outlive it.
        _drafts = StateObject(wrappedValue: WorkItemInspectorDrafts.store(for: screen))
        self.preferences = preferences ?? HubDefaults.preferences
        self.mainCheckout = mainCheckout
        self.openCommit = openCommit
        self.openPullRequest = openPullRequest
    }

    var body: some View {
        let _ = RenderProbe.hit("work.main.body")
        VStack(spacing: 0) {
            header
            if screen.pane == .notify, screen.project != nil, screen.itemRef == nil {
                WorkNotifyPane(screen: screen).id(screen.project)
            } else {
                content
                    .workRowUpdates(screen: screen)
                    .overlay {
                        if screen.isFirstLoad && screen.isLoading && screen.project != nil && screen.itemRef == nil {
                            ProgressView("Reading this project's work").controlSize(.small)
                        }
                    }
            }
        }
        .noticeStack(screen.noticeStack)
        .hubSurface(.content)
        .overlay { WorkMenuOverlay(model: screen, drafts: drafts) }
        // The keys go back to the list when a menu closes.
        .onChange(of: screen.menu) { _, menu in
            if menu == nil { workFocus = true }
        }
        .sheet(isPresented: Binding(get: { screen.newItem != nil }, set: { if !$0 { screen.newItem = nil } })) {
            if let draft = screen.newItem {
                WorkCreateSheet(model: screen, item: draft) { screen.newItem = nil }
            }
        }
        .onChange(of: screen.snapshot?.project, initial: true) { _, project in
            if project != nil { resetSectionFolds() }
        }
        .onChange(of: foldLongLists) { _, _ in resetSectionFolds() }
        // A match inside a folded section would be a match nobody sees.
        .onChange(of: screen.filter) { _, filter in
            if filter.isActive, !foldedSections.isEmpty { foldedSections = [] }
        }
    }

    private func resetSectionFolds() {
        guard screen.snapshot != nil else { return }
        foldedSections = startingFolds
    }

    private var foldedSections: Set<String> {
        get {
            guard let project = screen.snapshot?.project, folds.project == project else { return startingFolds }
            return folds.sections
        }
        nonmutating set { folds = SectionFolds(project: screen.snapshot?.project, sections: newValue) }
    }

    private var foldedSectionsBinding: Binding<Set<String>> {
        Binding(get: { foldedSections }, set: { foldedSections = $0 })
    }

    /// A project's folds before anything set them: a long Handoffs section starts folded, unless a filter is on.
    private var startingFolds: Set<String> {
        guard let snapshot = screen.snapshot, !screen.filter.isActive,
              HubWorkSections.startsFolded(snapshot, preference: foldLongLists) else { return [] }
        return [WorkItemsView.containersTitle]
    }

    private var header: some View {
        WorkHeader(screen: screen, onNew: screen.beginNewItem, onJump: { section in
            if screen.filter.isActive, !Self.hasCountTarget(section, filter: screen.filter, rows: screen.results) {
                screen.filter = .default
            }
            foldedSections.remove(section)
            jump = SectionJump(section: section)
        })
    }

    static func hasCountTarget(_ section: String, filter: WorkFilter, rows: WorkItemsProjection?) -> Bool {
        guard WorkItemsView.showsOpenSections(filter), let rows else { return false }
        switch section {
        case WorkItemsView.containersTitle: return !rows.containers.isEmpty
        case WorkItemsView.spottedTitle: return !rows.spotted.isEmpty
        case WorkItemsView.reopenedTitle: return !rows.reopened.isEmpty
        case WorkItemsView.awaitingTitle: return !rows.awaitingConfirm.isEmpty
        default: return false
        }
    }

    /// The inspector's width beside the list at first and after a double click on its edge.
    static let inspectorWidth: CGFloat = 420
    /// The list's least width beside the inspector: a one-line row needs it.
    static let listMinWidth: CGFloat = 560
    static let inspectorMinWidth: CGFloat = 320
    /// The room the inspector may take beside the list: all but what the list keeps, never under its minimum.
    static func inspectorRoom(_ width: CGFloat) -> CGFloat { max(inspectorMinWidth, width - listMinWidth) }
    /// Below this width the two do not fit side by side, and the open item takes the list's place.
    static func fitsBeside(_ width: CGFloat) -> Bool { width >= listMinWidth + inspectorMinWidth }

    private var inspector: some View {
        WorkItemInspector(model: screen, drafts: drafts, projectRoot: mainCheckout, foldsLongLists: foldLongLists,
                          openCommit: { sha in
            openCommit(sha, mainCheckout ?? screen.itemDetail?.item.project)
        }, openPullRequest: openPullRequest, externalLink: { text, url in
            AnyView(ExternalLink(text: text, url: url))
        })
    }

    /// No project is open and no item is routed: the project list failed, is still being read, or holds nothing to open.
    @ViewBuilder
    private var noProject: some View {
        if let failure = screen.failure {
            FailureInline(.unexpected(failure, outcome: "The projects did not load", action: "Read the Work projects"),
                          form: .pane) { Task { await screen.loadProjects() } }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if !screen.projectsLoaded {
            EmptyState(symbol: "checklist", text: "Reading projects…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if screen.projects.isEmpty {
            EmptyState(symbol: "checklist", text: "No projects with work items",
                       detail: "Projects appear here when they have a work item.")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            EmptyState(symbol: "checklist", text: "Pick a project", detail: "The projects with work items are on the left.")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    @ViewBuilder
    private var content: some View {
        if screen.pane == .notify {
            if screen.project == nil {
                noProject
            } else if let failure = screen.failure, screen.snapshot == nil {
                FailureInline(.unexpected(failure, outcome: "The work items did not load", action: "Read the work items"),
                              form: .pane) { screen.reload() }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let project = screen.project {
                ScrollView {
                    WorkNotifyGridView(project: project, rows: screen.notifyRows)
                        .padding(.horizontal, 18).padding(.vertical, 14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .genScrollBars()
                }
            }
        } else {
            GeometryReader { geometry in
                // Work fills the trailing edge. The sidebar contributes to window width, even when folded.
                let beside = geometry.frame(in: .global).maxX >= 900 && Self.fitsBeside(geometry.size.width)
                    && preferences.workDetailPlacement == "beside"
                Group {
                    if beside {
                        HStack(spacing: 0) {
                            itemList
                            ResizableSidePanel(key: "work.inspector", edge: .trailing, title: "Item details",
                                               defaultWidth: Self.inspectorWidth, minWidth: Self.inspectorMinWidth,
                                               maxWidth: Self.inspectorRoom(geometry.size.width),
                                               collapsedStore: HubDefaults.store,
                                               resetWidth: Self.inspectorWidth) { inspector }
                        }
                    } else if screen.selection != nil && !screen.isMultiSelection {
                        VStack(alignment: .leading, spacing: 0) {
                            Button(action: screen.closeItem) { Label("All items", systemImage: "chevron.left") }
                                .buttonStyle(.genHoverPlain())
                                .accessibilityIdentifier("work.detail.allItems")
                                .padding(.leading, 14).padding(.vertical, 6)
                            Divider()
                            inspector
                        }
                    } else if screen.isMultiSelection {
                        // The narrow placement keeps the list for a selection of many rows; the verbs sit under it.
                        VStack(spacing: 0) {
                            itemList
                            Divider()
                            WorkSelectionSummary(model: screen, compact: true)
                        }
                    } else { itemList }
                }
                // `.edit`, not the default: a click takes the focus only for an edit interaction. The default asks for
                // all-controls keyboard navigation, which is off on a new Mac, so a row click left the arrows with no target.
                .onChange(of: beside, initial: true) { _, beside in screen.listIsReplacedByDetail = !beside }
                .focusable(interactions: .edit)
                // The selected row shows where the keys go; a ring around the list and the inspector together says nothing.
                .focusEffectDisabled()
                .focused($workFocus)
                .workUndo(screen)
                .onKeyPress(keys: [.upArrow, .downArrow, .leftArrow, .rightArrow, .return, .escape]) { press in
                    // An arrow key carries the function and numeric-pad flags, so only a held ⌘, ⌃, ⌥ or ⇧ is a chord.
                    guard press.modifiers.isDisjoint(with: [.command, .control, .option, .shift]),
                          !(NSApp.keyWindow?.firstResponder is NSTextView) else { return .ignored }
                    switch press.key {
                    case .upArrow: screen.moveSelection(-1)
                    case .downArrow: screen.moveSelection(1)
                    case .leftArrow, .rightArrow:
                        // A plan-tree row opens or closes, or the selection goes to its first child or its parent.
                        guard screen.foldSelection(open: press.key == .rightArrow) else { return .ignored }
                    case .return:
                        guard let ref = screen.selection,
                              screen.results?.containers.contains(where: { $0.ref == ref }) == true else { return .ignored }
                        screen.toggleContainer(ref)
                    case .escape:
                        if !screen.selectedRefs.isEmpty { screen.clearMultiSelection(); return .handled }
                        guard screen.selection != nil else { return .ignored }
                        screen.closeItem()
                    default: return .ignored
                    }
                    return .handled
                }
                // The web's item keys on the selected row, as its buttons show (`WorkItemKey`).
                .onKeyPress(characters: .letters, phases: .down) { press in
                    guard screen.outlinePreferences.verbKeys, !(NSApp.keyWindow?.firstResponder is NSTextView),
                          let key = WorkItemKey(characters: press.characters, shift: press.modifiers.contains(.shift),
                                                 otherModifiers: !press.modifiers.isDisjoint(with: [.command, .control, .option])),
                          screen.pressKey(key) else { return .ignored }
                    return .handled
                }
                // ⌘A (Edit → Select All) while the list has the focus: every shown row. A text field takes it first.
                .onCommand(#selector(NSText.selectAll(_:))) { screen.selectAllShown() }
                .panelFindNative("work.items") {
                    if !beside, screen.selection != nil {
                        focusAfterReturn = true
                        screen.closeItem()
                    } else { findRequest += 1 }
                }
            }
        }
    }

    private var itemList: some View {
        VStack(spacing: 0) {
            WorkFindBar(filter: $screen.filter,
                        matchedCount: screen.results?.matchedCount ?? 0,
                        totalCount: screen.results?.totalCount ?? 0,
                        focusRequest: findRequest, clearRequest: findClearRequest, filterNotice: screen.filterNotice,
                        snoozedCount: screen.snapshot?.snoozed.count ?? 0, sprint: screen.snapshot?.sprint,
                        sessions: screen.sessions,
                        onClear: { screen.filter = .default },
                        onSubmit: { if let ref = screen.filter.fullRef { screen.select(ref) } })
                .id(screen.project)
                .disabled(screen.snapshot == nil)
            Divider()
            if let snapshot = screen.snapshot, let rows = screen.results {
                ScrollViewReader { reader in
                    ScrollView {
                        WorkItemsView(snapshot: snapshot, projection: rows, filter: screen.filter,
                                      selection: screen.isMultiSelection ? nil : screen.selection,
                                      chosen: Set(screen.selectedRefs), pending: screen.pending,
                                      indexLoading: screen.indexLoading, indexFailure: screen.indexFailure,
                                      foldedSections: foldedSectionsBinding, drafts: drafts,
                                      outlinePreferences: screen.outlinePreferences,
                                      foundElsewhere: screen.foundElsewhere, openElsewhere: screen.openItem,
                                      select: { ref in
                                          workFocus = true
                                          // The click's own keys; the keyboard's state now can differ from them.
                                          let keys = NSApp.currentEvent?.modifierFlags ?? NSEvent.modifierFlags
                                          screen.click(ref, command: keys.contains(.command), shift: keys.contains(.shift))
                                      },
                                      toggleExpansion: { ref, _ in screen.toggleContainer(ref) },
                                      showMore: screen.showMore, clearFilters: {
                                          findClearRequest += 1
                                          screen.filter = .default
                                      },
                                      retryIndex: screen.loadIndexIfNeeded, looks: screen.rowLooks,
                                      staleRead: screen.staleRead, retryRead: screen.retryList, perform: screen.write)
                            // The detail arriving, a notice or the header's counts redraw this body; the list skips its own.
                            .equatable()
                            .environment(\.workSelectionReveal, reveal)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .genScrollBars()
                    }
                    .onChange(of: screen.selection) { _, ref in
                        guard let ref else { return }
                        unfold(ref, in: rows)
                        switch screen.selectionOrigin {
                        case .click:
                            // A clicked row is on screen. Scrolling to it moved the list by up to 1,760 pt over a lazy
                            // stack's estimated heights (the "list jump").
                            return
                        case .keyboard:
                            // The row's marker exists once the selection is drawn: scroll only when it is not wholly
                            // shown or not built, by the least amount and without a glide.
                            DispatchQueue.main.async {
                                guard screen.selection == ref, reveal.isFullyVisible(ref) != true else { return }
                                reader.scrollTo(ref, anchor: nil)
                            }
                        case .route:
                            // A routed row the reader has not seen yet lands mid-list with its neighbours around it,
                            // never on the bottom edge; a row already wholly shown does not move.
                            guard reveal.isFullyVisible(ref) != true else { return }
                            if reduceMotion { reader.scrollTo(ref, anchor: .center) }
                            else { withAnimation(.easeOut(duration: 0.12)) { reader.scrollTo(ref, anchor: .center) } }
                        }
                    }
                    .onChange(of: screen.selection.map { screen.visibleRefs.contains($0) } ?? false, initial: true) { old, nowVisible in
                        // A route's row that a filter or a fold change just revealed. A click or a key step on a row
                        // already in the list is not one: the first click after no selection moved the list by 86 pt.
                        guard nowVisible, let ref = screen.selection, screen.selectionOrigin == .route else { return }
                        unfold(ref, in: screen.results ?? rows)
                        // A routed item can already be in the list when the list first appears (an archive row far
                        // below the fold). On that first value the rows are not laid out yet, so the scroll waits one
                        // turn. A row already on screen does not move.
                        if old == nowVisible {
                            DispatchQueue.main.async {
                                if reveal.isFullyVisible(ref) != true { reader.scrollTo(ref, anchor: .center) }
                            }
                        } else if reveal.isFullyVisible(ref) != true {
                            reader.scrollTo(ref, anchor: .center)
                        }
                    }
                    // initial: a count clicked on the Notify pane switches to this list and sets the jump in one step.
                    .onChange(of: jump, initial: true) { _, request in
                        guard let request else { return }
                        DispatchQueue.main.async {
                            guard jump == request, screen.pane == .items, screen.itemRef == nil else { return }
                            foldedSections.remove(request.section)
                            GenMotion.perform(expanding: true, reduceMotion: reduceMotion) {
                                reader.scrollTo(WorkItemsView.sectionID(request.section), anchor: .top)
                            }
                            jump = nil
                        }
                    }
                }
            } else if screen.project == nil, screen.selection == nil {
                noProject
            } else if let failure = screen.listFailure ?? (screen.selection == nil ? screen.failure : nil) {
                FailureInline(.unexpected(failure, outcome: "The work items did not load", action: "Read the work items"),
                              form: .pane) { if screen.selection == nil { screen.reload() } else { screen.readListBesideDetail() } }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ProgressView("Reading work items").controlSize(.small)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .onAppear {
            if focusAfterReturn {
                focusAfterReturn = false
                findRequest += 1
            }
        }
    }

    /// A row selected by the keyboard or a route opens the folded section that holds it, so the scroll has a target.
    private func unfold(_ ref: String, in rows: WorkItemsProjection) {
        if let section = WorkItemsView.sectionTitle(of: ref, in: rows), foldedSections.contains(section) {
            foldedSections.remove(section)
        }
    }
}

/// The title bar reads snapshot values only. A fixed trailing recovery slot keeps the tabs in place when live
/// updates stop; loading and catching up deliberately have no header indicator.
struct WorkHeader: View {
    @ObservedObject var screen: WorkScreenModel
    /// Opens the create sheet (Cmd N); nil shows no New button.
    var onNew: (() -> Void)?
    /// Opens the Items section a count names; nil leaves the counts unclickable.
    var onJump: ((String) -> Void)?

    var body: some View {
        TitlebarHeader {
            HStack(spacing: 10) {
                Group {
                    Image(systemName: "checklist").foregroundColor(ReviewPalette.renamed)
                    Text("Work").font(.system(size: 14, weight: .semibold))
                    Text(verbatim: (screen.itemRef == nil ? screen.project : screen.itemDetail?.item.project) ?? "")
                        .font(.system(size: 11.5))
                        .foregroundColor(ReviewPalette.dim)
                        .lineLimit(1)
                }
                .titlebarLabel()
                if let summary {
                    // Every count opens what it counts: 47 handoffs push the spotted items far below the fold.
                    HStack(spacing: 2) {
                        ForEach(Array(summary.enumerated()), id: \.offset) { index, part in
                            if index > 0 { Text(verbatim: "·").foregroundColor(ReviewPalette.dim) }
                            Button {
                                screen.pane = .items
                                onJump?(part.section)
                            } label: {
                                ViewThatFits(in: .horizontal) {
                                    Text(verbatim: part.text).fixedSize()
                                    Label(String(part.count), systemImage: part.symbol).fixedSize()
                                }
                                    .foregroundColor(ReviewPalette.dim)
                                    .padding(.horizontal, 3).frame(minHeight: 24).contentShape(Rectangle())
                            }
                            .buttonStyle(.genHoverPlain())
                            .disabled(onJump == nil)
                            .instantTooltip("Show the " + part.section.lowercased() + " section")
                            .accessibilityLabel("Show \(part.text)")
                        }
                    }
                    .font(.system(size: 11.5))
                    .monospacedDigit()
                }
                Spacer()
                if let onNew {
                    // ⌘N is the keymap's "hub.work.newItem", which wins over New Agent Session while Work is shown.
                    KitButton("New", symbol: "plus", kind: .ghost, size: .small,
                              tooltip: HubKeymap.hint("New item", "hub.work.newItem"),
                              identifier: "work.create.open", action: onNew)
                        .disabled(screen.projects.isEmpty && screen.project == nil)
                }
                GenSegmentedTabs("Work pane", items: WorkScreenModel.Pane.allCases.map { .init($0, $0.title) },
                                 selection: $screen.pane, minSegmentWidth: 96)
                    .frame(width: 220)
                ZStack(alignment: .trailing) {
                    if case .stopped(let reason) = screen.live {
                        Button(action: screen.reconnect) {
                            Label("Not live", systemImage: "arrow.clockwise")
                                .font(.system(size: 11.5))
                                .foregroundStyle(ReviewPalette.modified)
                                .padding(.horizontal, 8)
                                .frame(minHeight: 24)
                                .background(ReviewPalette.modified.opacity(0.12), in: Capsule())
                        }
                        .buttonStyle(.genHoverPlain())
                        .instantTooltip("\(reason) Reconnect to follow changes again.")
                        .accessibilityLabel("Reconnect live updates")
                        .accessibilityValue("Not live")
                        .accessibilityIdentifier("work.live.reconnect")
                    }
                }
                .frame(width: 84, height: 24, alignment: .trailing)
            }
        }
    }

    private var summary: [(text: String, section: String, count: Int, symbol: String)]? {
        guard screen.itemRef == nil, let snapshot = screen.snapshot else { return nil }
        let awaiting = snapshot.awaitingConfirm.count
        let confirm: [(text: String, section: String, count: Int, symbol: String)] = awaiting == 0 ? []
            : [("\(Plural.count(awaiting, "item")) to confirm", WorkItemsView.awaitingTitle, awaiting, "checkmark.seal")]
        let containers = WorkItemsProjection.sectionContainers(snapshot.containers, outline: screen.outline?.nodes ?? []).count
        return confirm + [(Plural.count(containers, "handoff or epic", "handoffs and epics"), WorkItemsView.containersTitle, containers, "tray.full"),
                (Plural.count(snapshot.spotted.count, "spotted item"), WorkItemsView.spottedTitle, snapshot.spotted.count, "eye"),
                (Plural.count(snapshot.reopened.count, "reopened item"), WorkItemsView.reopenedTitle, snapshot.reopened.count, "arrow.uturn.backward")]
    }
}

/// Resolve application routes here so the shared inspector stays usable in a standalone kit host.
struct HubWorkContent: View {
    let model: HubModel
    @ObservedObject var screen: WorkScreenModel
    @State private var resolvedCheckout: (origin: String, main: String)?

    var body: some View {
        let origin = screen.itemDetail?.item.checkoutPath
        let detailProject = screen.itemDetail?.item.project
        let known = detailProject.flatMap { name in
            model.worktrees.first { $0.isMain && $0.repo.caseInsensitiveCompare(name) == .orderedSame }?.path
                ?? PRsModel.projectRoot(name, in: model.prs.allProjects)
        }
        WorkMain(screen: screen, mainCheckout: (resolvedCheckout?.origin == origin ? resolvedCheckout?.main : nil) ?? known,
                 openCommit: { sha, repo in model.openCommitLink(sha, repo: repo) },
                 openPullRequest: { ref in _ = model.apply(HubRequest(["--pr", ref])) })
            .task(id: origin) {
                guard let origin, resolvedCheckout?.origin != origin else { return }
                let main = await Task.detached(priority: .utility) { () -> String? in
                    let source = GitWorkingTreeSource(repo: URL(fileURLWithPath: origin))
                    guard let layout = try? source.repositoryLayout(), layout.commonDirectory.lastPathComponent == ".git"
                    else { return nil }
                    return layout.commonDirectory.deletingLastPathComponent().path
                }.value
                if let main, !Task.isCancelled { resolvedCheckout = (origin, main) }
            }
    }
}

extension HubDefaults {
    /// The plan-tree options of the Work screen in this face's store: a scripted face (snapshot, bench) reads the live
    /// values from its scratch copy and never rewrites them.
    @MainActor static let workOutline = isolated ? WorkOutlinePreferences(store: store) : WorkOutlinePreferences.shared
}
