import AppKit
import SwiftUI
import UniformTypeIdentifiers

private struct CompactWorkRowsKey: EnvironmentKey {
    static let defaultValue = false
}

/// A row draws its Finish, Drop and other verbs on a line of their own under its title.
private struct WorkRowActionsKey: EnvironmentKey {
    static let defaultValue = true
}

/// A row is one line with its severity and ref in front (`WorkOutlinePreferences.oneLineRows`).
private struct WorkOneLineRowsKey: EnvironmentKey {
    static let defaultValue = false
}

private extension EnvironmentValues {
    var oneLineWorkRows: Bool {
        get { self[WorkOneLineRowsKey.self] }
        set { self[WorkOneLineRowsKey.self] = newValue }
    }

    var compactWorkRows: Bool {
        get { self[CompactWorkRowsKey.self] }
        set { self[CompactWorkRowsKey.self] = newValue }
    }

    var workRowActions: Bool {
        get { self[WorkRowActionsKey.self] }
        set { self[WorkRowActionsKey.self] = newValue }
    }
}

/// How an item state looks: each state has its own glyph and hue, never only a shade (ux genesiscz 12a).
public enum WorkStateLook {
    public static func symbol(_ state: String) -> String {
        switch state {
        case "spotted": return "eye.circle"
        case "open": return "circle"
        case "active": return "circle.lefthalf.filled"
        case "done": return "checkmark.circle.fill"
        case "dropped": return "xmark.circle"
        case "reopened": return "arrow.uturn.backward.circle"
        case "fixed": return "checkmark.seal"
        default: return "questionmark.circle"
        }
    }

    public static func color(_ state: String) -> Color {
        switch state {
        case "spotted": return KitPalette.modified
        case "open": return KitPalette.text
        case "active": return KitPalette.renamed
        case "done": return KitPalette.added
        case "dropped": return KitPalette.faint
        case "reopened": return KitPalette.removed
        case "fixed": return KitHue.care.ink
        default: return KitPalette.dim
        }
    }
}

/// What the rows of the item list draw their names, labels and times with: the sessions of the project, the label looks
/// and the web's time settings, as one value. The list stays a value view, and a row compares this value: the sessions
/// compare by identity first, so a list of rows does not compare every session once per row.
public struct WorkRowLooks: Equatable, Sendable {
    public let world: WorkLabelWorld
    public let time: WorkTimeOptions
    /// The days a state may last before a row's time reads stale (`WorkWebSettings.stateDays`).
    public let stateDays: [String: Int]
    private let book: SessionBook

    public init(world: WorkLabelWorld = .empty, sessions: [WorkSessionValue] = [], time: WorkTimeOptions = .web,
                stateDays: [String: Int] = WorkTimeRules.stateStaleDays) {
        self.world = world
        self.time = time
        self.stateDays = stateDays
        book = SessionBook(sessions)
    }

    /// No sessions, the generated looks and the web's default times: a list drawn before the model read anything.
    public static let plain = WorkRowLooks()

    public var sessions: [WorkSessionValue] { book.sessions }

    /// A worker label ("claude-code 3f4e9da4", a whole session id, "Owner · web", "dana") as a face: the session's
    /// title when the sessions name it, else its harness and short id, never the whole id.
    public func face(_ label: String?) -> WorkSessionFace? {
        guard let label, !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return WorkSessionFace(actor: nil, label: label, sessions: book.sessions)
    }

    /// The maker of a spotted item. The store gives the session's title, else its whole id, else the harness. A whole
    /// id reads as its session (the title, else the harness and the short id) with the harness that spotted it, so a
    /// session the read does not name still never shows as its id.
    public func maker(by: String?, harness: String?) -> WorkSessionFace? {
        guard let face = face(by) else { return nil }
        guard face.kind == .session, face.harness == nil, let id = face.sessionId, let harness, !harness.isEmpty else {
            return face
        }
        return WorkSessionFace(actor: WorkDetailActor(kind: "agent", harness: harness, sessionId: id), label: nil,
                               sessions: book.sessions)
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.world == rhs.world && lhs.time == rhs.time && lhs.stateDays == rhs.stateDays
            && (lhs.book === rhs.book || lhs.book.sessions == rhs.book.sessions)
    }

    private final class SessionBook: Sendable {
        let sessions: [WorkSessionValue]
        init(_ sessions: [WorkSessionValue]) { self.sessions = sessions }
    }
}

/// A read of the list that failed after an earlier read worked: the rows of that read stay on screen, under one line
/// that says so, from when, and why (the web's `readErrorWords` with rows kept).
public struct WorkStaleRead: Equatable, Sendable {
    public let reason: String
    /// When the rows on screen were read; nil when the screen does not know.
    public let readAt: Date?

    public init(reason: String, readAt: Date?) {
        self.reason = reason
        self.readAt = readAt
    }

    /// "The items could not be read again; this is from Dec 15, 22:18.", and the reason as a sentence of its own.
    public func words(now: Date = Date(), calendar: Calendar = .work) -> (lead: String, detail: String?) {
        let since = readAt.map {
            WorkDateWords.text(Self.iso.string(from: $0), style: "dayTime", now: now, calendar: calendar)
        } ?? "the last read"
        return ("The items could not be read again; this is from \(since).", Self.sentence(reason))
    }

    /// The first line of a reason as a sentence: a leading "Not read: " goes, the first letter is a capital, and it
    /// ends with a stop.
    static func sentence(_ reason: String) -> String? {
        var text = (reason.components(separatedBy: .newlines).first ?? reason).trimmingCharacters(in: .whitespaces)
        if let lead = text.range(of: #"^Not \w+: "#, options: .regularExpression) { text.removeSubrange(lead) }
        guard let first = text.first else { return nil }
        text = first.uppercased() + text.dropFirst()
        if let last = text.last, !".!?".contains(last) { text += "." }
        return text
    }

    private static let iso = ISO8601DateFormatter()
}

/// One line of an item row: the title with its marks at the leading edge, the row's other facts at the trailing edge.
/// The facts take what the title leaves, and at most `factsShare` of the line when the title needs more; there
/// they give way by their own parts (the snoozed words, then the model, then the short id), down to the least each
/// keeps. The title wraps instead of losing words to them.
struct WorkRowLine: Layout {
    var spacing: CGFloat = 8
    static let factsShare: CGFloat = 0.4

    struct Cache {
        var leadIdeal: CGFloat
        var trailIdeal: CGFloat
        var trailLeast: CGFloat
    }

    func makeCache(subviews: Subviews) -> Cache {
        guard subviews.count == 2 else { return Cache(leadIdeal: 0, trailIdeal: 0, trailLeast: 0) }
        return Cache(leadIdeal: subviews[0].sizeThatFits(.unspecified).width,
                     trailIdeal: subviews[1].sizeThatFits(.unspecified).width,
                     trailLeast: subviews[1].sizeThatFits(ProposedViewSize(width: 0, height: nil)).width)
    }

    /// The widths of the title part and the facts part on a line of `available` points.
    static func widths(available: CGFloat, leadIdeal: CGFloat, trailIdeal: CGFloat, trailLeast: CGFloat,
                       spacing: CGFloat) -> (lead: CGFloat, trail: CGFloat) {
        guard trailIdeal > 0 else { return (max(0, available), 0) }
        let room = max(0, available - spacing)
        if leadIdeal + trailIdeal <= room { return (leadIdeal, trailIdeal) }
        // The facts never take more than the room: on a line narrower than their least they get all of it and cut
        // their own parts, and never run over the title's edge.
        let trail = min(trailIdeal, room, max(trailLeast, room - leadIdeal, room * factsShare))
        return (max(0, room - trail), trail)
    }

    private func split(_ width: CGFloat, _ cache: Cache) -> (lead: CGFloat, trail: CGFloat) {
        Self.widths(available: width, leadIdeal: cache.leadIdeal, trailIdeal: cache.trailIdeal,
                    trailLeast: cache.trailLeast, spacing: spacing)
    }

    private func idealWidth(_ cache: Cache) -> CGFloat {
        cache.trailIdeal > 0 ? cache.leadIdeal + spacing + cache.trailIdeal : cache.leadIdeal
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
        guard subviews.count == 2 else { return .zero }
        let proposed = proposal.width ?? idealWidth(cache)
        let width = proposed.isFinite ? proposed : idealWidth(cache)
        let parts = split(width, cache)
        let lead = subviews[0].sizeThatFits(ProposedViewSize(width: parts.lead, height: nil))
        let trail = subviews[1].sizeThatFits(ProposedViewSize(width: parts.trail, height: nil))
        return CGSize(width: proposed, height: max(lead.height, trail.height))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) {
        guard subviews.count == 2 else { return }
        let parts = split(bounds.width, cache)
        subviews[0].place(at: CGPoint(x: bounds.minX, y: bounds.midY), anchor: .leading,
                          proposal: ProposedViewSize(width: parts.lead, height: nil))
        subviews[1].place(at: CGPoint(x: bounds.maxX, y: bounds.midY), anchor: .trailing,
                          proposal: ProposedViewSize(width: parts.trail, height: nil))
    }
}

/// Takes the room it is offered up to its whole width, and never less than `floor` (or its whole width when that is
/// less), so a name in a squeezed row keeps a part that can be read.
struct WorkKeepAtLeast: Layout {
    let floor: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let view = subviews.first else { return .zero }
        let ideal = view.sizeThatFits(.unspecified)
        let offered = proposal.width.map { $0.isFinite ? $0 : ideal.width } ?? ideal.width
        let width = max(min(ideal.width, floor), min(offered, ideal.width))
        return view.sizeThatFits(ProposedViewSize(width: width, height: proposal.height))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(width: bounds.width, height: bounds.height))
    }
}

