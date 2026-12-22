import Foundation

/// A window-local filter over the rows already read by Work.
public struct WorkFilter: Equatable, Sendable {
    public enum StateGroup: String, CaseIterable, Sendable {
        case open, fixed, spotted, reopened, done, dropped

        public func contains(_ state: String) -> Bool {
            self == .open ? state == "open" || state == "active" : rawValue == state
        }
    }

    public var text: String
    public var types: Set<String>
    public var states: Set<StateGroup>
    public var severities: Set<String>
    public var mine: Bool
    /// Only the items whose assignee is the owner (`fields.assignee`), whoever claimed them.
    public var assignedToMe: Bool
    /// The snoozed items show too. It is a view choice, not a find: the list keeps its folds and counts.
    public var showsSnoozed: Bool
    /// Only the items of one worker: a whole session id, the store's worker label ("claude-code 3f4e9da4") or a name
    /// ("Owner · web"). A row matches when its worker label names the same session, or the same words.
    public var worker: String?

    public init(text: String = "", types: Set<String> = [],
                states: Set<StateGroup> = [.open, .fixed, .spotted, .reopened],
                severities: Set<String> = [], mine: Bool = false, assignedToMe: Bool = false,
                showsSnoozed: Bool = false, worker: String? = nil) {
        self.text = text; self.types = types; self.states = states
        self.severities = severities; self.mine = mine; self.assignedToMe = assignedToMe
        self.showsSnoozed = showsSnoozed; self.worker = worker
    }

    public static let `default` = WorkFilter()
    /// How the store spells the owner as an assignee.
    public static let ownerAssignee = "owner"
    public var isActive: Bool {
        var find = self
        find.showsSnoozed = false
        return find != .default
    }
    public var requiresIndex: Bool {
        mine || assignedToMe || !severities.isEmpty || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || states.isEmpty
            || states.contains(.done) || states.contains(.dropped) || worker != nil
    }