extension View {
    /// Gives way when its row is short, but keeps `floor` points (or its whole width when that is less).
    func workKeepsAtLeast(_ floor: CGFloat) -> some View {
        WorkKeepAtLeast(floor: floor) { self }
    }
}

/// The Items pane consumes the model's projection; the legacy initializer renders the same rows.
/// The host owns the find bar and scroll view.
public struct WorkItemsView: View, Equatable {
    let snapshot: WorkSnapshotValue
    let projection: WorkItemsProjection?
    let filter: WorkFilter
    let selection: String?
    /// The rows of a multi-row selection; they look selected like the open row.
    let chosen: Set<String>
    let pending: Set<String>
    let indexLoading: Bool
    let indexFailure: String?
    let select: (String) -> Void
    let toggleExpansion: ((String, Bool) -> Void)?
    let showMore: () -> Void
    let clearFilters: () -> Void
    let retryIndex: () -> Void
    let perform: @MainActor (WorkScreenAction) -> Task<Bool, Never>
    @State private var expanded: Set<String>
    @State private var compact = false
    @State private var localFolded: Set<String> = []
    private var foldedSections: Binding<Set<String>>?
    /// The reason and proof drafts. A host that also shows the inspector gives the store both share.
    @State private var localDrafts: WorkItemInspectorDrafts
    private let drafts: WorkItemInspectorDrafts?
    @ObservedObject private var outlinePreferences: WorkOutlinePreferences
    /// A plan-tree drag in progress gives the rows their drop targets.
    @ObservedObject private var outlineDrag = WorkOutlineDrag.shared
    private let foundElsewhere: WorkItemDetail?
    private let openElsewhere: (String) -> Void
    /// The sessions, label looks and time settings the rows draw with.
    private let looks: WorkRowLooks
    /// A read of the list that failed after an earlier one: the rows stay, under one line that says so.
    private let staleRead: WorkStaleRead?
    private let retryRead: (() -> Void)?

    /// Reason actions clear their draft only when `perform` acknowledges the write.
    public init(snapshot: WorkSnapshotValue, pending: Set<String>, expandAll: Bool = false,
                foldedSections: Binding<Set<String>>? = nil, drafts: WorkItemInspectorDrafts? = nil,
                outlinePreferences: WorkOutlinePreferences? = nil,
                perform: @escaping @MainActor (WorkScreenAction) async -> Bool) {
        self.snapshot = snapshot; self.pending = pending
        _outlinePreferences = ObservedObject(wrappedValue: outlinePreferences ?? .shared)
        self.perform = { action in Task { await perform(action) } }
        projection = nil; filter = .default; selection = nil; chosen = []
        foundElsewhere = nil; openElsewhere = { _ in }
        looks = .plain; staleRead = nil; retryRead = nil
        indexLoading = false; indexFailure = nil
        select = { _ in }; toggleExpansion = nil; showMore = {}; clearFilters = {}; retryIndex = {}
        self.foldedSections = foldedSections
        self.drafts = drafts
        _localDrafts = State(initialValue: drafts ?? WorkItemInspectorDrafts())
        _expanded = State(initialValue: expandAll ? Set(snapshot.containers.map(\.ref)) : [])
    }

    public init(snapshot: WorkSnapshotValue, projection: WorkItemsProjection, filter: WorkFilter,
                selection: String?, chosen: Set<String> = [], pending: Set<String>, indexLoading: Bool = false,
                indexFailure: String? = nil,
                foldedSections: Binding<Set<String>>? = nil, drafts: WorkItemInspectorDrafts? = nil,
                outlinePreferences: WorkOutlinePreferences? = nil,
                foundElsewhere: WorkItemDetail? = nil, openElsewhere: @escaping (String) -> Void = { _ in },
                select: @escaping (String) -> Void, toggleExpansion: @escaping (String, Bool) -> Void,
                showMore: @escaping () -> Void, clearFilters: @escaping () -> Void,
                retryIndex: @escaping () -> Void, looks: WorkRowLooks = .plain, staleRead: WorkStaleRead? = nil,
                retryRead: (() -> Void)? = nil, perform: @escaping @MainActor (WorkScreenAction) async -> Bool) {
        self.snapshot = snapshot; self.projection = projection; self.filter = filter
        self.foundElsewhere = foundElsewhere; self.openElsewhere = openElsewhere
        _outlinePreferences = ObservedObject(wrappedValue: outlinePreferences ?? .shared)
        self.selection = selection; self.chosen = chosen; self.pending = pending
        self.indexLoading = indexLoading; self.indexFailure = indexFailure
        self.select = select; self.toggleExpansion = toggleExpansion; self.showMore = showMore
        self.clearFilters = clearFilters; self.retryIndex = retryIndex
        self.looks = looks; self.staleRead = staleRead; self.retryRead = retryRead
        self.perform = { action in Task { await perform(action) } }
        self.foldedSections = foldedSections
        self.drafts = drafts
        _localDrafts = State(initialValue: drafts ?? WorkItemInspectorDrafts())
        _expanded = State(initialValue: [])
    }

    private var items: WorkItemsProjection {
        projection ?? WorkItemsProjection(snapshot: snapshot, expanded: expanded)
    }

    /// What the list shows, without its callbacks: a host that redraws for something else (the item's detail arriving,
    /// a notice) skips this body with `.equatable()`.
    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.snapshot == rhs.snapshot && lhs.projection == rhs.projection && lhs.filter == rhs.filter
            && lhs.selection == rhs.selection && lhs.chosen == rhs.chosen && lhs.pending == rhs.pending
            && lhs.indexLoading == rhs.indexLoading
            && lhs.indexFailure == rhs.indexFailure && lhs.foundElsewhere == rhs.foundElsewhere
            && lhs.foldedSections?.wrappedValue == rhs.foldedSections?.wrappedValue && lhs.drafts === rhs.drafts
            && lhs.outlinePreferences === rhs.outlinePreferences && lhs.looks == rhs.looks
            && lhs.staleRead == rhs.staleRead
    }

    /// The scroll ID of a section's header, so a count elsewhere (the hub's title bar) can bring that section into view.
    public static func sectionID(_ title: String) -> String { "work.section." + title }
    public static let outlineTitle = "Plan tree"
    public static let containersTitle = "Handoffs and epics"
    public static let spottedTitle = "Spotted"
    public static let reopenedTitle = "Reopened, nobody working"
    public static let awaitingTitle = "Waits for your confirm"
    public static let otherTitle = "Other matching items"
    public static let archiveTitle = "Done and dropped"

    /// False while the state filter leaves out every open state: then the three open sections are not on screen.
    public static func showsOpenSections(_ filter: WorkFilter) -> Bool {
        filter.states.isEmpty || !filter.states.isDisjoint(with: [.open, .fixed, .spotted, .reopened])
    }

    /// The section that shows a row, so a selection that arrives by the keyboard or a route can open a folded one.
    public static func sectionTitle(of ref: String, in items: WorkItemsProjection) -> String? {
        if items.outline.contains(where: { $0.ref == ref }) { return outlineTitle }
        if items.containers.contains(where: { $0.ref == ref || $0.members.contains { $0.ref == ref } }) { return containersTitle }
        if items.awaitingConfirm.contains(where: { $0.ref == ref }) { return awaitingTitle }
        if items.spotted.contains(where: { $0.ref == ref }) { return spottedTitle }
        if items.reopened.contains(where: { $0.ref == ref }) { return reopenedTitle }
        if items.other.contains(where: { $0.ref == ref }) { return otherTitle }
        if items.archive.contains(where: { $0.ref == ref }) { return archiveTitle }
        return nil
    }

    public var body: some View {
        let _ = RenderProbe.hit("work.items.body")
        let items = items
        VStack(alignment: .leading, spacing: 12) {
            // A read that failed after an earlier one keeps its rows: one line over them says so, from when and why.
            if let staleRead { staleLine(staleRead) }
            VStack(alignment: .leading, spacing: 22) {
                if filter.isActive && items.isEmpty && !indexLoading && indexFailure == nil && items.outlineFailure == nil {
                    // A ref names one item in the whole store, so the empty list of this project says where it is.
                    if let found = foundElsewhere, let home = found.item.project {
                        EmptyState(symbol: "arrow.turn.up.right", text: Self.foundElsewhereWords(found.item, home: home), detail: found.item.id,
                                   actionTitle: "Open it in \(home)", action: { openElsewhere(found.item.id) },
                                   secondary: .init("Clear filters", symbol: "xmark", perform: clearFilters))
                            .accessibilityIdentifier("work-found-elsewhere")
                    } else {
                        EmptyState(symbol: "magnifyingglass", text: "No item matches", detail: filter.text,
                                   actionTitle: "Clear filters", action: clearFilters)
                            .accessibilityIdentifier("work-clear-empty-filters")
                    }
                } else {
                    // A match in this project's text does not stand for the item the full ref names, which is elsewhere.
                    if let found = foundElsewhere, let home = found.item.project {
                        InfoStrip(Self.foundElsewhereWords(found.item, home: home), symbol: "arrow.turn.up.right",
                                  action: { openElsewhere(found.item.id) }, actionTooltip: "Open it in \(home)")
                            .accessibilityIdentifier("work-found-elsewhere")
                    }
                    sections(items)
                }
            }
            .overlay(alignment: .topTrailing) { listOptions(hasOutline: items.hasOutline) }
        }
        .accessibilityIdentifier("work-items")
        .environment(\.compactWorkRows, compact)
        // A list with an inspector beside it keeps the verbs there; a list without one (a preview) keeps them on rows.
        .environment(\.workRowActions, projection == nil || outlinePreferences.actionsOnRows)
        .environment(\.oneLineWorkRows, projection != nil && outlinePreferences.oneLineRows)
        .onGeometryChange(for: Bool.self) { $0.size.width < 510 } action: { compact = $0 }
    }

    /// The line over rows that a failed read kept: what failed, from when the rows are, why, and Try again.
    private func staleLine(_ stale: WorkStaleRead) -> some View {
        let words = stale.words()
        var report = FailureReport.unexpected(stale.reason, outcome: words.lead, action: "Read the work items",
                                              app: .launch)
        report.headline = words.lead
        report.summary = words.detail
        return FailureInline(report, form: .compact, identifier: "work-list-stale",
                             retry: retryRead.map { retry in { @MainActor in retry() } })
    }

    /// "“Repair the export” is in Orchard": the item by its title; the ref it was found by is the detail under it.
    static func foundElsewhereWords(_ item: WorkItemDetail.Item, home: String) -> String {
        let title = item.title.trimmingCharacters(in: .whitespacesAndNewlines)
        return title.isEmpty ? "\(item.id) is in \(home)" : "\u{201C}\(title)\u{201D} is in \(home)"
    }

    /// An epic with a place in the plan tree shows there, so the empty text names only what is missing.
    static func noContainersText(_ snapshot: WorkSnapshotValue, hasOutline: Bool) -> String {
        hasOutline && snapshot.containers.contains { $0.type != "handoff" }
            ? "No open handoff in \(snapshot.project). Its epics are in the plan tree."
            : "No open handoff or epic in \(snapshot.project)"
    }

    @ViewBuilder
    private func sections(_ items: WorkItemsProjection) -> some View {
        let handoffs = HandoffChoices(snapshot.openHandoffs)
        if Self.showsOpenSections(filter) {
            if items.hasOutline || items.outlineFailure != nil { outline(items, handoffs: handoffs) }
            section(Self.containersTitle, count: items.containers.count,
                    empty: Self.noContainersText(snapshot, hasOutline: items.hasOutline)) {
                ForEach(items.containers) { container in
                    // A container redraws for its own rows only: its own ref, and its tasks while they are shown.
                    let shown = Set(container.isExpanded ? container.members.map(\.ref) : []).union([container.ref])
                    ContainerRow(container: container, filtered: filter.isActive, showsRef: showsRef,
                                 handoffs: handoffs, marks: items.marks(for: shown), pending: pending.intersection(shown),
                                 selection: selection.flatMap { shown.contains($0) ? $0 : nil },
                                 chosen: chosen.intersection(shown),
                                 selectable: projection != nil, drafts: drafts ?? localDrafts, select: select,
                                 toggle: { open in
                                     if let toggleExpansion { toggleExpansion(container.ref, open) }
                                     else if open { expanded.insert(container.ref) }
                                     else { expanded.remove(container.ref) }
                                 }, perform: perform, looks: looks)
                        .equatable()
                }
            }
            if !items.awaitingConfirm.isEmpty || filter.states == [.fixed] {
                section(Self.awaitingTitle, count: items.awaitingConfirm.count, empty: "Nothing waits for your confirm") {
                    if items.awaitingConfirm.count > 1 {
                        let refs = items.awaitingConfirm.map(\.ref)
                        KitButton("Confirm \(refs.count) shown", symbol: "checkmark.seal.fill", kind: .ghost, size: .small,
                                  tooltip: "Confirm every item this section shows, in one step") {
                            _ = perform(.confirm(refs: refs))
                        }
                        .disabled(!pending.isDisjoint(with: refs))
                        .accessibilityIdentifier("work-confirm-shown")
                    }
                    ForEach(items.awaitingConfirm) { triage($0, accept: false, handoffs: handoffs) }
                }
            }
            section(Self.spottedTitle, count: items.spotted.count, empty: "Nothing spotted waits for a look") {
                ForEach(items.spottedGroups) { group in
                    Text(Plural.count(group.rows.count, WorkWords.type(group.type).lowercased()))
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(KitPalette.dim)
                        .padding(.top, 4)
                    ForEach(group.rows) { triage($0, accept: true, handoffs: handoffs) }
                }
            }
            section(Self.reopenedTitle, count: items.reopened.count,
                    empty: "No reopened item waits for a worker") {
                ForEach(items.reopened) { triage($0, accept: false, handoffs: handoffs) }
            }
        }
        if !items.other.isEmpty {
            section(Self.otherTitle, count: items.other.count, empty: "") {
                ForEach(items.other) { row($0, choices: handoffs.forRow($0)) }
            }
        }
        if filter.requiresIndex {
            disclosure(Self.archiveTitle, count: items.archiveCount) {
                LazyVStack(alignment: .leading, spacing: 8) {
                    if indexLoading {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("Reading done and dropped items").font(.system(size: 12))
                                .foregroundStyle(KitPalette.dim)
                        }
                        .accessibilityIdentifier("work-index-loading")
                    }
                    if let indexFailure {
                        FailureInline(.unexpected(indexFailure, outcome: "Could not read done and dropped items",
                                                  action: "Read the project items"), form: .compact) { retryIndex() }
                            .accessibilityIdentifier("work-index-failure")
                    }
                    if items.archive.isEmpty && !indexLoading && indexFailure == nil {
                        Text("No match in Done and dropped").font(.system(size: 12)).foregroundStyle(KitPalette.faint)
                    }
                    ForEach(items.archive) { row($0, archive: true) }
                    if items.hasMoreArchive {
                        Button("Show 200 more", action: showMore)
                            .buttonStyle(.genHoverPlain())
                            .accessibilityIdentifier("work-show-more-archive")
                    }
                }
            }
        }
    }

    /// The open row, or a row of a multi-row selection.
    private func isSelected(_ ref: String) -> Bool { selection == ref || chosen.contains(ref) }

    /// A row shows its ID only while the reader searches by words, where a match can be the ID itself. At other
    /// times the ID is in the row's context menu and in the item details.
    private var showsRef: Bool { !filter.text.trimmingCharacters(in: .whitespaces).isEmpty }

    private func row(_ value: WorkRowValue, archive: Bool = false, choices: [HandoffChoice] = []) -> some View {
        ItemRow(value: value, detail: nil, summary: nil, accept: value.state == "spotted", archive: archive,
                showActions: true, showsRef: showsRef, choices: choices, pending: pending.contains(value.ref),
                selected: isSelected(value.ref), selectable: projection != nil, drafts: drafts ?? localDrafts,
                select: select, perform: perform, marks: marks(for: value), looks: looks).equatable()
    }

    /// A row's marks from the projection; a list without one (a preview) has the row's own outside blockers.
    private func marks(for value: WorkRowValue) -> WorkRowMarks {
        if let projection { return projection.marks(for: value.ref) }
        let outside = value.outsideBlockers ?? 0
        return WorkRowMarks(blocks: outside > 0 ? WorkRowBlocks(inside: 0, outside: outside) : nil,
                            snoozedUntil: snapshot.snoozed[value.ref])
    }

    private func triage(_ value: WorkTriageValue, accept: Bool, handoffs: HandoffChoices) -> some View {
        let row = WorkRowValue(ref: value.ref, state: value.state, type: value.type,
                               severity: value.severity, worker: value.worker, title: value.title,
                               pairings: value.pairings, origin: value.origin)
        return ItemRow(value: row,
                detail: [value.userSees, value.why, value.where].compactMap { $0 }.joined(separator: " · "), summary: nil,
                accept: accept, archive: false, showActions: true, showsRef: showsRef, choices: handoffs.forRow(row),
                pending: pending.contains(value.ref),
                selected: isSelected(value.ref), selectable: projection != nil, drafts: drafts ?? localDrafts,
                select: select, perform: perform, spotter: value.spotter, marks: marks(for: row),
                looks: looks).equatable()
    }

    @ViewBuilder
    private func section<Content: View>(_ title: String, count: Int, empty: String,
                                        @ViewBuilder content: () -> Content) -> some View {
        disclosure(title, count: count) {
            if count == 0 {
                Text(filter.isActive ? "No match in \(title)" : empty)
                    .font(.system(size: 12)).foregroundStyle(KitPalette.faint)
            } else {
                // Lazy: a section of 169 rows built every row's controls up front, and every wheel event hit-tested
                // and laid them all out. A routed or keyboard-selected row far below the fold still scrolls to its place
                // by its ForEach ID, which a lazy stack knows before the row is built.
                LazyVStack(alignment: .leading, spacing: 4) { content() }
            }
        }
    }

    /// The plan tree on every level: each parent with the open and total counts of everything below it.
    private func outline(_ items: WorkItemsProjection, handoffs: HandoffChoices) -> some View {
        disclosure(Self.outlineTitle, count: items.outlineCount) {
            LazyVStack(alignment: .leading, spacing: 4) {
                if let failure = items.outlineFailure {
                    FailureInline(.unexpected(failure, outcome: "Could not read the plan tree",
                                              action: "Read the plan tree"),
                                  form: .compact, identifier: "work-outline-failure")
                }
                if items.outline.isEmpty && items.hasOutline {
                    Text("No match in \(Self.outlineTitle)").font(.system(size: 12)).foregroundStyle(KitPalette.faint)
                }
                ForEach(items.outline) { row in
                    OutlineRowView(row: row, showsRef: showsRef, choices: handoffs.forRow(row.node.row),
                                   marks: items.marks(for: row.ref),
                                   pending: pending.contains(row.ref), selected: isSelected(row.ref),
                                   selectable: projection != nil,
                                   dragToMove: outlinePreferences.dragToMove && projection != nil,
                                   dropping: outlineDrag.ref != nil,
                                   drafts: drafts ?? localDrafts, select: select,
                                   toggle: { open in toggleExpansion?(row.id, open) },
                                   beginDrag: { outlineDrag.begin($0); return outlineDrag.provider() }, perform: perform,
                                   looks: looks)
                        .equatable()
                }
                if items.outlineDepthCut {
                    Text("Items more than \(WorkOutlineValue.depthLimit) levels deep are not shown here. Open the row above them.")
                        .font(.system(size: 11)).foregroundStyle(KitPalette.faint)
                }
                if items.outlineTruncated {
                    Text("The plan tree is longer than one read of the service. Find narrows it.")
                        .font(.system(size: 11)).foregroundStyle(KitPalette.faint)
                }
            }
            .modifier(WorkOutlineRestingDropTarget(active: outlinePreferences.dragToMove && projection != nil))
        }
    }

    /// The list's settings, at the top of the list they change: the verbs on every row, and the plan tree's when the
    /// project has one.
    private func listOptions(hasOutline: Bool) -> some View {
        let preferences = outlinePreferences
        return MenuButton(items: {
            var items: [MenuButtonItem] = []
            if projection != nil {
                items.append(.action("Show each item on one line", checked: preferences.oneLineRows,
                                     identifier: "work-one-line-rows") { preferences.oneLineRows.toggle() })
                items.append(.action("Show Finish and Drop under every row", checked: preferences.actionsOnRows,
                                     identifier: "work-row-actions") { preferences.actionsOnRows.toggle() })
                items.append(.action("S, A, ⇧D, T and M act on the selected item", checked: preferences.verbKeys,
                                     identifier: "work-verb-keys") { preferences.verbKeys.toggle() })
                items.append(.action("Show empty sections in item details", checked: preferences.showsEmptySections,
                                     identifier: "work-empty-sections") { preferences.showsEmptySections.toggle() })
            }
            if hasOutline {
                items.append(.submenu("Plan tree levels open at first", [1, 2, 3, 0].map { levels in
                    MenuButtonItem.action(levels == 0 ? "Every level" : Plural.count(levels, "level"),
                                          checked: preferences.openLevels == levels,
                                          identifier: "work-outline-open-\(levels)") { preferences.openLevels = levels }
                }))
                items.append(.action("Drag a plan-tree row onto another row to move it", checked: preferences.dragToMove,
                                     identifier: "work-outline-drag") { preferences.dragToMove.toggle() })
            }
            return items
        }) {
            Image(systemName: "ellipsis.circle").font(.system(size: 12)).foregroundStyle(KitPalette.dim)
        }
        .instantTooltip("List options")
        .accessibilityLabel("List options")
        .accessibilityIdentifier("work-outline-options")
        .opacity(projection != nil || hasOutline ? 1 : 0)
        .disabled(projection == nil && !hasOutline)
    }

    /// Every section folds, and its header carries the scroll ID a count elsewhere jumps to.
    private func disclosure<Content: View>(_ title: String, count: Int,
                                           @ViewBuilder content: () -> Content) -> some View {
        let folded = foldedSections ?? $localFolded
        let isExpanded = Binding(get: { !folded.wrappedValue.contains(title) }, set: { show in
            if show { folded.wrappedValue.remove(title) } else { folded.wrappedValue.insert(title) }
        })
        return GenDisclosure(isExpanded: isExpanded, identifier: Self.sectionID(title), accessibilityTitle: title) {
            content()
        } label: {
            Text(title).font(.system(size: 13, weight: .semibold))
            CountBadge(count, tooltip: Plural.count(count, "item"))
        }
        .id(Self.sectionID(title))
    }

    private struct HandoffChoice: Equatable {
        let ref: String
        let title: String
    }

    /// The handoffs a row can join, computed once for the list: a row compares its own choices, never the snapshot.
    private struct HandoffChoices: Equatable {
        let choices: [HandoffChoice]
        let memberships: [String: Set<String>]

        init(_ handoffs: [WorkContainerValue]) {
            choices = handoffs.map { HandoffChoice(ref: $0.ref, title: $0.title) }
            var memberships: [String: Set<String>] = [:]
            for handoff in handoffs {
                for member in handoff.members { memberships[member.ref, default: []].insert(handoff.ref) }
            }
            self.memberships = memberships
        }

        func forRow(_ row: WorkRowValue) -> [HandoffChoice] {
            guard row.type != "handoff", row.state != "done", row.state != "dropped" else { return [] }
            guard let parents = memberships[row.ref] else { return choices }
            return choices.filter { !parents.contains($0.ref) }
        }
    }

    private struct ContainerRow: View, Equatable {
        let container: WorkItemsProjection.Container
        let filtered: Bool
        let showsRef: Bool
        let handoffs: HandoffChoices
        /// The marks of this container's rows that have one.
        let marks: [String: WorkRowMarks]
        let pending: Set<String>
        let selection: String?
        /// The rows of a multi-row selection among this container's.
        let chosen: Set<String>
        let selectable: Bool
        let drafts: WorkItemInspectorDrafts
        let select: (String) -> Void
        let toggle: (Bool) -> Void

        private func isSelected(_ ref: String) -> Bool { selection == ref || chosen.contains(ref) }
        let perform: @MainActor (WorkScreenAction) -> Task<Bool, Never>
        let looks: WorkRowLooks

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.container == rhs.container && lhs.filtered == rhs.filtered && lhs.showsRef == rhs.showsRef
                && lhs.handoffs == rhs.handoffs && lhs.marks == rhs.marks && lhs.pending == rhs.pending
                && lhs.selection == rhs.selection
                && lhs.chosen == rhs.chosen && lhs.selectable == rhs.selectable && lhs.drafts === rhs.drafts
                && lhs.looks == rhs.looks
        }

        var body: some View {
            let _ = RenderProbe.hit("work.container.body")
            let value = container.value
            let summary = filtered ? "\(container.matchingCount) of \(value.total) tasks match" : value.progressLabel
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .top, spacing: 0) {
                    // The disclosure and selection are sibling controls, never a button inside a button.
                    GenDisclosure(isExpanded: Binding(get: { container.isExpanded }, set: toggle),
                                  identifier: "work-container-\(value.ref)", accessibilityTitle: value.title) {
                        EmptyView()
                    } label: { EmptyView() }
                    .frame(width: 24)
                    // The container's own pairing is part of this row, so it stays in reach while the tasks are folded.
                    ItemRow(value: WorkRowValue(ref: value.ref, state: value.state, type: value.type,
                                                title: value.title, pairings: value.pairings),
                            detail: nil, summary: summary, accept: false, archive: false, showActions: false,
                            showsRef: showsRef, choices: [], pending: pending.contains(value.ref),
                            selected: isSelected(value.ref),
                            selectable: selectable, drafts: drafts, select: select, perform: perform,
                            marks: marks[value.ref] ?? .init(), looks: looks).equatable()
                }
                if container.isExpanded {
                    VStack(alignment: .leading, spacing: 2) {
                        if value.members.isEmpty {
                            Text("No tasks in this \(value.type == "epic" ? "epic" : "handoff")")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        ForEach(container.members) { member in
                            ItemRow(value: member, detail: nil, summary: nil, accept: member.state == "spotted",
                                    archive: false, showActions: true, showsRef: showsRef,
                                    choices: handoffs.forRow(member), pending: pending.contains(member.ref),
                                    selected: isSelected(member.ref), selectable: selectable,
                                    drafts: drafts, select: select, perform: perform,
                                    marks: marks[member.ref] ?? .init(), looks: looks).equatable()
                        }
                    }
                    .padding(.leading, 24)
                    .transition(.genReveal)
                }
            }
            .clipShape(Rectangle().inset(by: -3))
            .liveRow(selected: isSelected(value.ref) || container.isExpanded)
        }
    }

    /// A plan-tree row: indented by its depth, with its own disclosure and the open count of everything below it. With
    /// the drag setting on, a row dropped onto another one moves below it.
    private struct OutlineRowView: View, Equatable {
        let row: WorkItemsProjection.OutlineRow
        let showsRef: Bool
        let choices: [HandoffChoice]
        let marks: WorkRowMarks
        let pending: Bool
        let selected: Bool
        let selectable: Bool
        let dragToMove: Bool
        /// A plan-tree drag runs, so the row is a drop target.
        let dropping: Bool
        let drafts: WorkItemInspectorDrafts
        let select: (String) -> Void
        let toggle: (Bool) -> Void
        /// Starts a plan-tree drag; the parent owns the drag state, so the row does not observe it.
        let beginDrag: (String) -> NSItemProvider
        let perform: @MainActor (WorkScreenAction) -> Task<Bool, Never>
        let looks: WorkRowLooks
        @State private var targeted = false

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.row == rhs.row && lhs.showsRef == rhs.showsRef && lhs.choices == rhs.choices && lhs.marks == rhs.marks
                && lhs.pending == rhs.pending && lhs.selected == rhs.selected && lhs.selectable == rhs.selectable
                && lhs.dragToMove == rhs.dragToMove && lhs.dropping == rhs.dropping && lhs.drafts === rhs.drafts
                && lhs.looks == rhs.looks
        }

        var body: some View {
            let _ = RenderProbe.hit("work.outline.row.body")
            let node = row.node
            let rollup = node.rollup
            let content = HStack(alignment: .top, spacing: 0) {
                // Deep rows stop moving right, so a long chain keeps its titles readable.
                Color.clear.frame(width: CGFloat(min(node.depth, 10)) * 16, height: 1)
                if row.isExpandable {
                    // The disclosure and selection are sibling controls, never a button inside a button.
                    GenDisclosure(isExpanded: Binding(get: { row.isExpanded }, set: toggle),
                                  identifier: "work-outline-\(node.key)", accessibilityTitle: node.title) {
                        EmptyView()
                    } label: { EmptyView() }
                    .frame(width: 24)
                } else {
                    Color.clear.frame(width: 24, height: 1)
                }
                // A parent carries its counts, not the actions of a task, like a container row.
                ItemRow(value: node.row, detail: nil,
                        summary: rollup.total > 0 ? "\(rollup.open) of \(rollup.total) open" : nil,
                        accept: node.state == "spotted", archive: false,
                        showActions: node.children == 0 && !["epic", "handoff"].contains(node.type), showsRef: showsRef,
                        choices: choices, pending: pending, selected: selected, selectable: selectable,
                        drafts: drafts, select: select, perform: perform, marks: marks, looks: looks).equatable()
            }
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(Color.accentColor, lineWidth: targeted ? 2 : 0))
            .liveRow(selected: selected)
            if dragToMove {
                content
                    .onDrag {
                        beginDrag(node.ref)
                    }
                    // The drop target comes only while a plan-tree drag runs, as an overlay, so the row keeps its
                    // identity (and its drag) when it comes and goes.
                    .overlay {
                        if dropping {
                            Color.clear.contentShape(Rectangle())
                                .onDrop(of: [.utf8PlainText, .plainText],
                                        delegate: WorkOutlineDropDelegate(target: node, targeted: $targeted) { ref in
                                            _ = perform(.move(ref: ref, parent: .under(node.ref)))
                                        })
                        }
                    }
            } else {
                content
            }
        }
    }

    private struct ItemRow: View, Equatable {
        @Environment(\.compactWorkRows) private var compact
        @Environment(\.oneLineWorkRows) private var oneLine
        @Environment(\.workRowActions) private var rowActions
        @Environment(\.workSelectionReveal) private var reveal
        let value: WorkRowValue
        let detail: String?
        let summary: String?
        let accept: Bool
        let archive: Bool
        let showActions: Bool
        let showsRef: Bool
        let choices: [HandoffChoice]
        let pending: Bool
        let selected: Bool
        let selectable: Bool
        let drafts: WorkItemInspectorDrafts
        let select: (String) -> Void
        let perform: @MainActor (WorkScreenAction) -> Task<Bool, Never>
        /// A triage row's maker and age, at the row's end.
        var spotter: WorkRowOrigin?
        /// What blocks it and until when it is snoozed.
        var marks = WorkRowMarks()
        /// The sessions, label looks and time settings of the list.
        var looks = WorkRowLooks.plain

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.value == rhs.value && lhs.detail == rhs.detail && lhs.summary == rhs.summary && lhs.spotter == rhs.spotter
                && lhs.marks == rhs.marks && lhs.looks == rhs.looks
                && lhs.accept == rhs.accept && lhs.archive == rhs.archive && lhs.showActions == rhs.showActions
                && lhs.showsRef == rhs.showsRef && lhs.choices == rhs.choices && lhs.pending == rhs.pending
                && lhs.selected == rhs.selected && lhs.selectable == rhs.selectable && lhs.drafts === rhs.drafts
        }

        var body: some View {
            let _ = RenderProbe.hit("work.row.body")
            // Read once: a face reads its label by patterns, and the line and VoiceOver both need it.
            let worker = workerFace
            VStack(alignment: .leading, spacing: 2) {
                Group {
                    if selectable {
                        label(worker).rowButton { select(value.ref) }
                            .accessibilityLabel(Text(verbatim: spokenRow(worker)))
                            .accessibilityAddTraits(selected ? .isSelected : [])
                            .accessibilityIdentifier("work-select-\(value.ref)")
                    } else { label(worker) }
                }
                .contextMenu {
                    Button("Copy item ID") { Clipboard.copy(value.ref, what: "Item ID") }
                    if !archive, value.isOpen, summary == nil {
                        Menu(marks.snoozedUntil == nil ? "Snooze until" : "Move the snooze to") {
                            ForEach(WorkSnooze.choices()) { choice in
                                Button(choice.label) { _ = perform(.snooze(ref: value.ref, until: choice.day)) }
                            }
                        }
                        if marks.snoozedUntil != nil {
                            Button("Unsnooze now") { _ = perform(.unsnooze(ref: value.ref)) }
                        }
                    }
                }
                // On one line, only a pairing that needs a look takes more: the inspector holds them all.
                if !archive, let pairings = value.pairings, !pairings.isEmpty,
                   !oneLine || pairings.contains(where: { $0.state != .synced || !$0.enabled }) {
                    WorkPairingActions(ref: value.ref, pairings: pairings, project: value.project,
                                       pending: pending ? [value.ref] : []) { _ = perform($0) }.padding(.leading, 24)
                }
                if let origin = value.origin, !oneLine {
                    WorkOriginLine(origin: origin).padding(.leading, 24)
                }
                if let detail, !detail.isEmpty, !oneLine {
                    Text(detail).font(.system(size: 11)).foregroundStyle(KitPalette.dim).lineLimit(2)
                        .padding(.leading, 24)
                }
                // The actions have their own line under the row: labelled buttons need the room, and they wrap. Beside
                // an inspector they stay there by default, so a row is one line and the list shows twice the items.
                if showActions, rowActions {
                    actions(ref: value.ref, title: value.title, state: value.state, accept: accept)
                        .padding(.leading, 24)
                }
            }
            .padding(.vertical, detail == nil || oneLine ? 0 : 3)
            .background(selected ? Color.accentColor.opacity(0.12) : Color.clear)
            // Only the selected row carries the marker, so a key step can ask whether the row is wholly on screen.
            .background { if selected, let reveal { WorkSelectedRowMarker(ref: value.ref, reveal: reveal) } }
            .accessibilityElement(children: .contain)
            .id(value.ref)
            .liveRow(selected: selected)
        }

        /// A narrow leaf row has no severity and ref columns. Its marks and facts go under the title, or stay on the
        /// title's line when rows are one line. Every other row has them in columns or beside it.
        private var stacked: Bool { compact && selectable && summary == nil }

        @ViewBuilder private func label(_ worker: WorkSessionFace?) -> some View {
            if stacked, oneLine {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    stateGlyph(value.state).frameProbe("work.row.state.\(value.ref)")
                    typeMark
                    // The facts keep the title's line and give way by their parts; the title cuts its tail.
                    WorkRowLine(spacing: 8) {
                        HStack(spacing: 6) {
                            stackedTitle.layoutPriority(1)
                            titleMarks
                        }
                        facts(worker).frameProbe("work.row.facts.\(value.ref)")
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
                .contentShape(Rectangle())
            } else if stacked {
                VStack(alignment: .leading, spacing: 3) {
                    // The state and the type stay before the title on its first line; the title wraps only when it
                    // is long. The marks and the facts take the line under it, when the row has any.
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        stateGlyph(value.state).frameProbe("work.row.state.\(value.ref)")
                        typeMark
                        stackedTitle.frame(maxWidth: .infinity, alignment: .leading)
                    }
                    if hasMarksOrFacts(worker) {
                        HStack(spacing: 6) {
                            titleMarks
                            Spacer(minLength: 4)
                            facts(worker).frameProbe("work.row.facts.\(value.ref)")
                        }
                    }
                }
                .padding(.vertical, 4).contentShape(Rectangle())
            } else {
                HStack(spacing: 8) {
                    if oneLine {
                        severityColumn
                        Text(verbatim: value.slot ?? value.ref).font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(KitPalette.faint).lineLimit(1).truncationMode(.middle)
                            .frame(width: Self.refWidth, alignment: .leading)
                            .frameProbe("work.row.ref.\(value.ref)")
                        stateGlyph(value.state)
                        if summary != nil { containerMark } else if value.type != "task" { typeMark }
                    } else if summary != nil {
                        containerMark
                    } else {
                        stateGlyph(value.state)
                        typeMark
                    }
                    // The title keeps the room: the facts at the end give way by their parts first. On one line the
                    // title then cuts its tail; else it wraps.
                    WorkRowLine(spacing: 8) {
                        HStack(spacing: 6) {
                            Text(value.title).font(.system(size: summary == nil ? 12 : 12.5,
                                                           weight: summary == nil ? .regular : .medium))
                                .lineLimit(oneLine ? 1 : summary == nil ? 3 : 2)
                                .help(oneLine ? value.title : "")
                                .foregroundStyle(value.isOpen ? KitPalette.text : KitPalette.dim)
                                .layoutPriority(1)
                                .frameProbe("work.row.title.\(value.ref)")
                            titleMarks
                        }
                        facts(worker)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: oneLine ? 28 : 26, alignment: .leading)
                .contentShape(Rectangle())
            }
        }

        /// The title of a narrow leaf row.
        private var stackedTitle: some View {
            Text(verbatim: value.title).font(.system(size: 12)).lineLimit(oneLine ? 1 : 3)
                .help(value.title)
                .frameProbe("work.row.title.\(value.ref)")
        }

        /// The ref's column on a one-line row: a whole "w_ucx2q532" in the mono face.
        static let refWidth: CGFloat = 76

        /// The leading column of a one-line row: the severity's mark, or its room.
        private var severityColumn: some View {
            ZStack {
                if let severity = value.severity, !severity.isEmpty {
                    WorkLabelChip(kind: .severity, value: severity, world: looks.world, compact: true)
                }
            }
            .frame(width: 16)
        }

        private var containerMark: some View {
            Image(systemName: value.type == "epic" ? "square.stack.3d.up" : "tray.full")
                .foregroundStyle(KitPalette.dim)
        }

        /// A name keeps at least this much of a squeezed row, so it is never cut to a letter.
        static let nameFloor: CGFloat = 96

        /// Whether `titleMarks` or `facts` draw anything, so a compact row with neither keeps to one line.
        private func hasMarksOrFacts(_ worker: WorkSessionFace?) -> Bool {
            value.severity?.isEmpty == false || (marks.blocks?.total ?? 0) > 0 || showsRef || marks.snoozedUntil != nil
                || value.due?.isEmpty == false || summary != nil || worker != nil || spotter != nil
                || (oneLine && value.updated?.isEmpty == false)
        }

        /// The row's worker as a session, the owner or a person, by the sessions the model read.
        private var workerFace: WorkSessionFace? { looks.face(value.worker) }

        /// What VoiceOver reads for the row: the title, its type, its state, its severity and who works on it.
        private func spokenRow(_ worker: WorkSessionFace?) -> String {
            [value.title, WorkLabelWords.words(.type, value.type), WorkWords.state(value.state),
             value.severity.map { "\(WorkLabelWords.words(.severity, $0)) severity" },
             worker.map { "worker \($0.spoken)" }, value.origin?.words]
                .compactMap { $0 }.joined(separator: ", ")
        }

        /// The type as a label mark (its glyph in its colour); the words are in its tooltip and for VoiceOver.
        @ViewBuilder private var typeMark: some View {
            if summary == nil || !["epic", "handoff"].contains(value.type) {
                WorkLabelChip(kind: .type, value: value.type, world: looks.world, compact: true)
            }
        }

        /// The marks that belong to the title: its severity, Blocked, the ID while the reader searches by words, and on
        /// one line the source of an item that an integration found.
        @ViewBuilder private var titleMarks: some View {
            // On one line the severity and the ref have their own columns.
            if !oneLine || stacked, let severity = value.severity, !severity.isEmpty {
                WorkLabelChip(kind: .severity, value: severity, world: looks.world, compact: true)
            }
            if let blocks = marks.blocks, blocks.total > 0 {
                Badge("Blocked", color: KitPalette.removed, look: .tone)
                    .instantTooltip(blocks.words)
                    .accessibilityLabel(blocks.words)
                    .accessibilityIdentifier("work-blocked-\(value.ref)")
                    .fixedSize()
            }
            if showsRef, !oneLine || stacked {
                Text(verbatim: value.slot ?? value.ref).font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(KitPalette.faint).lineLimit(1).truncationMode(.middle)
            }
            if oneLine, let origin = value.origin { WorkOriginLine(origin: origin) }
        }

        /// The facts at the row's end. The snoozed words and the summary give way first, then the maker, then the
        /// worker by its parts (the model, then the short id); the due day stays whole.
        private func facts(_ worker: WorkSessionFace?) -> some View {
            HStack(spacing: 8) {
                if let until = marks.snoozedUntil { snoozed(until) }
                if summary == nil, let due = value.due, !due.isEmpty {
                    WorkTimeCell(kind: "due", at: due, state: value.state, options: looks.time, room: .cell,
                                 stateDays: looks.stateDays)
                        .fixedSize()
                        .accessibilityIdentifier("work-due-\(value.ref)")
                }
                if let summary {
                    Text(verbatim: summary).lineLimit(1)
                } else if let worker {
                    WorkSessionName(face: worker, showModel: true)
                        .workKeepsAtLeast(Self.nameFloor)
                        .layoutPriority(2)
                        .accessibilityIdentifier("work-worker-\(value.ref)")
                }
                if let spotter { maker(spotter).layoutPriority(1) }
                if oneLine, summary == nil, spotter == nil, let updated = value.updated, !updated.isEmpty {
                    WorkTimeCell(kind: "updated", at: updated, state: value.state, options: looks.time, room: .cell,
                                 stateDays: looks.stateDays)
                        .fixedSize()
                }
            }
            .font(.system(size: 11))
            .foregroundStyle(KitPalette.dim)
        }

        /// "Snoozed until Dec 20", then "Dec 20", then the moon alone; the exact day and time are in the tooltip.
        private func snoozed(_ until: String) -> some View {
            let now = Date()
            let day = WorkDateWords.text(until, style: "day", now: now, calendar: .work)
            let exact = WorkDateWords.text(until, style: "dayTime", now: now, calendar: .work)
            return ViewThatFits(in: .horizontal) {
                Label { Text(verbatim: "Snoozed until \(day)") } icon: { Image(systemName: "moon.zzz") }
                Label { Text(verbatim: day) } icon: { Image(systemName: "moon.zzz") }
                Image(systemName: "moon.zzz")
            }
            .lineLimit(1)
            .instantTooltip("It comes back to the list on \(exact). Its menu ends the snooze.")
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: "Snoozed until \(exact)"))
            .accessibilityIdentifier("work-snoozed-\(value.ref)")
        }

        /// A spotted item's maker by name (a session by its title, else its harness and short id, never its whole
        /// id) while nobody works on it, and how long ago it was made.
        private func maker(_ origin: WorkRowOrigin) -> some View {
            let face = value.worker == nil ? looks.maker(by: origin.by, harness: origin.harness) : nil
            return HStack(spacing: 4) {
                if let harness = origin.harness, face?.kind != .session {
                    ProviderBadge(provider: harness, size: 13, tooltip: "Spotted in \(Self.harnessWords(harness))")
                }
                if let face { WorkSessionName(face: face).workKeepsAtLeast(Self.nameFloor) }
                if let created = origin.createdTs, !created.isEmpty {
                    WorkTimeCell(kind: "created", at: created, state: value.state, options: looks.time, room: .cell,
                                 stateDays: looks.stateDays)
                        .fixedSize()
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: Self.makerWords(origin, face: face)))
            .accessibilityIdentifier("work-origin-\(value.ref)")
        }

        static func harnessWords(_ harness: String) -> String {
            WorkSessionFace.harnessName(harness) ?? harness
        }

        /// "Spotted by Claude Code, session e5f6a7b8, made Dec 14, 09:30".
        static func makerWords(_ origin: WorkRowOrigin, face: WorkSessionFace?, now: Date = Date()) -> String {
            let who = face.map { "Spotted by \($0.spoken)" } ?? origin.harness.map { "Spotted in \(harnessWords($0))" }
            let when = origin.createdTs.map { "made \(WorkDateWords.text($0, style: "dayTime", now: now, calendar: .work))" }
            return [who, when].compactMap { $0 }.joined(separator: ", ")
        }

        private func stateGlyph(_ state: String) -> some View {
            Image(systemName: WorkStateLook.symbol(state))
                .foregroundStyle(WorkStateLook.color(state))
                .frame(width: 16)
                .instantTooltip(WorkWords.state(state))
                .accessibilityLabel(WorkWords.state(state))
        }

        @ViewBuilder
        private func actions(ref: String, title: String, state: String, accept: Bool) -> some View {
            WrapLayout(spacing: 6) {
                if accept && state == "spotted" {
                    KitButton("Accept", symbol: "checkmark.circle", kind: .ghost, size: .small, tooltip: "Accept as open work") {
                        _ = perform(.accept(ref: ref))
                    }
                    .accessibilityLabel("Accept: it becomes open work")
                    .disabled(pending)
                }
                if ["open", "active", "reopened"].contains(state) {
                    reasonButton(.finish, ref: ref, title: title)
                }
                if ["done", "dropped"].contains(state) {
                    reasonButton(.reopen, ref: ref, title: title)
                }
                if state == "fixed" {
                    KitButton("Confirm", symbol: "checkmark.seal.fill", kind: .ghost, size: .small,
                              tooltip: "It is done: keep the agent's proof") {
                        _ = perform(.confirm(refs: [ref]))
                    }
                    .accessibilityLabel("Confirm: it becomes done with the agent's proof")
                    .disabled(pending)
                    reasonButton(.reject, ref: ref, title: title)
                }
                if state != "dropped" && state != "done" {
                    if !choices.isEmpty {
                        let handoffAction = accept ? "Accept and add to handoff" : "Add to handoff"
                        MenuButton(items: {
                            let byTitle = Dictionary(grouping: choices, by: \.title)
                            return choices.map { handoff in
                                let label = byTitle[handoff.title]?.count == 1 ? handoff.title : "\(handoff.title) (\(handoff.ref))"
                                return .action(label) { _ = perform(.addMember(ref: ref, handoff: handoff.ref)) }
                            }
                        }) {
                            Label(handoffAction, systemImage: "tray.and.arrow.down")
                                .font(.system(size: 11)).padding(.horizontal, 5).frame(minHeight: 22)
                        }
                        .instantTooltip("Add to a handoff as one of its tasks")
                        .accessibilityLabel(Text(verbatim: handoffAction))
                        .accessibilityHint("Choose the handoff")
                        .disabled(pending)
                    }
                    reasonButton(.drop, ref: ref, title: title)
                }
            }
            .overlay(alignment: .trailing) {
                if pending { ProgressView().controlSize(.mini).offset(x: 18).accessibilityLabel("Saving") }
            }
        }

        /// The row and the inspector of one item share a draft, so a refused write and a redrawn row keep the text.
        private func reasonButton(_ kind: WorkReasonButton.Kind, ref: String, title: String) -> some View {
            WorkReasonButton(kind: kind, title: title, busy: pending,
                             identifier: "work.reason.\(kind.purpose).\(ref)",
                             text: drafts.binding(.init(ref: ref, purpose: kind.purpose))) { value in
                await perform(kind.action(ref: ref, text: value)).value
            }
        }
    }
}