    /// A whole ref, optionally followed by a task slot, can be opened even before its row is indexed.
    public var fullRef: String? {
        let candidate = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = candidate.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count <= 2, let base = parts.first else { return nil }
        let bits = base.split(separator: "_", omittingEmptySubsequences: false)
        guard bits.count == 2, ["w", "h", "t"].contains(bits[0].lowercased()),
              bits[1].count == 8, bits[1].allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber) }) else { return nil }
        if parts.count == 2 {
            guard !parts[1].isEmpty,
                  parts[1].allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) else { return nil }
        }
        return base.lowercased() + (parts.count == 2 ? ":" + String(parts[1]) : "")
    }

    public struct Row: Equatable, Sendable {
        public var ref: String
        public var title: String
        public var type: String
        public var state: String
        public var severity: String?
        public var worker: String?
        public var text: [String]
        public var assignee: String?

        public init(ref: String, title: String, type: String, state: String,
                    severity: String? = nil, worker: String? = nil, text: [String] = [], assignee: String? = nil) {
            self.ref = ref; self.title = title; self.type = type; self.state = state
            self.severity = severity; self.worker = worker; self.text = text; self.assignee = assignee
        }

        public init(_ row: WorkRowValue) {
            self.init(ref: row.ref, title: row.title, type: row.type, state: row.state,
                      severity: row.severity, worker: row.worker, text: [row.slot].compactMap { $0 },
                      assignee: row.assignee)
        }

        public init(_ row: WorkTriageValue) {
            self.init(ref: row.ref, title: row.title, type: row.type, state: row.state,
                      severity: row.severity, worker: row.worker,
                      text: [row.where, row.why, row.userSees].compactMap { $0 })
        }

        public init(_ row: WorkContainerValue) {
            self.init(ref: row.ref, title: row.title, type: row.type, state: row.state)
        }

        public init(_ node: WorkOutlineNodeValue) {
            self.init(ref: node.ref, title: node.title, type: node.type, state: node.state, severity: node.severity,
                      worker: node.worker, text: [node.slot].compactMap { $0 } + node.tags, assignee: node.assignee)
        }
    }

    public func matches(_ row: Row) -> Bool {
        matches(row, words: Self.words(text), exactRef: Self.fold(text.trimmingCharacters(in: .whitespacesAndNewlines)),
                worker: worker.map(Self.workerKey))
    }

    /// Stable sorts put a pasted complete ref before word-prefix matches.
    public func rank(_ row: Row) -> Int {
        let query = Self.fold(text.trimmingCharacters(in: .whitespacesAndNewlines))
        return !query.isEmpty && Self.fold(row.ref) == query ? 0 : 1
    }

    fileprivate func matches(_ row: Row, words query: [String], exactRef: String, worker workerKey: String?) -> Bool {
        // Text search includes the archive with the default state choice. An explicit state choice still wins.
        let searchingArchive = !query.isEmpty && states == Self.default.states
            && ["done", "dropped"].contains(row.state)
        guard states.isEmpty || states.contains(where: { $0.contains(row.state) }) || searchingArchive,
              types.isEmpty || types.contains(row.type),
              severities.isEmpty || row.severity.map({ severities.contains($0) }) == true else { return false }
        if mine, let worker = row.worker,
           !["hub ?", "unknown ?", "human ?"].contains(worker) { return false }
        if assignedToMe, row.assignee?.caseInsensitiveCompare(Self.ownerAssignee) != .orderedSame { return false }
        if let workerKey, row.worker.map(Self.workerKey) != workerKey { return false }
        guard !query.isEmpty else { return true }
        if !exactRef.isEmpty && Self.fold(row.ref) == exactRef { return true }
        let tokens = Self.words(([row.title, row.ref, row.type, row.worker ?? ""] + row.text).joined(separator: " "))
        return query.allSatisfy { word in tokens.contains(where: { $0.hasPrefix(word) }) }
    }

    fileprivate static func fold(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
    }

    /// What a worker value names, so two spellings of one worker compare equal: a session by its short id (a whole
    /// id, or the store's label "claude-code 3f4e9da4"), else the owner or a name by its folded words. It reads the
    /// value by the rules of `WorkSessionFace`, the native mirror of the web's `workerFace`.
    static func workerKey(_ value: String) -> String {
        let face = WorkSessionFace(actor: nil, label: value, sessions: [])
        if face.kind == .session, let shortId = face.shortId { return "session " + shortId.lowercased() }
        return fold(face.label.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    fileprivate static func words(_ text: String) -> [String] {
        fold(text).components(separatedBy: CharacterSet.alphanumerics.inverted).filter { !$0.isEmpty }
    }
}

/// The list and keyboard navigation consume this same projection. Source order is retained except for exact refs.
public struct WorkItemsProjection: Equatable, Sendable {
    public struct Container: Equatable, Sendable, Identifiable {
        public var value: WorkContainerValue
        public var members: [WorkRowValue]
        public var matchingCount: Int { members.count }
        public var isExpanded: Bool
        public var ref: String { value.ref }
        public var id: String { ref }
    }

    public struct TriageGroup: Equatable, Sendable, Identifiable {
        public var type: String
        public var rows: [WorkTriageValue]
        public var id: String { type }
    }

    /// One plan-tree row as the list shows it.
    public struct OutlineRow: Equatable, Sendable, Identifiable {
        public var node: WorkOutlineNodeValue
        /// The rows below it are on screen.
        public var isExpanded: Bool
        /// It has rows below it under the current filter.
        public var isExpandable: Bool
        public var ref: String { node.ref }
        /// The node key: an item in two places has a row in each.
        public var id: String { node.key }
    }

    /// The trees under the roots that hold a plan, in pre-order, without the rows inside a folded one.
    public var outline: [OutlineRow]
    /// The plan-tree items that match, the folded ones too.
    public var outlineCount: Int
    public var outlineTruncated: Bool
    /// The tree goes on below the deepest level one read holds.
    public var outlineDepthCut: Bool
    public var outlineFailure: String?
    /// The project has a plan tree, matched or not.
    public var hasOutline: Bool
    public var containers: [Container]
    public var spottedGroups: [TriageGroup]
    public var reopened: [WorkTriageValue]
    /// Items an agent fixed that wait for the owner's confirm.
    public var awaitingConfirm: [WorkTriageValue]
    public var other: [WorkRowValue]
    public var archive: [WorkRowValue]
    public var archiveCount: Int
    public var matchedCount: Int
    public var totalCount: Int
    public var visibleRefs: [String]
    public var hasMoreArchive: Bool { archiveCount > archive.count }
    public var isEmpty: Bool { matchedCount == 0 }
    public var spotted: [WorkTriageValue] { spottedGroups.flatMap(\.rows) }

    public init(snapshot: WorkSnapshotValue, filter: WorkFilter = .default, index: [WorkRowValue] = [],
                archiveLimit: Int = 200, expanded: Set<String> = [], collapsed: Set<String> = [],
                outline: WorkOutlineValue? = nil, outlineFolds: WorkOutlineFolds = .init(),
                openDepth: Int = WorkOutlineFolds.defaultOpenLevels, outlineFailure: String? = nil) {
        let planNodes = Self.planNodes(outline?.nodes ?? [])
        // The plan tree and the containers are open sections: a state filter with no open state hides them, so their
        // rows must not stand for a match the reader cannot see.
        let sectionsShown = WorkItemsView.showsOpenSections(filter)
        let words = WorkFilter.words(filter.text)
        let exactRef = WorkFilter.fold(filter.text.trimmingCharacters(in: .whitespacesAndNewlines))
        let workerKey = filter.worker.map(WorkFilter.workerKey)
        let containerFacts = filter.mine || filter.assignedToMe || !filter.severities.isEmpty || filter.worker != nil
            ? Dictionary(index.map { ($0.ref, $0) }, uniquingKeysWith: { first, _ in first }) : [:]
        // Snoozed items leave the list until their day, unless the reader shows them or asks for one by its full ref.
        let hidden: Set<String> = filter.showsSnoozed || filter.fullRef != nil ? [] : Set(snapshot.snoozed.keys)
        // A triage row has no assignee of its own; the index row of the same item has it.
        let assignees: [String: String] = filter.assignedToMe
            ? Dictionary(index.compactMap { row in row.assignee.map { (row.ref, $0) } }, uniquingKeysWith: { first, _ in first })
            : [:]
        func facts(_ row: WorkFilter.Row) -> WorkFilter.Row {
            guard row.assignee == nil, let assignee = assignees[row.ref] else { return row }
            var row = row
            row.assignee = assignee
            return row
        }
        // Keep the section order when a title mentions the full ref of an item in a later section.
        // A known exact hit is the result; the container around a matching member supplies context.
        let hasExact: Bool = filter.fullRef != nil && (
            index.contains { WorkFilter.fold($0.ref) == exactRef && filter.matches(.init($0)) }
            || snapshot.triage.contains { WorkFilter.fold($0.ref) == exactRef && filter.matches(.init($0)) }
            || snapshot.containers.contains { container in
                (WorkFilter.fold(container.ref) == exactRef && (!filter.mine || containerFacts[container.ref] != nil)
                    && filter.matches(containerFacts[container.ref].map(WorkFilter.Row.init) ?? .init(container)))
                    || container.members.contains { WorkFilter.fold($0.ref) == exactRef && filter.matches(.init($0)) }
            }
            || planNodes.contains { WorkFilter.fold($0.ref) == exactRef && filter.matches(.init($0)) })
        func matches(_ row: WorkFilter.Row) -> Bool {
            !hidden.contains(row.ref) && (!hasExact || WorkFilter.fold(row.ref) == exactRef)
                && filter.matches(facts(row), words: words, exactRef: exactRef, worker: workerKey)
        }
        var matched = Set<String>()
        var all = Set<String>()
        var represented = Set<String>()
        var projected: [Container] = []
        var outlineMatched = Set<String>()
        var outlineRows: [OutlineRow] = []
        // A row stays when it matches or holds a match below it; a match opens the rows above it.
        var keep = [Bool](repeating: false, count: planNodes.count)
        var matchBelow = [Bool](repeating: false, count: planNodes.count)
        var above: [Int] = []
        for (position, node) in planNodes.enumerated() {
            all.insert(node.ref)
            represented.insert(node.ref)
            while let last = above.last, planNodes[last].depth >= node.depth { above.removeLast() }
            if matches(.init(node)) {
                keep[position] = true
                outlineMatched.insert(node.ref)
                // The nearest marked row has the rows above it marked already.
                for index in above.reversed() {
                    if matchBelow[index] { break }
                    matchBelow[index] = true
                    keep[index] = true
                }
            }
            above.append(position)
        }
        var foldedDepth: Int?
        for (position, node) in planNodes.enumerated() where keep[position] {
            if let depth = foldedDepth {
                if node.depth > depth { continue }
                foldedDepth = nil
            }
            // A row whose rows below are all snoozed has nothing to open.
            let expandable = filter.isActive || !hidden.isEmpty ? matchBelow[position]
                : position + 1 < planNodes.count && planNodes[position + 1].depth > node.depth
            // A find opens the rows above its matches, the way it opens a container with matching tasks.
            let open = filter.isActive
                ? expandable && !outlineFolds.closedWhileFinding.contains(node.key)
                : expandable && !outlineFolds.closed.contains(node.key)
                    && (outlineFolds.opened.contains(node.key) || node.depth < openDepth)
            outlineRows.append(OutlineRow(node: node, isExpanded: open, isExpandable: expandable))
            if expandable && !open { foldedDepth = node.depth }
        }
        if !sectionsShown { outlineRows = []; outlineMatched = [] }
        self.outline = outlineRows
        outlineCount = outlineMatched.count
        outlineTruncated = outline?.truncated ?? false
        outlineDepthCut = outline?.isDepthCut ?? false
        hasOutline = !planNodes.isEmpty
        self.outlineFailure = outlineFailure
        matched.formUnion(outlineMatched)
        // An epic of the plan tree shows there. A handoff keeps its own section with its tasks.
        let planned = Set(planNodes.map(\.ref))
        for container in snapshot.containers {
            all.insert(container.ref)
            represented.insert(container.ref)
            for member in container.members { all.insert(member.ref); represented.insert(member.ref) }
            if !sectionsShown || (container.type != "handoff" && planned.contains(container.ref)) { continue }
            let members = container.members.filter {
                !hidden.contains($0.ref)
                    && (!filter.isActive || (!["done", "dropped"].contains($0.state) && matches(.init($0))))
            }
            let facts = containerFacts[container.ref]
            let ownMatch = (!filter.mine || facts != nil) && matches(facts.map(WorkFilter.Row.init) ?? .init(container))
            guard ownMatch || !members.isEmpty else { continue }
            if ownMatch { matched.insert(container.ref) }
            matched.formUnion(members.map(\.ref))
            let opensForMatch = filter.isActive && !members.isEmpty
            projected.append(Container(value: container, members: members,
                                       isExpanded: !collapsed.contains(container.ref)
                                           && (expanded.contains(container.ref) || opensForMatch)))
        }
        containers = projected
        for row in snapshot.triage { all.insert(row.ref) }
        represented.formUnion(snapshot.spotted.map(\.ref))
        represented.formUnion(snapshot.reopened.map(\.ref))
        represented.formUnion(snapshot.awaitingConfirm.map(\.ref))
        let spotted = snapshot.spotted.filter { matches(.init($0)) }
        spottedGroups = Dictionary(grouping: spotted, by: \.type).map { TriageGroup(type: $0.key, rows: $0.value) }
            .sorted { $0.type < $1.type }
        reopened = snapshot.reopened.filter { matches(.init($0)) }
        awaitingConfirm = snapshot.awaitingConfirm.filter { matches(.init($0)) }
        matched.formUnion(spotted.map(\.ref)); matched.formUnion(reopened.map(\.ref))
        matched.formUnion(awaitingConfirm.map(\.ref))
        var indexed = Set<String>()
        var archived: [WorkRowValue] = []
        var others: [WorkRowValue] = []
        // The index owns newest-first order. Closed members fill any rows it has not returned yet.
        let closedMembers = snapshot.containers.flatMap(\.members).filter { ["done", "dropped"].contains($0.state) }
        let triageContext = Dictionary(snapshot.triage.map { ($0.ref, $0) }, uniquingKeysWith: { first, _ in first })
        for row in index + closedMembers {
            all.insert(row.ref)
            guard indexed.insert(row.ref).inserted else { continue }
            var facts = WorkFilter.Row(row)
            if let triage = triageContext[row.ref] { facts.text += WorkFilter.Row(triage).text }
            guard matches(facts) else { continue }
            if ["done", "dropped"].contains(row.state) {
                // Closed members belong to the archive, not to a second copy beneath their container.
                if !matched.contains(row.ref) { archived.append(row) }
            } else if filter.isActive && filter.requiresIndex && !represented.contains(row.ref) {
                others.append(row)
            }
        }
        other = others
        archiveCount = archived.count
        archive = Array(archived.prefix(max(0, archiveLimit)))
        matched.formUnion(others.map(\.ref)); matched.formUnion(archived.map(\.ref))
        matchedCount = matched.count
        totalCount = all.count
        var visible: [String] = outlineRows.map(\.ref)
        for container in containers {
            visible.append(container.ref)
            if container.isExpanded { visible.append(contentsOf: container.members.map(\.ref)) }
        }
        visible.append(contentsOf: awaitingConfirm.map(\.ref))
        visible.append(contentsOf: spottedGroups.flatMap { $0.rows.map(\.ref) })
        visible.append(contentsOf: reopened.map(\.ref))
        visible.append(contentsOf: other.map(\.ref))
        visible.append(contentsOf: archive.map(\.ref))
        var seen = Set<String>()
        visibleRefs = visible.filter { seen.insert($0).inserted }
        snoozed = snapshot.snoozed
        var blocks: [String: WorkRowBlocks] = [:]
        for member in snapshot.containers.flatMap(\.members) where (member.outsideBlockers ?? 0) > 0 {
            blocks[member.ref] = WorkRowBlocks(inside: 0, outside: member.outsideBlockers ?? 0)
        }
        // A plan-tree node also counts the open items of the store that block it.
        for node in planNodes where (node.blockedBy ?? 0) + (node.outsideBlockers ?? 0) > 0 {
            blocks[node.ref] = WorkRowBlocks(inside: node.blockedBy ?? 0, outside: node.outsideBlockers ?? 0)
        }
        blocked = blocks
    }

    /// The snoozed items of the project with their day, shown or not.
    public var snoozed: [String: String] = [:]
    /// The rows that something blocks, by ref.
    public var blocked: [String: WorkRowBlocks] = [:]

    /// What a row says beside its title: what blocks it and until when it is snoozed.
    func marks(for ref: String) -> WorkRowMarks {
        WorkRowMarks(blocks: blocked[ref], snoozedUntil: snoozed[ref])
    }

    /// The marks of the rows that have one, among `refs`: a container compares only its own rows' marks.
    func marks(for refs: Set<String>) -> [String: WorkRowMarks] {
        var marks: [String: WorkRowMarks] = [:]
        for ref in refs where blocked[ref] != nil || snoozed[ref] != nil { marks[ref] = self.marks(for: ref) }
        return marks
    }
}

/// What blocks one row: open items of the store, and MRs, PRs or ADO work items recorded on it.
public struct WorkRowBlocks: Equatable, Sendable {
    public var inside: Int
    public var outside: Int
    public var total: Int { inside + outside }

    /// "Blocked by 1 item and 1 outside blocker".
    public var words: String {
        let parts = [inside > 0 ? Plural.count(inside, "item") : nil,
                     outside > 0 ? Plural.count(outside, "outside blocker") : nil].compactMap { $0 }
        return "Blocked by " + parts.joined(separator: " and ")
    }
}

/// The facts a row shows beside its title that its own value does not carry.
struct WorkRowMarks: Equatable, Sendable {
    var blocks: WorkRowBlocks?
    var snoozedUntil: String?
}

extension WorkItemsProjection {
    /// The containers the "Handoffs and epics" section holds: every handoff, and each epic the plan tree does not show.
    public static func sectionContainers(_ containers: [WorkContainerValue], outline: [WorkOutlineNodeValue]) -> [WorkContainerValue] {
        let planned = Set(planNodes(outline).map(\.ref))
        return containers.filter { $0.type == "handoff" || !planned.contains($0.ref) }
    }

    /// The trees under the roots that hold a plan: an epic, or a root with items below it. A handoff at the top keeps
    /// its own section, and a loose item stays in the section of its state.
    static func planNodes(_ nodes: [WorkOutlineNodeValue]) -> [WorkOutlineNodeValue] {
        var plan: [WorkOutlineNodeValue] = []
        var inPlan = false
        for (position, node) in nodes.enumerated() {
            if node.depth == 0 {
                let hasBelow = position + 1 < nodes.count && nodes[position + 1].depth > 0
                // An item with no parent and no children is in the tree too, unless a section of its state shows it:
                // else an open item would leave the screen when its parent is removed.
                inPlan = node.type != "handoff"
                    && (node.type == "epic" || hasBelow || !["spotted", "reopened", "fixed"].contains(node.state))
            }
            if inPlan { plan.append(node) }
        }
        return plan
    }
}

/// The plan-tree rows the reader opened or closed, by node key. Every other row follows the open-levels setting.
public struct WorkOutlineFolds: Equatable, Sendable {
    /// Rows on the levels above this one start open: the roots and the level below them.
    public static let defaultOpenLevels = 2
    public var opened: Set<String>
    public var closed: Set<String>
    /// Rows the reader closed while a find shows the rows above its matches open. A new find opens them again.
    public var closedWhileFinding: Set<String>

    public init(opened: Set<String> = [], closed: Set<String> = [], closedWhileFinding: Set<String> = []) {
        self.opened = opened; self.closed = closed; self.closedWhileFinding = closedWhileFinding
    }
}

/// The plan-tree rows of one project that outlast the app: the ones opened below the depth the open-levels setting
/// opens, and the ones closed above it. Each list is oldest first.
struct WorkSavedFolds: Codable, Equatable, Sendable {
    static let limit = 500
    var open: [String]
    var closed: [String]

    init(open: [String] = [], closed: [String] = []) {
        self.open = open; self.closed = closed
    }

    /// The rows of `folds` that differ from what `openDepth` opens, the newest `limit` of them by `order` (oldest
    /// first).
    init(_ folds: WorkOutlineFolds, order: [String], openDepth: Int, limit: Int = Self.limit) {
        var kept: [String] = []
        for key in order {
            // A node key names the refs from the root down, so its depth is its count of separators.
            let depth = key.reduce(0) { $1 == ">" ? $0 + 1 : $0 }
            let differs = folds.opened.contains(key) ? depth >= openDepth : folds.closed.contains(key) && depth < openDepth
            if differs { kept.append(key) }
        }
        let newest = kept.suffix(limit)
        self.init(open: newest.filter { folds.opened.contains($0) }, closed: newest.filter { folds.closed.contains($0) })
    }

    var isEmpty: Bool { open.isEmpty && closed.isEmpty }
}

/// The value of `WorkOutlinePreferences.foldKey`: `{ "v": 1, "projects": { "<project>": { "open", "closed" } } }`.
struct WorkFoldStore: Codable, Equatable {
    static let version = 1
    var v = WorkFoldStore.version
    var projects: [String: WorkSavedFolds] = [:]

    private struct Version: Decodable { var v: Int }

    /// The stored value: nil when there is none or this build cannot read it, so the setting decides. `newer` is true
    /// when a later build wrote it; this build leaves that value alone.
    static func read(_ value: Any?) -> (store: WorkFoldStore?, newer: Bool) {
        guard let data = (value as? String).map({ Data($0.utf8) }) ?? (value as? Data),
              let version = try? JSONDecoder().decode(Version.self, from: data) else { return (nil, false) }
        guard version.v == Self.version else { return (nil, version.v > Self.version) }
        return (try? JSONDecoder().decode(Self.self, from: data), false)
    }
}

/// An item that a "Move to" choice can put another one below.
public struct WorkMoveTarget: Identifiable, Equatable, Sendable {
    public var ref: String
    public var title: String
    public var type: String
    public var state: String
    /// The titles above it, root first, so two items with one title can be told apart.
    public var path: [String]
    /// Its project; nil for a row of the screen's own snapshot, which is the project on screen.
    public var project: String?
    public var id: String { ref }

    public init(ref: String, title: String, type: String, state: String, path: [String] = [], project: String? = nil) {
        self.ref = ref; self.title = title; self.type = type; self.state = state; self.path = path
        self.project = project
    }

    /// The open items `ref` can move below: never itself and never an item below it. The plan tree gives the order
    /// and the paths, `rows` add the items the tree does not hold, and `excluding` names more items below it.
    public static func candidates(for ref: String, outline: [WorkOutlineNodeValue], rows: [WorkRowValue],
                                  excluding: Set<String> = []) -> [WorkMoveTarget] {
        var below = excluding
        var titles: [String: String] = [:]
        for node in outline {
            titles[node.ref] = node.title
            if node.path.contains(ref) { below.insert(node.ref) }
        }
        var seen: Set<String> = [ref]
        var targets: [WorkMoveTarget] = []
        // A closed epic stays in the tree as the context of its open items; it takes no new child.
        for node in outline where !below.contains(node.ref) && WorkRowValue.openStates.contains(node.state) {
            guard seen.insert(node.ref).inserted else { continue }
            targets.append(.init(ref: node.ref, title: node.title, type: node.type, state: node.state,
                                 path: node.path.map { titles[$0] ?? $0 }, project: node.project))
        }
        for row in rows where row.isOpen && !below.contains(row.ref) {
            guard seen.insert(row.ref).inserted else { continue }
            targets.append(.init(ref: row.ref, title: row.title, type: row.type, state: row.state, project: row.project))
        }
        return targets
    }

    /// Whether `ref` may go below `node`: not onto itself and not into its own subtree.
    public static func allows(_ ref: String, under node: WorkOutlineNodeValue) -> Bool {
        node.ref != ref && !node.path.contains(ref)
    }

    /// The chooser's list: the rows read on screen, then the found rows they lack. The own project's rows come first
    /// (a row without a project is the screen's own); the other projects follow by name, each in the order found.
    public static func merged(_ read: [WorkMoveTarget], _ found: [WorkMoveTarget], project: String?) -> [WorkMoveTarget] {
        var seen: Set<String> = []
        let all = (read + found).filter { seen.insert($0.ref).inserted }
        let isOwn = { (target: WorkMoveTarget) in target.project == nil || target.project == project }
        let others = all.enumerated().filter { !isOwn($0.element) }.sorted { left, right in
            let order = (left.element.project ?? "").localizedCaseInsensitiveCompare(right.element.project ?? "")
            return order == .orderedSame ? left.offset < right.offset : order == .orderedAscending
        }
        return all.filter(isOwn) + others.map(\.element)
    }
}

/// Where an item sits: its parent, or none, and the sibling right before it (or, for the first one, the sibling
/// right after it). A move to this place puts the item back where it was.
struct WorkMovePlace: Equatable, Sendable {
    var parent: WorkParentChoice
    var before: String?
    var after: String?

    init(parent: WorkParentChoice, before: String? = nil, after: String? = nil) {
        self.parent = parent; self.before = before; self.after = after
    }

    /// The move that puts `ref` here.
    func action(_ ref: String) -> WorkScreenAction { .move(ref: ref, parent: parent, before: before, after: after) }

    /// The place of `ref` in a plan tree in pre-order: the node that holds it by its parent link or as a top (a
    /// handoff membership is no parent link), among the nodes with the same parent at the same place in the tree.
    static func current(of ref: String, in nodes: [WorkOutlineNodeValue]) -> WorkMovePlace? {
        guard let node = nodes.first(where: { $0.ref == ref && $0.via != "member" }) else { return nil }
        let siblings = nodes.filter { $0.via != "member" && $0.parent == node.parent && $0.path == node.path }
        var place = WorkMovePlace(parent: node.parent.map { .under($0) } ?? .noParent)
        guard let index = siblings.firstIndex(where: { $0.ref == ref }) else { return place }
        if index > 0 { place.after = siblings[index - 1].ref }
        else if index + 1 < siblings.count { place.before = siblings[index + 1].ref }
        return place
    }
}

/// Store tokens have one set of readable words across the find bar and inspector.
public enum WorkWords {
    public static let types = ["epic", "handoff", "feature", "bug", "incident", "task", "test", "cleanup", "check", "idea", "risk", "limit", "todo"]
    public static let severities = ["critical", "high", "medium", "low"]

    public static func word(_ value: String) -> String { type(value) }
    public static func state(_ value: String) -> String { fallback(value) }
    public static func stateGroup(_ value: WorkFilter.StateGroup) -> String {
        switch value {
        case .open: return "Open or active"
        case .fixed: return "Waits for me"
        default: return state(value.rawValue)
        }
    }
    public static func type(_ value: String) -> String {
        ["cleanup": "Clean-up", "todo": "To-do"][value] ?? fallback(value)
    }
    public static func severity(_ value: String?) -> String { value.map(fallback) ?? "Not judged" }
    public static func pointer(_ value: String) -> String {
        ["commit": "Commit", "file": "File", "pr": "Pull request", "url": "Link"][value] ?? fallback(value)
    }
    public static func ref(kind: String, outgoing: Bool) -> String {
        let out = ["parent": "Part of", "member": "Has task", "member-of": "Task of", "related": "Related to",
                   "duplicate-of": "Duplicate of", "recheck-of": "Recheck of", "follow-up-of": "Follow-up of",
                   "blocks": "Blocks", "spotted-in": "Spotted in"]
        let incoming = ["parent": "Has part", "member": "Task of", "member-of": "Has task", "related": "Related to",
                        "duplicate-of": "Has duplicate", "recheck-of": "Rechecked by", "follow-up-of": "Followed up by",
                        "blocks": "Blocked by", "spotted-in": "Spotted here"]
        return (outgoing ? out : incoming)[kind] ?? fallback(kind)
    }
    public static func field(_ value: String) -> String {
        ["where": "Where", "why": "Why", "userSees": "What a user sees", "remind": "Reminders", "existedBefore": "Existed before",
         "waitingFor": "Waiting for", "closeCheck": "Close check", "triggers": "Triggers"][value]
            ?? fallback(value)
    }
    public static func fallback(_ value: String) -> String {
        value.replacingOccurrences(of: "-", with: " ").replacingOccurrences(of: "_", with: " ").capitalized
    }
}