struct WorkPairingActions: View {
    let ref: String
    let pairings: [WorkPairingValue]
    let project: String?
    let pending: Set<String>
    let perform: (WorkScreenAction) -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(pairings) { pairing in
                    let look = pairing.look
                    let name = pairing.displayName ?? pairing.connector
                    let key = pairing.remoteKey.isEmpty ? "No remote key yet" : pairing.remoteKey
                    let disabledReason = pairing.enabled ? nil : "Sync is turned off for this connector."
                    HStack(spacing: 5) {
                        Badge(look.label, color: look.color, look: .tone, symbol: look.symbol,
                              tooltip: [look.detail, pairing.note, disabledReason].compactMap { $0 }.joined(separator: "\n"))
                        Text(verbatim: "\(name) · \(key)")
                            .font(.system(size: 11)).lineLimit(1).truncationMode(.middle)
                            .instantTooltip("\(name) · \(key)")
                        if !pairing.enabled {
                            Text("Sync off").font(.caption).foregroundStyle(.secondary)
                        }
                        WorkUnpairButton(name: name, key: key) {
                            perform(.unpair(ref: ref, connector: pairing.connector, project: project))
                        }
                    }
                }
            }
            Spacer(minLength: 0)
            if pairings.contains(where: { $0.enabled && $0.state == .held }) {
                KitButton("Release held changes", symbol: "arrow.triangle.2.circlepath", kind: .ghost, size: .small,
                          tooltip: "Release this item's held changes.") {
                    perform(.sync(ref: ref, project: project))
                }
            }
        }
        .disabled(pending.contains(ref))
    }
}

private extension WorkPairingValue {
    var look: (label: String, symbol: String, color: Color, detail: String) {
        switch state {
        case .synced:
            return ("Synced", "checkmark.circle.fill", KitPalette.added, "The last sync completed.")
        case .pending:
            return ("Pending", "clock", KitPalette.dim, "The pairing is waiting for a push.")
        case .held:
            return ("Held", "pause.circle.fill", KitPalette.renamed, "The local change is waiting for release.")
        case .drift:
            switch driftDirection {
            case .local:
                return ("Local drift", "arrow.triangle.branch", KitPalette.modified, "A field owned by the connector changed here.")
            case .remote:
                return ("Remote drift", "arrow.triangle.branch", KitPalette.modified, "A field owned here changed on the connector.")
            case nil:
                return ("Drift", "arrow.triangle.branch", KitPalette.modified, "The two items differ. The direction was not recorded.")
            }
        case .failed:
            return ("Failed", "exclamationmark.triangle.fill", KitPalette.removed, "The last push failed.")
        }
    }
}

private struct WorkUnpairButton: View {
    let name: String
    let key: String
    let action: () -> Void
    @State private var confirming = false

    var body: some View {
        KitButton("Unpair", symbol: "minus.circle", kind: .ghost, size: .small,
                  tooltip: "Unpair \(name) · \(key). Removes the link and keeps both items.") { confirming = true }
            .accessibilityLabel("Unpair \(name) · \(key). Removes the link and keeps both items.")
            .confirmationDialog("Unpair \(name) · \(key)?", isPresented: $confirming, titleVisibility: .visible) {
                Button("Unpair", role: .destructive, action: action)
                Button("Cancel", role: .cancel) {}
            } message: { Text("Both items remain. Future changes will no longer sync through this link.") }
            .liveRow(selected: confirming)
    }
}

/// A button that asks for a reason or a proof in a popover before it acts. The text lives in the caller's draft
/// store, so a refused write, a dismissed popover and a redrawn row all keep it.
struct WorkReasonButton: View {
    enum Kind: String {
        case finish = "Finish", reopen = "Reopen", drop = "Drop", reject = "Reject…"

        var label: (symbol: String, accessibility: String, prompt: String) {
            switch self {
            case .finish: return ("checkmark.seal", "Finish, with the proof",
                                  "Record what ran, where and on which commit. This finishes the task in every handoff that contains it.")
            case .reopen: return ("arrow.uturn.backward.circle", "Reopen, with what is still wrong",
                                  "What still needs work? The previous worker receives your reason if available.")
            case .drop: return ("xmark.circle", "Drop, with the reason",
                                "Why will this work be dropped? This drops the task in every handoff that contains it.")
            case .reject: return ("hand.thumbsdown", "Reject, with what is still wrong",
                                  "What is not done yet? The agent that fixed it receives your reason, and the item opens again.")
            }
        }

        /// This kind's part of a draft key and of an identifier.
        var purpose: String { self == .reject ? "reject" : rawValue.lowercased() }

        func action(ref: String, text: String) -> WorkScreenAction {
            switch self {
            case .finish: return .finish(ref: ref, proof: text)
            case .reopen: return .reopen(ref: ref, why: text)
            case .drop: return .drop(ref: ref, why: text)
            // The owner's "no" to a fixed item is a reopen; its reason goes to the agent.
            case .reject: return .reopen(ref: ref, why: text)
            }
        }
    }

    let kind: Kind
    let title: String
    let busy: Bool
    /// The inspector's actions are plain labelled buttons; a row's are small ghost buttons.
    var plain = false
    var identifier: String?
    /// The caller's draft. The row and the inspector of one item give the same one.
    @Binding var text: String
    /// True only when the service acknowledged this write.
    let action: (String) async -> Bool
    @State private var asking = false
    @State private var saving = false
    @State private var refused = false
    /// The editor's own copy of the draft: typing redraws this button only, never the row or the list around it.
    @State private var draft = ""
    @State private var presentation = UUID()

    private var id: String { identifier ?? "work.reason.\(kind.purpose)" }
    /// The editor and the caller's draft change together.
    private var editor: Binding<String> { Binding(get: { draft }, set: { draft = $0; text = $0 }) }

    var body: some View {
        let _ = RenderProbe.hit("work.reasonButton.body")
        let _ = RenderProbe.explaining ? Self._printChanges() : ()
        Group {
            if plain {
                Button(action: toggle) { Label(kind.rawValue, systemImage: kind.label.symbol) }
                    .buttonStyle(.genHoverPlain())
                    .instantTooltip(kind.label.accessibility)
            } else {
                KitButton(kind.rawValue, symbol: kind.label.symbol, kind: .ghost, size: .small,
                          tooltip: "\(kind.rawValue) \(title)") { toggle() }
            }
        }
        .accessibilityLabel(kind.label.accessibility)
        .accessibilityHint(title)
        .accessibilityIdentifier(id)
        .disabled(busy || saving)
        .popover(isPresented: $asking, arrowEdge: .bottom) {
            WorkReasonPrompt(kind: kind, title: title, id: id, busy: busy, saving: saving, refused: refused,
                             draft: $draft, text: $text, cancel: { asking = false }, confirm: confirm)
        }
    }

    private func toggle() {
        guard !busy, !saving else { return }
        if !asking { presentation = UUID() }
        asking.toggle()
    }

    private func confirm() {
        guard !busy, !saving else { return }
        saving = true
        let shown = presentation
        Task { @MainActor in
            let saved = await Self.saveDraft(editor, using: action)
            saving = false
            refused = !saved
            // A refused write stays open, and so does a draft typed during the write or a popover opened again.
            if saved, draft.isEmpty, presentation == shown { asking = false }
        }
    }

    @MainActor
    static func saveDraft(_ text: Binding<String>, using action: (String) async -> Bool) async -> Bool {
        let submitted = text.wrappedValue
        let value = submitted.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, await action(value) else { return false }
        if text.wrappedValue == submitted { text.wrappedValue = "" }
        return true
    }
}

/// A key's name beside the verb it runs.
struct WorkKeyCap: View {
    let key: String
    init(_ key: String) { self.key = key }

    var body: some View {
        Text(verbatim: key)
            .font(.system(size: 10, design: .monospaced))
            .foregroundStyle(.secondary)
            .padding(.horizontal, 4)
            .background(Color.primary.opacity(0.08), in: RoundedRectangle(cornerRadius: 3))
            .accessibilityHidden(true)
    }
}

/// The reason popover's editor. It owns the focus state: a `@FocusState` in the button made every row's button run its
/// body again whenever focus moved anywhere in the window, and a lazy list moves it on every row it builds as it scrolls.
private struct WorkReasonPrompt: View {
    let kind: WorkReasonButton.Kind
    let title: String
    let id: String
    let busy: Bool
    let saving: Bool
    let refused: Bool
    @Binding var draft: String
    @Binding var text: String
    let cancel: () -> Void
    let confirm: () -> Void
    @FocusState private var typing: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(verbatim: "\(kind.rawValue) “\(title)”").font(.headline)
            Text(kind.label.prompt).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            TextEditor(text: $draft)
                .font(.body)
                .frame(minHeight: 58, maxHeight: 88)
                .overlay(RoundedRectangle(cornerRadius: 4).stroke(.secondary.opacity(0.4)).allowsHitTesting(false))
                .accessibilityLabel(kind == .finish ? "Proof" : "Reason")
                .accessibilityIdentifier("\(id).text")
                .focused($typing)
                // The popover only asks for this text: it takes the keys at once, no second click.
                .onAppear { draft = text; typing = true }
                .onChange(of: draft) { _, value in if text != value { text = value } }
            if refused { Text("Your text is here. Check the failure details in Work and try again.").font(.caption) }
            Text("Return adds a line. ⌘Return submits.").font(.caption).foregroundStyle(.secondary)
            HStack {
                Spacer()
                Button("Cancel", action: cancel).keyboardShortcut(.cancelAction)
                    .accessibilityIdentifier("\(id).cancel")
                Button(saving ? "Saving…" : kind.rawValue, action: confirm)
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(saving || busy || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("\(id).save")
            }
        }
        .frame(width: 320).padding(14)
    }
}

/// The plan-tree row a drag started on. A drop reads the ref from the pasteboard and compares it with this one, so text
/// dragged in from another place never moves an item.
/// The plan-tree drag in progress. The rows take drops only while one runs: a drop target on every row cost about
/// 6 ms of each scroll frame at rest, and the drag source on every row nothing (HubWorkDragBench, 2026-12-09).
final class WorkOutlineDrag: ObservableObject {
    static let shared = WorkOutlineDrag()
    /// The dragged item; nil while no plan-tree drag runs.
    @Published private(set) var ref: String?
    /// The token of the running drag. A drop moves an item only when the dragged text carries it, so text dragged in
    /// from another place never does, even one that spells the ref of an earlier drag.
    private var session = UUID()
    private var watch: Timer?

    /// A row's drag began. A drag holds the mouse button down, so once no button is down it ended, with a drop or
    /// without one, and the rows lose their drop targets again. `watchesButton` false is for a test with no mouse.
    func begin(_ ref: String, watchesButton: Bool = true) {
        session = UUID()
        self.ref = ref
        watch?.invalidate()
        watch = nil
        guard watchesButton else { return }
        let timer = Timer(timeInterval: 0.25, repeats: true) { _ in
            guard NSEvent.pressedMouseButtons & 1 == 0 else { return }
            WorkOutlineDrag.shared.end()
        }
        RunLoop.main.add(timer, forMode: .common)
        watch = timer
    }

    /// What the running drag carries; only this app can read it.
    var payload: String? { ref.map { "work-row:\(session.uuidString):\($0)" } }

    func provider() -> NSItemProvider {
        let text = payload ?? ""
        let provider = NSItemProvider()
        provider.registerDataRepresentation(forTypeIdentifier: UTType.utf8PlainText.identifier,
                                            visibility: .ownProcess) { done in
            done(Data(text.utf8), nil)
            return nil
        }
        return provider
    }

    func end() {
        watch?.invalidate()
        watch = nil
        if ref != nil { ref = nil }
    }
}

private struct WorkOutlineRestingDropTarget: ViewModifier {
    let active: Bool

    func body(content: Content) -> some View {
        if active {
            content.onDrop(of: [.utf8PlainText, .plainText], delegate: WorkOutlineRestingDrop())
        } else {
            content
        }
    }
}

/// The plan tree's one drop target at rest: it refuses every drop. It keeps the window registered for the text a row
/// drag carries, so the row targets that come when a drag begins take it at once.
private struct WorkOutlineRestingDrop: DropDelegate {
    func validateDrop(info: DropInfo) -> Bool { false }
    func dropUpdated(info: DropInfo) -> DropProposal? { DropProposal(operation: .forbidden) }
    func performDrop(info: DropInfo) -> Bool { false }
}

/// A drop onto a plan-tree row: the dragged item moves below it. A drop onto the item itself or onto an item below it
/// is refused, and the row does not highlight for it.
private struct WorkOutlineDropDelegate: DropDelegate {
    let target: WorkOutlineNodeValue
    @Binding var targeted: Bool
    let move: @MainActor (String) -> Void

    private var allowed: Bool {
        guard let ref = WorkOutlineDrag.shared.ref else { return false }
        return WorkMoveTarget.allows(ref, under: target)
    }

    func validateDrop(info: DropInfo) -> Bool { allowed }
    func dropEntered(info: DropInfo) { targeted = allowed }
    func dropExited(info: DropInfo) { targeted = false }
    func dropUpdated(info: DropInfo) -> DropProposal? { DropProposal(operation: allowed ? .move : .forbidden) }

    func performDrop(info: DropInfo) -> Bool {
        targeted = false
        guard allowed, let expected = WorkOutlineDrag.shared.ref, let payload = WorkOutlineDrag.shared.payload,
              let provider = info.itemProviders(for: [.utf8PlainText, .plainText]).first else { return false }
        WorkOutlineDrag.shared.end()
        let move = move
        _ = provider.loadObject(ofClass: NSString.self) { item, _ in
            guard let text = item as? String, text == payload else { return }
            Task { @MainActor in move(expected) }
        }
        return true
    }
}

/// Gives the Work screen the undo manager of the window it shows in: the one Edit > Undo (`undo:`) reaches.
private struct WorkWindowUndo: NSViewRepresentable {
    let model: WorkScreenModel

    func makeNSView(context: Context) -> Reader {
        let view = Reader()
        view.model = model
        return view
    }

    func updateNSView(_ view: Reader, context: Context) { view.model = model }

    final class Reader: NSView {
        weak var model: WorkScreenModel? {
            didSet { handOver() }
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            handOver()
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        private func handOver() {
            if let manager = window?.undoManager { model?.undoManager = manager }
        }
    }
}

public extension View {
    /// A move in this Work screen goes on the Edit > Undo list of the window that shows it.
    func workUndo(_ model: WorkScreenModel) -> some View { background(WorkWindowUndo(model: model)) }
}
