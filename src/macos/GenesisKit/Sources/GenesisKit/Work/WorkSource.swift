import Foundation
import GenesisKitBase
import os

private let workSourceLog = Logger(subsystem: "genesiskit", category: "work.source")

// The hub's Work screen (work-items P8): the open handoffs of a project with their tasks, the spotted items, the items
// reopened with nobody working on them, and who hears about each kind of change. The data comes from the `work` area of
// the actions service through the generated client.

public struct WorkPairingValue: Identifiable, Equatable, Sendable, Decodable {
    public enum State: String, Decodable, Sendable {
        case synced = "in-sync"
        case pending, held, drift, failed
    }

    public enum DriftDirection: String, Decodable, Sendable {
        case local, remote
    }

    public var connector: String
    public var displayName: String?
    public var enabled: Bool
    public var remoteKey: String
    public var state: State
    public var driftDirection: DriftDirection?
    public var note: String?
    public var id: String { connector }

    public init(connector: String, displayName: String? = nil, remoteKey: String, state: State,
                driftDirection: DriftDirection? = nil, note: String? = nil, enabled: Bool = true) {
        self.connector = connector; self.displayName = displayName; self.remoteKey = remoteKey
        self.state = state; self.driftDirection = driftDirection; self.note = note
        self.enabled = enabled
    }
}

/// One item as a row.
public struct WorkRowValue: Identifiable, Equatable, Sendable, Decodable {
    public var ref: String
    public var state: String
    public var type: String
    public var severity: String?
    public var worker: String?
    public var title: String
    public var project: String?
    public var slot: String?
    public var pairings: [WorkPairingValue]?
    /// Who should do it (`fields.assignee`): known before anyone claims it. The worker is who claimed it.
    public var assignee: String?
    /// The MRs, PRs and ADO work items recorded as blocking it (`fields.blockers`).
    public var outsideBlockers: Int?
    /// Where an integration found it.
    public var origin: WorkOriginValue?
    /// Its due day (YYYY-MM-DD), when the read asked for it.
    public var due: String?
    /// When it last changed and when it was made (ISO moments): the list read gives `updated`, an outline node both.
    public var updated: String?
    public var created: String?
    /// Its revision, when the read asked for it: a write names it so a later change is not overwritten.
    public var rev: Int?
    /// On a row of the items an event ended: when, and whether a reopen messages a session.
    public var eventEnded: String?
    public var reopenTells: Bool?
    public var id: String { ref }

    public init(ref: String, state: String, type: String, severity: String? = nil, worker: String? = nil,
                title: String, project: String? = nil, slot: String? = nil, pairings: [WorkPairingValue]? = nil,
                assignee: String? = nil, outsideBlockers: Int? = nil, origin: WorkOriginValue? = nil,
                due: String? = nil, updated: String? = nil, created: String? = nil, rev: Int? = nil,
                eventEnded: String? = nil, reopenTells: Bool? = nil) {
        self.ref = ref; self.state = state; self.type = type; self.severity = severity
        self.worker = worker; self.title = title; self.project = project; self.slot = slot
        self.pairings = pairings; self.assignee = assignee; self.outsideBlockers = outsideBlockers
        self.origin = origin; self.due = due; self.updated = updated; self.created = created; self.rev = rev
        self.eventEnded = eventEnded; self.reopenTells = reopenTells
    }

    /// The states of an open item: the ones "Move to" offers.
    public static let openStates = ["spotted", "open", "active", "fixed", "reopened"]
    public var isOpen: Bool { Self.openStates.contains(state) }
}

/// An open handoff or epic with its members.
public struct WorkContainerValue: Identifiable, Equatable, Sendable, Decodable {
    public var ref: String
    public var type: String
    public var state: String
    public var title: String
    public var open: Int
    public var total: Int
    public var members: [WorkRowValue]
    public var pairings: [WorkPairingValue]?
    public var id: String { ref }

    public init(ref: String, type: String, state: String, title: String, open: Int, total: Int, members: [WorkRowValue],
                pairings: [WorkPairingValue]? = nil) {
        self.ref = ref; self.type = type; self.state = state; self.title = title
        self.open = open; self.total = total; self.members = members; self.pairings = pairings
    }

    var progressLabel: String {
        guard total > 0 else { return "No tasks" }
        guard open == 0 else { return "\(open) of \(total) open" }
        let allDone = members.count == total && members.allSatisfy { $0.state == "done" }
        return "\(Plural.count(total, "task")) \(allDone ? "done" : "closed")"
    }
}

/// An item that waits for a look: spotted, or reopened with nobody working on it.
public struct WorkTriageValue: Identifiable, Equatable, Sendable, Decodable {
    public var ref: String
    public var group: String
    public var type: String
    public var state: String
    public var title: String
    public var `where`: String?
    public var why: String?
    public var userSees: String?
    public var severity: String?
    public var spottedBy: String?
    /// The harness of the session that spotted it (`claude`, `codex`, `grok`), when a session did.
    public var spottedHarness: String?
    /// When the item was made, as the store wrote it (ISO 8601).
    public var createdTs: String?
    public var worker: String?
    public var pairings: [WorkPairingValue]?
    /// Where an integration found it.
    public var origin: WorkOriginValue?
    public var id: String { ref }

    public init(ref: String, group: String, type: String, state: String, title: String, where: String? = nil,
                why: String? = nil, userSees: String? = nil, severity: String? = nil, spottedBy: String? = nil,
                spottedHarness: String? = nil, createdTs: String? = nil, worker: String? = nil,
                pairings: [WorkPairingValue]? = nil, origin: WorkOriginValue? = nil) {
        self.ref = ref; self.group = group; self.type = type; self.state = state; self.title = title
        self.where = `where`; self.why = why; self.userSees = userSees; self.severity = severity
        self.spottedBy = spottedBy; self.spottedHarness = spottedHarness; self.createdTs = createdTs
        self.worker = worker; self.pairings = pairings; self.origin = origin
    }

    /// Who spotted it and when, as a triage row shows it. The source line already names an integration.
    var spotter: WorkRowOrigin? {
        guard origin == nil else { return WorkRowOrigin(createdTs: createdTs) }
        guard spottedBy != nil || spottedHarness != nil || createdTs != nil else { return nil }
        return WorkRowOrigin(by: spottedBy, harness: spottedHarness, createdTs: createdTs)
    }
}

/// Who made a triage item and when: the row's last facts, as on the web's triage list.
struct WorkRowOrigin: Equatable, Sendable {
    var by: String?
    var harness: String?
    var createdTs: String?

    var tooltip: String {
        let agent = harness.map { Harness(rawValue: $0.lowercased())?.label ?? $0 }
        let who = [by, agent.map { "in \($0)" }].compactMap { $0 }.joined(separator: " ")
        let when = UsageTime.date(createdTs).map { $0.formatted(date: .abbreviated, time: .shortened) }
        return [who.isEmpty ? nil : "Spotted by \(who)", when].compactMap { $0 }.joined(separator: ", ")
    }
}

/// What the Work screen shows of one project.
public struct WorkSnapshotValue: Equatable, Sendable {
    public var project: String
    public var containers: [WorkContainerValue]
    public var triage: [WorkTriageValue]
    /// The items put away until a day, by ref, with that day (local `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm`). The list
    /// leaves them out until the reader shows them.
    public var snoozed: [String: String]
    /// The project's sprint that holds today, if it has one.
    public var sprint: WorkSprintValue?

    public init(project: String, containers: [WorkContainerValue], triage: [WorkTriageValue],
                snoozed: [String: String] = [:], sprint: WorkSprintValue? = nil) {
        self.project = project; self.containers = containers; self.triage = triage
        self.snoozed = snoozed; self.sprint = sprint
    }

    public var spotted: [WorkTriageValue] { triage.filter { $0.group == "spotted" } }
    public var reopened: [WorkTriageValue] { triage.filter { $0.group == "reopened-no-worker" } }
    /// Items an agent fixed that wait for the owner's confirm (the state fixed).
    public var awaitingConfirm: [WorkTriageValue] { triage.filter { $0.group == "awaits-owner" } }
    public var openHandoffs: [WorkContainerValue] { containers.filter { $0.type == "handoff" } }
}

/// A sprint of a project (`work.sprints`): its name and its first and last day (local `YYYY-MM-DD`). Items are not
/// linked to it; the web lists, adds and edits sprints.
public struct WorkSprintValue: Equatable, Sendable, Decodable {
    public var id: String
    public var name: String
    public var start: String
    public var end: String

    public init(id: String, name: String, start: String, end: String) {
        self.id = id; self.name = name; self.start = start; self.end = end
    }
}

/// One cell of the notify grid: who hears about one action on one type, each layer's level, and the layer that decides.
public struct WorkNotifyCell: Identifiable, Equatable, Sendable {
    public struct Layer: Equatable, Sendable {
        public var layer: String
        public var level: String?
        public var wildcard: Bool
        public var rule: WorkNotifyRule?
        public var fallback: String?
        public init(layer: String, level: String?, wildcard: Bool = false, rule: WorkNotifyRule? = nil, fallback: String? = nil) {
            self.layer = layer; self.level = level; self.wildcard = wildcard; self.rule = rule
            self.fallback = fallback
        }
    }

    public var action: String
    public var level: String
    public var from: String
    public var layers: [Layer]
    public var minSeverity: String?
    public var repoPath: String?
    public var builtInLevel: String
    /// False while the repository's file decides the project rule (no project override above it).
    public var writable: Bool { writable(at: .project) }
    /// A hub or widget override is applied after the repository's file, so that file never locks it.
    public func writable(at scope: WorkNotifyScope) -> Bool {
        if scope.surface != nil { return true }
        let repo = layers.first { $0.layer == "config.repo" }?.level != nil
        let project = layers.first { $0.layer == "config.project" }?.level != nil
        return !repo || project
    }
    /// The level of the rule a write at this scope edits: the scope's own layer, or what that layer inherits from the
    /// layers under it when it sets none. The hub and the widget never see each other's override.
    public func level(at scope: WorkNotifyScope) -> String {
        let order = WorkNotifyScope.layerOrder
        let rank = order.firstIndex(of: scope.layer) ?? 0
        let visible = layers.compactMap { entry -> (index: Int, level: String)? in
            guard let level = entry.level, let index = order.firstIndex(of: entry.layer), index <= rank,
                  !entry.layer.hasPrefix("surface.") || entry.layer == scope.layer else { return nil }
            return (index, level)
        }
        return visible.max { $0.index < $1.index }?.level ?? builtInLevel
    }
    /// The strongest rule left when the concrete override at this scope is removed.
    public func inheriting(_ scope: WorkNotifyScope) -> (level: String, layer: String) {
        let removed = scope.layer
        for entry in layers.reversed() {
            let value = entry.layer == removed && !entry.wildcard ? entry.fallback : entry.level
            if let value { return (value, entry.layer) }
        }
        return (builtInLevel, "default")
    }
    public var id: String { action }

    public init(action: String, level: String, from: String, layers: [Layer],
                minSeverity: String? = nil, repoPath: String? = nil, builtInLevel: String = "list") {
        self.action = action; self.level = level; self.from = from; self.layers = layers
        self.minSeverity = minSeverity; self.repoPath = repoPath; self.builtInLevel = builtInLevel
    }
}

public struct WorkNotifyRow: Identifiable, Equatable, Sendable {
    public var type: String
    public var cells: [WorkNotifyCell]
    public var id: String { type }

    public init(type: String, cells: [WorkNotifyCell]) { self.type = type; self.cells = cells }
}

/// A write the screen offers on one item.
public enum WorkScreenAction: Equatable, Sendable {
    case claim(ref: String)
    case release(ref: String)
    case comment(ref: String, text: String)
    case accept(ref: String)
    case drop(ref: String, why: String)
    case finish(ref: String, proof: String, commits: [String] = [])
    case reopen(ref: String, why: String)
    case addMember(ref: String, handoff: String)
    // A tree member can belong to another project. Its own settings decide which connector gets the push.
    case unpair(ref: String, connector: String, project: String? = nil)
    case sync(ref: String, project: String? = nil)
    /// A new parent for the item, or none, and its place beside a sibling: right after `after` or right before
    /// `before`. The service refuses the item itself and every item below it.
    case move(ref: String, parent: WorkParentChoice, before: String? = nil, after: String? = nil)
    /// A new item below `parent`.
    case addChild(parent: String, title: String, type: String)
    /// The owner's confirm of items an agent fixed: each becomes done and keeps the agent's proof. One call for all.
    case confirm(refs: [String])
    /// Several spotted items accepted in one call (a multi-row selection).
    case acceptMany(refs: [String])
    /// Several items dropped with one reason in one call (a multi-row selection).
    case dropMany(refs: [String], why: String)
    /// The item's own tags, all of them: the store keeps the tags its state sets.
    case setTags(ref: String, tags: [String])
    /// A new item with the fields of the create sheet. It has no ref until the store answers; its parent stands in.
    case create(WorkNewItem)
    /// Fields of the item's wait or close check.
    case edit(ref: String, edit: WorkItemEdit)
    /// A one-shot trigger on the item.
    case trigger(WorkTriggerRequest)
    /// A trigger taken off the item before it fires; the journal keeps it.
    case untrigger(ref: String, id: String)
    /// The item put away until a day (local `YYYY-MM-DD`): a wait on the owner and a date trigger that ends it. A
    /// second snooze moves the day.
    case snooze(ref: String, until: String)
    /// A snooze ended now: its wait and its date trigger go.
    case unsnooze(ref: String)
    /// An MR, a PR or an ADO work item that blocks the item. Without a kind the store reads it from the address.
    case block(ref: String, target: String, kind: String? = nil, note: String? = nil)
    /// An outside blocker taken off by its id, its address or its label, with the triggers it armed.
    case unblock(ref: String, blocker: String)
    /// An accepted item taken back to spotted.
    case unaccept(ref: String)
    /// The due day (local `YYYY-MM-DD`), or none.
    case setDue(ref: String, day: String?)

    public var ref: String {
        switch self {
        case let .claim(ref), let .release(ref), let .comment(ref, _), let .accept(ref), let .drop(ref, _), let .finish(ref, _, _), let .reopen(ref, _),
             let .addMember(ref, _), let .unpair(ref, _, _), let .sync(ref, _), let .move(ref, _, _, _),
             let .addChild(ref, _, _), let .setTags(ref, _), let .edit(ref, _), let .untrigger(ref, _),
             let .snooze(ref, _), let .unsnooze(ref), let .block(ref, _, _, _), let .unblock(ref, _),
             let .unaccept(ref), let .setDue(ref, _): return ref
        case let .trigger(request): return request.ref
        case let .confirm(refs), let .acceptMany(refs), let .dropMany(refs, _): return refs.first ?? ""
        case let .create(item): return item.parent ?? ""
        }
    }

    /// Every item the write touches: the refs of a confirm, none for a new item, else the one item.
    public var refs: [String] {
        switch self {
        case let .confirm(refs), let .acceptMany(refs), let .dropMany(refs, _): return refs
        case .create: return []
        default: break
        }
        return [ref]
    }

    /// The past tense for the notice after the write.
    public var done: String {
        switch self {
        case .claim: return "Claimed"
        case .release: return "Released"
        case .comment: return "Comment added"
        case .accept: return "Accepted"
        case .drop: return "Dropped"
        case .finish: return "Finished"
        case .reopen: return "Reopened"
        case let .addMember(_, handoff): return "Added to \(handoff)"
        case .unpair: return "Unpaired"
        case .sync: return "Pushed"
        case .move(_, .under, _, _): return "Moved"
        case .move(_, .noParent, _, _): return "Parent removed"
        case .addChild: return "Added"
        case .confirm: return "Confirmed"
        case .setTags: return "Tags saved"
        case .create: return "Added"
        case .acceptMany: return "Accepted"
        case .dropMany: return "Dropped"
        case let .edit(_, edit): return edit.done
        case .trigger: return "Trigger added"
        case .untrigger: return "Trigger removed"
        case let .snooze(_, until): return "Snoozed until \(WorkWaitWords.day(until))"
        case .unsnooze: return "Unsnoozed"
        case .unaccept: return "Back to spotted"
        case let .setDue(_, day): return day == nil ? "Due day removed" : "Due day saved"
        case .block: return "Blocker added"
        case .unblock: return "Blocker removed"
        }
    }

    var verb: String {
        switch self {
        case .claim: return "claim"
        case .release: return "release"
        case .comment: return "comment on"
        case .accept: return "accept"
        case .drop: return "drop"
        case .finish: return "finish"
        case .reopen: return "reopen"
        case .addMember: return "add to a handoff"
        case .unpair: return "unpair"
        case .sync: return "sync"
        case .move: return "move"
        case .addChild: return "add a child to"
        case .confirm: return "confirm"
        case .setTags: return "save the tags of"
        case .create: return "add"
        case .acceptMany: return "accept"
        case .dropMany: return "drop"
        case let .edit(_, edit): return edit.verb
        case .trigger: return "add a trigger to"
        case .untrigger: return "remove a trigger from"
        case .snooze: return "snooze"
        case .unsnooze: return "unsnooze"
        case .unaccept: return "take back"
        case .setDue: return "set the due day of"
        case .block: return "add a blocker to"
        case .unblock: return "remove a blocker from"
        }
    }
}

/// A write's outcome. A partial sync can push some pairings even when `ok` is false.
public struct WorkActionOutcome: Equatable, Sendable {
    public var ok: Bool
    public var message: String
    /// A connector can complete some pushes before another fails. Preserve the measured outcome on screen.
    public var partial: Bool
    /// The rules a notification write changed, so Undo can put them back.
    public var changes: [WorkNotifyChange]
    /// The ref of the item a create made, so the screen can open it.
    public var created: String?
    /// The refs a confirm or an accept left alone: the store answers ok and skips an item that is no longer waiting.
    public var skipped: [String]
    public init(ok: Bool, message: String, partial: Bool = false, changes: [WorkNotifyChange] = [], created: String? = nil,
                skipped: [String] = []) {
        self.ok = ok; self.message = message; self.partial = partial; self.changes = changes; self.created = created
        self.skipped = skipped
    }
}

/// A new item as the create sheet fills it: the fields of the web's create dialog. Dates are days (`YYYY-MM-DD`).
public struct WorkNewItem: Equatable, Sendable {
    public var type: String
    public var title: String
    public var project: String
    public var parent: String?
    public var severity: String?
    public var tags: [String]
    public var `for`: String?
    public var start: String?
    public var due: String?
    /// Hours.
    public var estimate: Double?
    public var body: String?

    public init(type: String = "task", title: String = "", project: String, parent: String? = nil, severity: String? = nil,
                tags: [String] = [], for: String? = nil, start: String? = nil, due: String? = nil, estimate: Double? = nil,
                body: String? = nil) {
        self.type = type; self.title = title; self.project = project; self.parent = parent; self.severity = severity
        self.tags = tags; self.for = `for`; self.start = start; self.due = due; self.estimate = estimate; self.body = body
    }
}

/// A tag of the registry (`work.tags`) with its counts. Tags compare without case.
public struct WorkTagValue: Identifiable, Equatable, Sendable, Decodable {
    public var name: String
    /// A tag somebody saved in the registry; the others are ad hoc, only used on items.
    public var saved: Bool
    /// The items that carry it, and how many of them are open.
    public var usages: Int
    public var open: Int
    public var note: String?
    public var id: String { name.lowercased() }

    public init(name: String, saved: Bool = false, usages: Int = 0, open: Int = 0, note: String? = nil) {
        self.name = name; self.saved = saved; self.usages = usages; self.open = open; self.note = note
    }

    public static func same(_ lhs: String, _ rhs: String) -> Bool { lhs.caseInsensitiveCompare(rhs) == .orderedSame }
}

public struct WorkActionNotice: Identifiable {
    public let id = UUID()
    public let project: String
    public let ref: String
    public let outcome: WorkActionOutcome
    public let failure: FailureReport?
}

public struct WorkSourceError: LocalizedError, Equatable, Sendable {
    public var message: String
    public init(_ message: String) { self.message = message }
    public var errorDescription: String? { message }
}

public enum WorkSourceEvent: Sendable {
    case localChange, serviceChange, serviceDisconnected
}

/// How many items sit below one, on every level, per state (`Rollup` in src/utils/work/tree.ts).
/// One agent session as `work.sessions` reads it: a session the store names (as a worker, a maker or an assignee) or
/// one this Mac ran lately, by its title, with its harness, project and model, when it last worked and whether a live
/// place answers for it. The session picker lists these, and `WorkSessionFace` names a worker by them.
public struct WorkSessionValue: Identifiable, Equatable, Sendable, Decodable {
    public let sessionId: String
    /// The harness word the store writes ("claude-code", "codex").
    public let harness: String
    /// The harness's own name ("Claude Code"); nil for a word no driver claims.
    public let harnessLabel: String?
    /// The session's title; nil when nobody knows one.
    public let title: String?
    /// The project the session ran in.
    public let project: String?
    public let model: String?
    /// When it was last active; nil when the service sent a moment this build cannot read.
    public let lastAt: Date?
    /// A live place answers for it; nil when it was not asked (older than the window) or nobody can tell.
    public let live: Bool?
    /// How many items name it, as their worker, their maker or their assignee.
    public let items: Int
    /// The projects whose items name it.
    public let projects: [String]
    public var id: String { sessionId }

    public init(sessionId: String, harness: String, harnessLabel: String? = nil, title: String? = nil,
                project: String? = nil, model: String? = nil, lastAt: Date? = nil, live: Bool? = nil, items: Int = 0,
                projects: [String] = []) {
        self.sessionId = sessionId; self.harness = harness; self.harnessLabel = harnessLabel; self.title = title
        self.project = project; self.model = model; self.lastAt = lastAt; self.live = live; self.items = items
        self.projects = projects
    }

    private enum CodingKeys: String, CodingKey {
        case sessionId, harness, harnessLabel, title, project, model, lastAt, live, items, projects
    }

    public init(from decoder: Decoder) throws {
        let box = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = try box.decode(String.self, forKey: .sessionId)
        harness = try box.decode(String.self, forKey: .harness)
        harnessLabel = try box.decodeIfPresent(String.self, forKey: .harnessLabel)
        title = try box.decodeIfPresent(String.self, forKey: .title)
        project = try box.decodeIfPresent(String.self, forKey: .project)
        model = try box.decodeIfPresent(String.self, forKey: .model)
        lastAt = try box.decodeIfPresent(String.self, forKey: .lastAt).flatMap(WorkWaitWords.date)
        live = try box.decodeIfPresent(Bool.self, forKey: .live)
        items = try box.decodeIfPresent(Int.self, forKey: .items) ?? 0
        projects = try box.decodeIfPresent([String].self, forKey: .projects) ?? []
    }
}

public struct WorkRollupValue: Equatable, Sendable, Decodable {
    public var total: Int
    public var open: Int
    public var states: [String: Int]

    public init(total: Int = 0, open: Int = 0, states: [String: Int] = [:]) {
        self.total = total; self.open = open; self.states = states
    }
}

/// One row of a project's plan tree (`OutlineNode` in src/utils/work/tree.ts). The outline lists its nodes in
/// pre-order. An item below two others (its parent and a handoff) has a node in each place, each with its own `key`.
public struct WorkOutlineNodeValue: Identifiable, Equatable, Sendable, Decodable {
    public var ref: String
    public var state: String
    public var type: String
    public var severity: String?
    public var worker: String?
    public var title: String
    public var project: String
    public var slot: String?
    public var parent: String?
    /// The refs from the root to this node, joined by ">".
    public var key: String
    /// The ref of the node above this one; nil for a root.
    public var above: String?
    /// How the node hangs below `above`: "root", "parent" (the plan tree) or "member" (a task of a handoff).
    public var via: String
    public var depth: Int
    /// The plan-tree children, open or closed.
    public var children: Int
    public var rollup: WorkRollupValue
    /// False for a node that the service sent only as the context of a match below it.
    public var match: Bool
    public var rank: String?
    public var tags: [String]
    public var `for`: String?
    public var start: String?
    public var due: String?
    public var estimate: Double?
    public var updatedTs: String
    /// When it was made, and since when it is in its state (ISO moments).
    public var createdTs: String?
    public var stateSinceTs: String?
    /// Who should do it (`fields.assignee`).
    public var assignee: String?
    /// The open items of the store that block it.
    public var blockedBy: Int?
    /// The MRs, PRs and ADO work items recorded as blocking it.
    public var outsideBlockers: Int?
    /// Where an integration found it.
    public var origin: WorkOriginValue?
    public var id: String { key }

    public init(ref: String, state: String = "open", type: String = "task", severity: String? = nil,
                worker: String? = nil, title: String, project: String, slot: String? = nil, parent: String? = nil,
                key: String? = nil, above: String? = nil, via: String = "root", depth: Int = 0, children: Int = 0,
                rollup: WorkRollupValue = .init(), match: Bool = true, rank: String? = nil, tags: [String] = [],
                for: String? = nil, start: String? = nil, due: String? = nil, estimate: Double? = nil,
                updatedTs: String = "", assignee: String? = nil, blockedBy: Int? = nil, outsideBlockers: Int? = nil,
                createdTs: String? = nil, stateSinceTs: String? = nil, origin: WorkOriginValue? = nil) {
        self.ref = ref; self.state = state; self.type = type; self.severity = severity; self.worker = worker
        self.title = title; self.project = project; self.slot = slot; self.parent = parent; self.key = key ?? ref
        self.above = above; self.via = via; self.depth = depth; self.children = children; self.rollup = rollup
        self.match = match; self.rank = rank; self.tags = tags; self.`for` = `for`; self.start = start
        self.due = due; self.estimate = estimate; self.updatedTs = updatedTs
        self.assignee = assignee; self.blockedBy = blockedBy; self.outsideBlockers = outsideBlockers
        self.createdTs = createdTs; self.stateSinceTs = stateSinceTs; self.origin = origin
    }

    /// The node as a list row, for the row views and the filter.
    public var row: WorkRowValue {
        WorkRowValue(ref: ref, state: state, type: type, severity: severity, worker: worker, title: title,
                     project: project, slot: slot, assignee: assignee, outsideBlockers: outsideBlockers,
                     origin: origin, due: due, updated: updatedTs.isEmpty ? nil : updatedTs, created: createdTs)
    }

    /// The refs above this node, root first.
    public var path: [String] { key.split(separator: ">").dropLast().map(String.init) }
}

/// A project's plan tree, in pre-order.
public struct WorkOutlineValue: Equatable, Sendable, Decodable {
    public var project: String?
    public var nodes: [WorkOutlineNodeValue]
    /// The service stopped at its node limit.
    public var truncated: Bool
    /// The levels one read of the service holds (`MAX_DEPTH` in src/utils/work/tree.ts); it cuts below them silently.
    public static let depthLimit = 32
    /// A node at the last level still holds open items below it, so the read left them out.
    public var isDepthCut: Bool { nodes.contains { $0.depth >= Self.depthLimit - 1 && $0.rollup.open > 0 } }

    public init(project: String? = nil, nodes: [WorkOutlineNodeValue], truncated: Bool = false) {
        self.project = project; self.nodes = nodes; self.truncated = truncated
    }
}

/// Where `move` puts an item: below another item, or at the top of the tree with no parent.
public enum WorkParentChoice: Equatable, Sendable {
    case under(String)
    case noParent
}

/// Where the Work screen reads and writes. Tests give a fake; the app gives LiveWorkSource.
@MainActor
public protocol WorkSource: AnyObject {
    func projects() async throws -> [String]
    func snapshot(project: String) async throws -> WorkSnapshotValue
    func list(project: String) async throws -> [WorkRowValue]
    func detail(ref: String) async throws -> WorkItemDetail
    func notify(project: String) async throws -> [WorkNotifyRow]
    /// The plan tree of a project on every level, or the tree below one item when `root` names it.
    func outline(project: String, root: String?) async throws -> WorkOutlineValue
    /// Sets or removes an item's parent (nil keeps it), and places it before or after a sibling.
    func move(ref: String, parent: WorkParentChoice?, before: String?, after: String?) async throws -> WorkActionOutcome
    /// The open items of every project whose words match `query`, at most `limit`, for the "Move to" chooser.
    func findOpen(query: String, limit: Int) async throws -> [WorkRowValue]
    /// The refs of every item below `ref` on any level, handoff members included.
    func below(ref: String) async throws -> [String]
    /// The items an agent fixed that wait for the owner's confirm, of one project or, for nil, of every project.
    func awaitingConfirm(project: String?) async throws -> [WorkRowValue]
    /// The tag registry with its counts: every tag holding `query`, saved ones first; for an empty query every tag.
    func tags(project: String?, query: String) async throws -> [WorkTagValue]
    /// The agent sessions by name, live ones first: those of `project` when one is given, narrowed by `query`.
    func sessions(project: String?, query: String?) async throws -> [WorkSessionValue]
    /// The web's saved documents (`web.labels`, `web.settings`) by key, each as its raw JSON; a key nobody saved is
    /// absent. The screen follows the web's looks and settings through it.
    func uiState(keys: [String]) async throws -> [String: Data]
    /// The triggers of one item with their last check, and the kinds a new trigger may have.
    func triggers(item: String, project: String?) async throws -> WorkTriggers
    /// How often this Mac checks the triggers, and its reminders of a due day and an old wait (the machine file).
    func machine() async throws -> WorkMachineSettings
    /// Writes one setting of this Mac's machine file; the change names the value before, for Undo.
    func setMachine(_ setting: WorkMachineSetting, to value: WorkMachineValue) async throws -> WorkMachineChange
    /// Installs the daemon task that runs the trigger checks on this Mac: the write of `tools work triggers-install`.
    func installTriggers() async throws -> WorkTriggersInstalled
    /// Removes the daemon task that runs the trigger checks on this Mac: the write of `tools work triggers-uninstall`.
    func uninstallTriggers() async throws -> WorkTriggersUninstalled
    func perform(_ action: WorkScreenAction, project: String) async throws -> WorkActionOutcome
    func agents(ref: String, project: String?) async throws -> WorkAgentChoices
    func startAgent(_ request: WorkAgentRequest, project: String?) async throws
    func reminderDraft(who: String, refs: [String], tone: WorkReminderTone, language: WorkReminderLanguage?,
                       project: String?) async throws -> WorkReminderText
    func reminderWrite(who: String, refs: [String], tone: WorkReminderTone, language: WorkReminderLanguage?,
                       project: String?) async throws -> WorkReminderText
    func reminded(who: String, refs: [String], at: String?, expect: String?,
                  project: String?) async throws -> WorkReminderMarks
    func undoEventEnd(ref: String, rev: Int?, project: String?) async throws
    func endedByEvent(project: String?, since: Date) async throws -> [WorkRowValue]
    /// What a state verb would do, without doing it: the store's refusal, or the state the item would have.
    func dryRun(_ action: WorkScreenAction, project: String) async throws -> WorkDryAnswer
    /// Store changes from any writer and the service's connection state.
    func changes() -> AsyncStream<WorkSourceEvent>
    // MARK: - Notify
    func setNotify(project: String?, scope: WorkNotifyScope, type: String, action: String, level: String?) async throws -> WorkActionOutcome
    func restoreNotify(project: String?, scope: WorkNotifyScope, changes: [WorkNotifyChange]) async throws -> WorkActionOutcome
}

/// Where a notification rule is written: the project, every project, or one surface's override for the project.
public enum WorkNotifyScope: String, Sendable, CaseIterable {
    case project, global, hub, widget

    /// The rule layer this scope writes, as the config read names it.
    public var layer: String {
        switch self {
        case .project: return "config.project"
        case .global: return "config.global"
        case .hub: return "surface.hub"
        case .widget: return "surface.widget"
        }
    }

    /// The surface whose override this scope writes (`projects.<p>.surfaces.<surface>.notify`), or nil.
    public var surface: String? {
        switch self {
        case .hub, .widget: return rawValue
        case .project, .global: return nil
        }
    }

    /// The order the rules apply in; a later layer decides over an earlier one.
    public static let layerOrder = ["default", "config.global", "config.repo", "config.project", "surface.hub", "surface.widget"]
}

/// Raw values at the edited layer. Inheritance encodes as an explicit JSON null in the Undo request.
public enum WorkNotifyRule: Codable, Equatable, Sendable {
    case inherit, level(String), threshold(level: String, minSeverity: String)
    private struct Threshold: Codable { let level: String; let minSeverity: String }

    public init(from decoder: Decoder) throws {
        let box = try decoder.singleValueContainer()
        if box.decodeNil() { self = .inherit }
        else if let level = try? box.decode(String.self) { self = .level(level) }
        else {
            let rule = try box.decode(Threshold.self)
            self = .threshold(level: rule.level, minSeverity: rule.minSeverity)
        }
    }
    public func encode(to encoder: Encoder) throws {
        var box = encoder.singleValueContainer()
        switch self {
        case .inherit: try box.encodeNil()
        case .level(let value): try box.encode(value)
        case .threshold(let value, let severity): try box.encode(Threshold(level: value, minSeverity: severity))
        }
    }
}

public struct WorkNotifyChange: Codable, Equatable, Sendable {
    public var path: String
    public var type: String
    public var action: String
    public var from: WorkNotifyRule
    public var to: WorkNotifyRule
    public init(path: String, type: String, action: String, from: WorkNotifyRule, to: WorkNotifyRule) {
        self.path = path; self.type = type; self.action = action; self.from = from; self.to = to
    }
}

// Read-only sources can still be used by the hub and its static previews.
public extension WorkSource {
    func setNotify(project: String?, scope: WorkNotifyScope, type: String, action: String, level: String?) async throws -> WorkActionOutcome {
        throw WorkSourceError("This source cannot edit notification rules.")
    }
    func restoreNotify(project: String?, scope: WorkNotifyScope, changes: [WorkNotifyChange]) async throws -> WorkActionOutcome {
        throw WorkSourceError("This source cannot restore notification rules.")
    }
    func installTriggers() async throws -> WorkTriggersInstalled {
        throw WorkSourceError("This source cannot install the trigger checks.")
    }
    func uninstallTriggers() async throws -> WorkTriggersUninstalled {
        throw WorkSourceError("This source cannot uninstall the trigger checks.")
    }
}

extension WorkSource {
    public func list(project: String) async throws -> [WorkRowValue] {
        throw WorkSourceError("This source cannot read the project index.")
    }

    /// A source without a plan tree has an empty one, so the list keeps its epics in their own section.
    public func outline(project: String, root: String?) async throws -> WorkOutlineValue {
        WorkOutlineValue(project: project, nodes: [])
    }

    public func move(ref: String, parent: WorkParentChoice?, before: String?, after: String?) async throws -> WorkActionOutcome {
        throw WorkSourceError("This source cannot move items.")
    }

    public func findOpen(query: String, limit: Int) async throws -> [WorkRowValue] {
        throw WorkSourceError("This source cannot search every project.")
    }

    public func below(ref: String) async throws -> [String] {
        throw WorkSourceError("This source cannot read the items below an item.")
    }

    public func awaitingConfirm(project: String?) async throws -> [WorkRowValue] {
        throw WorkSourceError("This source cannot read the items that wait for a confirm.")
    }

    /// The tag registry: every tag with `query` in its name, saved ones first; an empty query lists every tag.
    public func tags(project: String?, query: String) async throws -> [WorkTagValue] {
        throw WorkSourceError("This source cannot read the tag registry.")
    }

    public func sessions(project: String?, query: String?) async throws -> [WorkSessionValue] {
        throw WorkSourceError("This source cannot read the sessions.")
    }

    public func dryRun(_ action: WorkScreenAction, project: String) async throws -> WorkDryAnswer {
        throw WorkSourceError("This source cannot judge a change before it runs.")
    }

    public func uiState(keys: [String]) async throws -> [String: Data] {
        throw WorkSourceError("This source cannot read the web's saved settings.")
    }

    public func triggers(item: String, project: String?) async throws -> WorkTriggers {
        throw WorkSourceError("This source cannot read the triggers.")
    }

    public func machine() async throws -> WorkMachineSettings {
        throw WorkSourceError("This source cannot read the settings of this Mac.")
    }

    public func setMachine(_ setting: WorkMachineSetting, to value: WorkMachineValue) async throws -> WorkMachineChange {
        throw WorkSourceError("This source cannot change the settings of this Mac.")
    }
}

/// The `work` area through the generated client. Each answer is an `ActionOutcome` around the method's reply; it is
/// encoded once and read into the screen's own small models, so the views never name the generated types.
@MainActor
public final class LiveWorkSource: WorkSource {
    private let rpc: GenesisToolsRPC
    private let walPath: String

    public init(rpc: GenesisToolsRPC? = nil,
                walPath: String = GenesisToolsHome.path("work/work.db-wal")) {
        self.rpc = rpc ?? .shared
        self.walPath = walPath
    }

    public func projects() async throws -> [String] {
        let names: [String] = try reply(await rpc.work.projects(WorkProjectsParams()))
        return names.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
    }

    public func snapshot(project: String) async throws -> WorkSnapshotValue {
        let call = WorkTreeParamsCall(project: project)
        async let tree = rpc.work.tree(WorkTreeParams(project: project, call: call))
        async let triage = rpc.work.triage(WorkTriageParams(project: project, call: WorkTriageParamsCall(project: project)))
        async let snoozed = rpc.work.list(Self.snoozedParams(project: project))
        async let sprints = rpc.work.sprints(WorkSprintsParams(project: project, current: true, call: .init(project: project)))
        // A service without sprints still gives the list; the sprint line then stays away.
        let sprint = try? await sprints
        return try await assembleSnapshot(project: project, tree: tree, triage: triage, snoozed: snoozed, sprints: sprint)
    }

    private nonisolated func assembleSnapshot(project: String, tree: WorkTreeResult, triage: WorkTriageResult,
                                              snoozed: WorkListResult, sprints: WorkSprintsResult?) async throws -> WorkSnapshotValue {
        struct Snoozed: Decodable { struct Wait: Decodable { var until: String? }; var ref: String; var waiting: Wait? }
        struct Sprints: Decodable { var sprints: [WorkSprintValue] }
        let treeData: TreeData = try reply(tree)
        let rows: [WorkTriageValue] = try reply(triage)
        let away: [Snoozed] = try reply(snoozed)
        let sprint: Sprints? = sprints.flatMap { try? reply($0) }
        return WorkSnapshotValue(project: project, containers: treeData.containers, triage: rows,
                                 snoozed: Dictionary(away.compactMap { row in row.waiting?.until.map { (row.ref, $0) } },
                                                     uniquingKeysWith: { first, _ in first }),
                                 sprint: sprint?.sprints.first)
    }

    /// The items of the project put away until a later day, with that day: the list leaves them out and counts them.
    static func snoozedParams(project: String) -> WorkListParams {
        WorkListParams(project: project, snoozed: .value2, fields: ["ref", "waiting"], limit: 5000,
                       call: .init(project: project))
    }

    public func detail(ref: String) async throws -> WorkItemDetail {
        let span = PerfSpans.begin("work.detail.load", awaits: true)
        defer { span.end() }
        return try reply(await rpc.work.show(WorkShowParams(ref: ref)))
    }

    // MARK: - Find

    public func list(project: String) async throws -> [WorkRowValue] {
        let span = PerfSpans.begin("work.index.load", awaits: true)
        defer { span.end() }
        // The wire's list row has no `created` (src/utils/work/wire.ts): a row's creation comes from the outline.
        let fields = ["ref", "state", "type", "severity", "worker", "title", "project", "slot", "assignee", "due",
                      "updated"]
        let rows: [WorkRowValue] = try await listRows(project: project, fields: fields, ref: { $0.ref })
        // The archive reads from newest to oldest.
        return Array(rows.reversed())
    }

    public func findOpen(query: String, limit: Int) async throws -> [WorkRowValue] {
        let span = PerfSpans.begin("work.move.find", awaits: true)
        defer { span.end() }
        return try reply(await rpc.work.list(Self.findOpenParams(query: query, limit: limit)))
    }

    public func below(ref: String) async throws -> [String] {
        struct Row: Decodable { var ref: String }
        let rows: [Row] = try reply(await rpc.work.list(Self.belowParams(ref: ref)))
        return rows.map(\.ref)
    }

    public func tags(project: String?, query: String) async throws -> [WorkTagValue] {
        struct Tags: Decodable { var tags: [WorkTagValue] }
        let data: Tags = try reply(await rpc.work.tags(Self.tagsParams(project: project, query: query)))
        return data.tags
    }

    /// Without a query every tag (the picker shows the saved ones, or all while none is saved); with one, the matches.
    static func tagsParams(project: String?, query: String) -> WorkTagsParams {
        let query = query.trimmingCharacters(in: .whitespaces)
        return WorkTagsParams(project: project, q: query.isEmpty ? nil : query, all: query.isEmpty ? true : nil, limit: 200,
                              call: project.map { WorkTagsParamsCall(project: $0) })
    }

    /// The create sheet's fields as `work.add` takes them; an empty text is left out.
    static func addParams(_ item: WorkNewItem) throws -> WorkAddParams {
        guard let type = WorkAddParamsType(rawValue: item.type) else { throw WorkSourceError("Choose a known work type.") }
        let severity = try item.severity.map { value in
            guard let severity = WorkAddParamsSeverity(rawValue: value) else { throw WorkSourceError("Choose a known severity.") }
            return severity
        }
        func text(_ value: String?) -> String? {
            guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
            return value
        }
        return WorkAddParams(title: item.title.trimmingCharacters(in: .whitespacesAndNewlines), type: type,
                             parent: text(item.parent), for: text(item.for), body: text(item.body),
                             tags: item.tags.isEmpty ? nil : item.tags, severity: severity, start: text(item.start),
                             due: text(item.due), estimate: item.estimate, call: .init(project: item.project))
    }

    /// Every project (no `project`), the open states only, matched by the service's word search.
    static func findOpenParams(query: String, limit: Int) -> WorkListParams {
        WorkListParams(q: query, state: WorkRowValue.openStates.compactMap(WorkListParamsStateItem.init(rawValue:)),
                       fields: ["ref", "state", "type", "title", "project"], limit: limit)
    }

    public func awaitingConfirm(project: String?) async throws -> [WorkRowValue] {
        let span = PerfSpans.begin("work.awaiting.load", awaits: true)
        defer { span.end() }
        return try reply(await rpc.work.list(Self.awaitingParams(project: project)))
    }

    /// The state fixed, of one project or of every project.
    static func awaitingParams(project: String?) throws -> WorkListParams {
        guard let fixed = WorkListParamsStateItem(rawValue: "fixed") else {
            throw WorkSourceError("This build of the Work service has no state fixed.")
        }
        return WorkListParams(project: project, state: [fixed],
                              fields: ["ref", "state", "type", "title", "project", "worker", "origin"],
                              limit: 200, call: project.map { WorkListParamsCall(project: $0) })
    }

    public func undoEventEnd(ref: String, rev: Int?, project: String?) async throws {
        let _: ReopenData = try reply(await rpc.work.reopen(WorkReopenParams(
            ref: ref, why: "Undo: it is not done yet.", ifRev: rev, call: .init(project: project))))
    }

    public func endedByEvent(project: String?, since: Date) async throws -> [WorkRowValue] {
        guard let done = WorkListParamsStateItem(rawValue: "done") else {
            throw WorkSourceError("This build of the Work service has no state done.")
        }
        let moment = ISO8601DateFormatter().string(from: since)
        return try reply(await rpc.work.list(WorkListParams(
            project: project, state: [done], since: moment,
            fields: ["ref", "state", "type", "title", "project", "origin", "rev", "eventEnded", "reopenTells"],
            limit: 200, byEvent: true,
            call: project.map { WorkListParamsCall(project: $0) })))
    }

    /// The most rows one read of the items below an item gives. The service cannot page this query, so a full page
    /// may be cut short.
    public static let belowLimit = 5000

    /// Every level below `ref`, handoff members included, in one page of the service's largest size.
    static func belowParams(ref: String) -> WorkListParams {
        WorkListParams(under: ref, deep: true, fields: ["ref"], limit: belowLimit)
    }

    private func listRows<Row: Decodable>(project: String? = nil, fields: [String],
                                          ref: (Row) -> String?) async throws -> [Row] {
        let limit = 5000
        let call = project.map { WorkListParamsCall(project: $0) }
        var rows: [Row] = []
        var after: String?
        repeat {
            try Task.checkCancellation()
            let page: [Row] = try reply(await rpc.work.list(.init(project: project, fields: fields, limit: limit,
                                                                  after: after, call: call)))
            rows.append(contentsOf: page)
            if page.count < limit { return rows }
            guard let last = page.last.flatMap(ref), last != after else {
                throw WorkSourceError("The Work service could not advance the index past the last item.")
            }
            after = last
        } while true
    }

    // MARK: - Sessions and the web's saved settings

    public func sessions(project: String?, query: String?) async throws -> [WorkSessionValue] {
        let span = PerfSpans.begin("work.sessions.load", awaits: true)
        defer { span.end() }
        struct Sessions: Decodable { var sessions: [WorkSessionValue] }
        let data: Sessions = try reply(await rpc.work.sessions(Self.sessionsParams(project: project, query: query)))
        return data.sessions
    }

    /// The sessions of one project, or of the store and this Mac; a blank query asks for all of them.
    static func sessionsParams(project: String?, query: String?) -> WorkSessionsParams {
        let query = query?.trimmingCharacters(in: .whitespacesAndNewlines)
        return WorkSessionsParams(project: project, q: query?.isEmpty == false ? query : nil,
                                  call: project.map { WorkSessionsParamsCall(project: $0) })
    }

    public func uiState(keys: [String]) async throws -> [String: Data] {
        guard !keys.isEmpty else { return [:] }
        let span = PerfSpans.begin("work.ui.load", awaits: true)
        defer { span.end() }
        let data: UiValues = try reply(await rpc.work.uiGet(WorkUiGetParams(keys: keys)))
        return try Self.documents(data)
    }

    /// The saved documents of `ui.get` by key: each value as the JSON it was saved as. A key nobody saved is absent.
    private struct UiValues: Decodable {
        struct Entry: Decodable { var value: GenesisToolsJSON }
        var values: [String: Entry?]
    }

    private nonisolated static func documents(_ data: UiValues) throws -> [String: Data] {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        var documents: [String: Data] = [:]
        for (key, entry) in data.values {
            guard let entry else { continue }
            documents[key] = try encoder.encode(entry.value)
        }
        return documents
    }

    // MARK: - Plan tree

    public func outline(project: String, root: String?) async throws -> WorkOutlineValue {
        let span = PerfSpans.begin("work.outline.load", awaits: true)
        defer { span.end() }
        // Every level up to the deepest the service reads. The node limit stays the service's own.
        // Snoozed items come too: the screen leaves them out by itself, so showing them reads nothing again.
        return try reply(await rpc.work.outline(Self.outlineParams(project: project, root: root)))
    }

    static func outlineParams(project: String, root: String?) -> WorkOutlineParams {
        WorkOutlineParams(project: project, root: root, depth: WorkOutlineValue.depthLimit, snoozed: .value1,
                          call: .init(project: project))
    }

    public func move(ref: String, parent: WorkParentChoice?, before: String?, after: String?) async throws -> WorkActionOutcome {
        let done = parent.map { WorkScreenAction.move(ref: ref, parent: $0).done } ?? "Moved"
        return try Self.outcome(decode(await rpc.work.move(Self.moveParams(ref: ref, parent: parent, before: before,
                                                                           after: after, project: nil))), done: done)
    }

    static func moveParams(ref: String, parent: WorkParentChoice?, before: String?, after: String?,
                                   project: String?) -> WorkMoveParams {
        // An absent parent keeps the one the item has; an explicit null removes it.
        let target: GenesisToolsNullable<String>? = parent.map { choice in
            switch choice {
            case let .under(parent): return .value(parent)
            case .noParent: return .null
            }
        }
        return WorkMoveParams(ref: ref, parent: target, before: before, after: after,
                              call: project.map { WorkMoveParamsCall(project: $0) })
    }

    public func notify(project: String) async throws -> [WorkNotifyRow] {
        let result = try await rpc.work.config(WorkConfigParams(project: project, call: .init(project: project)))
        return try await notifyRows(from: result)
    }

    private nonisolated func notifyRows(from result: WorkConfigResult) async throws -> [WorkNotifyRow] {
        let data: ConfigData = try reply(result)
        return data.rows.map { row in
            WorkNotifyRow(type: row.type, cells: row.notify.map { cell in
                let data = cell.editor ?? cell.resolved
                return WorkNotifyCell(action: cell.action, level: data.level, from: data.from,
                               layers: data.layers.map { .init(layer: $0.layer, level: $0.value,
                                                                wildcard: $0.wildcard ?? false, rule: $0.rule, fallback: $0.fallback) },
                               minSeverity: data.minSeverity, repoPath: data.repoPath,
                               builtInLevel: data.builtInLevel ?? "list")
            })
        }
    }

    // MARK: - Notify
    public func setNotify(project: String?, scope: WorkNotifyScope, type: String, action: String,
                          level: String?) async throws -> WorkActionOutcome {
        guard let type = WorkConfigSetParamsNotifyType(rawValue: type),
              let action = WorkConfigSetParamsNotifyAction(rawValue: action) else {
            throw WorkSourceError("Choose a known work type and change.")
        }
        let choice = level.flatMap(WorkConfigSetParamsNotifyLevel.init(rawValue:))
        guard level == nil || choice != nil else { throw WorkSourceError("Choose a known notification level.") }
        return try await changeNotify(.init(scope: scope == .global ? .value1 : .value0, project: project,
                                             surface: Self.surface(scope),
                                             notify: .init(type: type, action: action, level: choice), call: .init(project: project)))
    }

    public func restoreNotify(project: String?, scope: WorkNotifyScope, changes: [WorkNotifyChange]) async throws -> WorkActionOutcome {
        let restore = try JSONDecoder().decode([WorkConfigSetParamsRestoreItem].self, from: JSONEncoder().encode(changes))
        return try await changeNotify(.init(scope: scope == .global ? .value1 : .value0, project: project,
                                             surface: Self.surface(scope), restore: restore, call: .init(project: project)))
    }

    private static func surface(_ scope: WorkNotifyScope) -> WorkConfigSetParamsSurface? {
        scope.surface.flatMap(WorkConfigSetParamsSurface.init(rawValue:))
    }

    private func changeNotify(_ params: WorkConfigSetParams) async throws -> WorkActionOutcome {
        struct Changes: Decodable { var changed: [WorkNotifyChange] }
        let data: Changes = try reply(await rpc.work.configSet(params))
        return WorkActionOutcome(ok: true, message: data.changed.isEmpty ? "The rules already match" : "Notification rules updated",
                                 changes: data.changed)
    }

    public func perform(_ action: WorkScreenAction, project: String) async throws -> WorkActionOutcome {
        let outcome: Envelope<IgnoredData>
        switch action {
        case let .claim(ref):
            outcome = try decode(await rpc.work.claim(.init(ref: ref, call: .init(project: project))))
        case let .release(ref):
            outcome = try decode(await rpc.work.release(.init(ref: ref, call: .init(project: project))))
        case let .comment(ref, text):
            outcome = try decode(await rpc.work.comment(.init(ref: ref, text: text, call: .init(project: project))))
        case let .accept(ref):
            return try Self.checked(decode(await rpc.work.accept(WorkAcceptParams(refs: [ref], call: .init(project: project)))),
                                    becomes: "open", done: action.done)
        case let .drop(ref, why):
            outcome = try decode(await rpc.work.drop(WorkDropParams(refs: [ref], why: why, call: .init(project: project))))
        case let .finish(ref, proof, commits):
            outcome = try decode(await rpc.work.finish(WorkFinishParams(ref: ref, proof: proof,
                                                                        commits: commits.isEmpty ? nil : commits, call: .init(project: project))))
        case let .reopen(ref, why):
            let result: ReopenData = try reply(await rpc.work.reopen(WorkReopenParams(ref: ref, why: why, call: .init(project: project))))
            return WorkActionOutcome(ok: true, message: result.message)
        case let .addMember(ref, handoff):
            outcome = try decode(await rpc.work.addMember(WorkAddMemberParams(refs: [ref], to: handoff, call: .init(project: project))))
        case let .unpair(ref, connector, itemProject):
            let params = WorkUnpairParams(ref: ref, connector: connector, call: .init(project: itemProject ?? project))
            let result: UnpairData = try reply(await rpc.work.unpair(params))
            let message = result.removed ? "Unpaired" : "Already unpaired"
            return WorkActionOutcome(ok: true, message: message)
        case let .move(ref, parent, before, after):
            outcome = try decode(await rpc.work.move(Self.moveParams(ref: ref, parent: parent, before: before,
                                                                     after: after, project: project)))
        case let .confirm(refs):
            return try Self.checked(decode(await rpc.work.confirm(WorkConfirmParams(refs: refs, call: .init(project: project)))),
                                    becomes: "done", done: action.done)
        case let .setTags(ref, tags):
            outcome = try decode(await rpc.work.edit(WorkEditParams(ref: ref, tags: tags, call: .init(project: project))))
        case let .acceptMany(refs):
            return try Self.checked(decode(await rpc.work.accept(WorkAcceptParams(refs: refs, call: .init(project: project)))),
                                    becomes: "open", done: action.done)
        case let .dropMany(refs, why):
            outcome = try decode(await rpc.work.drop(WorkDropParams(refs: refs, why: why, call: .init(project: project))))
        case let .create(item):
            struct Added: Decodable { struct Item: Decodable { var id: String }; var items: [Item] }
            let added: Added = try reply(await rpc.work.add(Self.addParams(item)))
            return WorkActionOutcome(ok: true, message: action.done, created: added.items.first?.id)
        case let .addChild(parent, title, type):
            guard let kind = WorkAddParamsType(rawValue: type) else { throw WorkSourceError("Choose a known work type.") }
            outcome = try decode(await rpc.work.add(WorkAddParams(title: title, type: kind, parent: parent,
                                                                  call: .init(project: project))))
        case let .edit(ref, edit):
            outcome = try decode(await rpc.work.edit(Self.editParams(ref: ref, edit: edit, project: project)))
        case let .trigger(request):
            guard let effect = WorkTriggerParamsEffect(rawValue: request.effect) else {
                throw WorkSourceError("Choose what a firing does.")
            }
            outcome = try decode(await rpc.work.trigger(WorkTriggerParams(ref: request.ref, target: request.target,
                                                                          kind: request.kind, on: request.on,
                                                                          arg: request.arg, effect: effect,
                                                                          call: .init(project: project))))
        case let .untrigger(ref, id):
            outcome = try decode(await rpc.work.untrigger(WorkUntriggerParams(ref: ref, id: id, call: .init(project: project))))
        case let .snooze(ref, until):
            outcome = try decode(await rpc.work.snooze(WorkSnoozeParams(ref: ref, until: until, call: .init(project: project))))
        case let .unsnooze(ref):
            outcome = try decode(await rpc.work.unsnooze(WorkUnsnoozeParams(ref: ref, call: .init(project: project))))
        case let .block(ref, target, kind, note):
            outcome = try decode(await rpc.work.block(WorkBlockParams(ref: ref, target: target, kind: kind, note: note,
                                                                      call: .init(project: project))))
        case let .unaccept(ref):
            outcome = try decode(await rpc.work.unaccept(WorkUnacceptParams(refs: [ref], call: .init(project: project))))
        case let .setDue(ref, day):
            let due: GenesisToolsNullable<String> = day.map { .value($0) } ?? .null
            outcome = try decode(await rpc.work.edit(WorkEditParams(ref: ref, due: due, call: .init(project: project))))
        case let .unblock(ref, blocker):
            outcome = try decode(await rpc.work.unblock(WorkUnblockParams(ref: ref, blocker: blocker,
                                                                          call: .init(project: project))))
        case let .sync(ref, itemProject):
            let params = WorkSyncParams(release: ref, call: .init(project: itemProject ?? project))
            let result: SyncData = try reply(await rpc.work.sync(params))
            if result.failed > 0 {
                return WorkActionOutcome(ok: false, message: "\(result.pushed) pushed, \(result.failed) failed. Check the pairing marked Failed.",
                                         partial: true)
            }
            guard result.pushed > 0 else {
                return WorkActionOutcome(ok: false, message: "No enabled connector pushed \(ref)")
            }
            return WorkActionOutcome(ok: true, message: "Pushed to \(Plural.count(result.pushed, "connector"))")
        }
        return Self.outcome(outcome, done: action.done)
    }

    public func dryRun(_ action: WorkScreenAction, project: String) async throws -> WorkDryAnswer {
        let outcome: Envelope<DryData>
        switch action {
        case let .claim(ref):
            outcome = try decode(await rpc.work.claim(.init(ref: ref, call: .init(dryRun: true, project: project))))
        case let .release(ref):
            outcome = try decode(await rpc.work.release(.init(ref: ref, call: .init(dryRun: true, project: project))))
        case let .accept(ref):
            outcome = try decode(await rpc.work.accept(.init(refs: [ref], call: .init(dryRun: true, project: project))))
        case let .unaccept(ref):
            outcome = try decode(await rpc.work.unaccept(.init(refs: [ref], call: .init(dryRun: true, project: project))))
        case let .finish(ref, proof, _):
            outcome = try decode(await rpc.work.finish(.init(ref: ref, proof: proof, call: .init(dryRun: true, project: project))))
        case let .confirm(refs):
            outcome = try decode(await rpc.work.confirm(.init(refs: refs, call: .init(dryRun: true, project: project))))
        case let .drop(ref, why):
            outcome = try decode(await rpc.work.drop(.init(refs: [ref], why: why, call: .init(dryRun: true, project: project))))
        case let .reopen(ref, why):
            outcome = try decode(await rpc.work.reopen(.init(ref: ref, why: why, call: .init(dryRun: true, project: project))))
        default:
            throw WorkSourceError("This change has no dry run.")
        }
        guard let value = outcome.value else {
            return WorkDryAnswer(refusal: outcome.skipped.first?.reason ?? "The work service could not judge it")
        }
        func messages(_ severity: String) -> [String] {
            value.diagnostics.filter { $0.severity == severity }.map(\.message)
        }
        if !value.ok {
            let words = messages("error").joined(separator: " ")
            return WorkDryAnswer(refusal: words.isEmpty ? value.diagnostics.first?.message ?? "The rules refuse it." : words)
        }
        if value.data?.noop == true {
            let words = messages("info").joined(separator: " ")
            return WorkDryAnswer(refusal: words.isEmpty ? "Nothing would change." : words)
        }
        return WorkDryAnswer(becomes: value.data?.items?.first?.state, notes: messages("warning"))
    }

    static func editParams(ref: String, edit: WorkItemEdit, project: String) throws -> WorkEditParams {
        func nullable(_ value: WorkItemEdit.Text?) -> GenesisToolsNullable<String>? {
            switch value {
            case nil: return nil
            case let .set(text): return .value(text)
            case .clear: return .null
            }
        }
        var what: GenesisToolsNullable<WorkEditParamsWaitingWhat>?
        if let raw = edit.waitingWhat {
            guard let kind = WorkEditParamsWaitingWhat(rawValue: raw) else { throw WorkSourceError("Choose what it waits for.") }
            what = .value(kind)
        }
        return WorkEditParams(ref: ref, waitingFor: nullable(edit.waitingFor), waitingWhat: what,
                              waitingNote: nullable(edit.waitingNote), waitingLink: nullable(edit.waitingLink),
                              closeCheck: nullable(edit.closeCheck), closeCheckCommand: nullable(edit.closeCheckCommand),
                              assignee: nullable(edit.assignee), call: .init(project: project))
    }

    public func triggers(item: String, project: String?) async throws -> WorkTriggers {
        try reply(await rpc.work.triggers(WorkTriggersParams(item: item, call: .init(project: project))))
    }

    /// The triggers read of no item: its settings and reminders are this Mac's, the same for every project.
    public func machine() async throws -> WorkMachineSettings {
        try reply(await rpc.work.triggers(WorkTriggersParams(call: .init())))
    }

    public func setMachine(_ setting: WorkMachineSetting, to value: WorkMachineValue) async throws -> WorkMachineChange {
        let answer: WorkMachineReply = try reply(await rpc.work.machineSet(try Self.machineParams(setting, to: value)))
        return WorkMachineChange(setting: setting, from: answer.from.machine, to: answer.to.machine)
    }

    public func installTriggers() async throws -> WorkTriggersInstalled {
        try reply(await rpc.work.triggersInstall(WorkTriggersInstallParams(call: .init())))
    }

    public func uninstallTriggers() async throws -> WorkTriggersUninstalled {
        try reply(await rpc.work.triggersUninstall(WorkTriggersUninstallParams(call: .init())))
    }

    static func machineParams(_ setting: WorkMachineSetting, to value: WorkMachineValue) throws -> WorkMachineSetParams {
        guard let path = WorkMachineSetParamsPath(rawValue: setting.rawValue) else {
            throw WorkSourceError("The work service does not know the setting \(setting.rawValue)")
        }
        // nil travels as null, which removes the setting.
        let sent: WorkMachineSetParamsValue?
        switch value {
        case let .flag(on): sent = .option0(on)
        case let .number(number): sent = .option1(Double(number))
        case let .choice(choice): sent = .option2(choice)
        case .reset: sent = nil
        }
        return WorkMachineSetParams(path: path, value: sent, call: .init())
    }

    private static func outcome(_ outcome: Envelope<IgnoredData>, done: String) -> WorkActionOutcome {
        if let value = outcome.value {
            return value.ok
                ? WorkActionOutcome(ok: true, message: done)
                : WorkActionOutcome(ok: false, message: value.diagnostics.first?.message ?? "The store refused it")
        }
        return WorkActionOutcome(ok: false, message: outcome.skipped.first?.reason ?? "The work service could not run it")
    }

    /// The items a write answers with, each with its state after the write.
    private struct WrittenData: Decodable {
        struct Item: Decodable { var id: String; var state: String }
        var items: [Item]
    }

    /// The outcome of a verb over items that skips the ones it cannot change: the ones that did not reach `state`
    /// are reported as skipped, and an outcome that changed none of them is refused with the store's words.
    nonisolated static func checked(_ written: [(id: String, state: String)], refused: String?, becomes state: String,
                                    done: String) -> WorkActionOutcome {
        let skipped = written.filter { $0.state != state }.map(\.id)
        if !written.isEmpty, skipped.count == written.count {
            return WorkActionOutcome(ok: false, message: refused ?? "Nothing changed: it no longer waits for this.",
                                     skipped: skipped)
        }
        return WorkActionOutcome(ok: true, message: done, skipped: skipped)
    }

    private static func checked(_ envelope: Envelope<WrittenData>, becomes state: String,
                                done: String) -> WorkActionOutcome {
        guard let value = envelope.value, value.ok, let data = value.data else {
            return WorkActionOutcome(ok: false, message: envelope.value?.diagnostics.first?.message
                ?? envelope.skipped.first?.reason ?? "The work service could not run it")
        }
        return checked(data.items.map { ($0.id, $0.state) }, refused: value.diagnostics.first?.message,
                       becomes: state, done: done)
    }

    public func changes() -> AsyncStream<WorkSourceEvent> {
        let rpc = rpc
        let wal = DirectoryWatcher.normalizedEventPath(walPath)
        let directory = (wal as NSString).deletingLastPathComponent
        let config = (directory as NSString).appendingPathComponent("config.json")
        return AsyncStream { continuation in
            // A write through the service sends `work.changed`; a write of the CLI or the MCP tools only touches the
            // store's WAL file, which every write changes (a write after a checkpoint creates it again).
            let events = Task { @MainActor in
                // The event stream ends, with an error, when the service connection closes; the screen then reads as stopped.
                do {
                    for try await _ in rpc.events.workChanged { continuation.yield(.serviceChange) }
                } catch {
                    workSourceLog.notice("work.changed ended: \(error.localizedDescription, privacy: .public)")
                }
                if !Task.isCancelled { continuation.yield(.serviceDisconnected) }
            }
            let watcher = DirectoryWatcher(paths: [directory], latency: 0.3,
                                           accepts: { $0 == wal || $0 == config }) { _ in continuation.yield(.localChange) }
            continuation.onTermination = { _ in
                events.cancel()
                watcher.stop()
            }
        }
    }

    // MARK: Decoding

    private struct Diagnostic: Decodable { var message: String; var severity: String? }
    private struct Skipped: Decodable { var reason: String }
    private struct Reply<D: Decodable>: Decodable {
        var ok: Bool
        var data: D?
        var diagnostics: [Diagnostic]
    }
    private struct Envelope<D: Decodable>: Decodable {
        var status: String
        var value: Reply<D>?
        var skipped: [Skipped]
    }
    private struct IgnoredData: Decodable {}
    private struct DryData: Decodable {
        struct Item: Decodable { var state: String? }
        var noop: Bool?
        var items: [Item]?
    }
    struct ReopenData: Decodable {
        struct Receipt: Decodable { var outcome: String }
        var receipt: Receipt?

        var message: String {
            switch receipt?.outcome {
            case "delivered": return "Reopened. The worker received your reason."
            case "queued": return "Reopened. Your reason is queued for the worker."
            case "nobody-alive": return "Reopened. No worker was available to receive your reason."
            case nil: return "Reopened."
            default: return "Reopened. Delivery to the worker could not be confirmed."
            }
        }
    }
    private struct UnpairData: Decodable { var removed: Bool }
    private struct SyncData: Decodable { var pushed: Int; var failed: Int }
    private struct TreeData: Decodable { var containers: [WorkContainerValue] }
    private struct ConfigData: Decodable {
        struct Row: Decodable {
            struct Notify: Decodable {
                struct Resolved: Decodable {
                    struct Layer: Decodable { var layer: String; var value: String?; var wildcard: Bool?; var rule: WorkNotifyRule?; var fallback: String? }
                    var level: String
                    var from: String
                    var layers: [Layer]
                    var minSeverity: String?
                    var repoPath: String?
                    var builtInLevel: String?
                }
                var action: String
                var resolved: Resolved
                var editor: Resolved?
            }
            var type: String
            var notify: [Notify]
        }
        var rows: [Row]
    }

    public func agents(ref: String, project: String?) async throws -> WorkAgentChoices {
        try reply(await rpc.work.agents(WorkAgentsParams(ref: ref, call: .init(project: project))))
    }

    public func startAgent(_ request: WorkAgentRequest, project: String?) async throws {
        struct Started: Decodable { struct Start: Decodable { let error: String? }; let start: Start? }
        let data: Started = try reply(await rpc.work.startAgent(WorkStartAgentParams(
            ref: request.ref, agent: request.agent, account: request.account, note: request.note,
            folder: request.folder, again: request.again ? true : nil, call: .init(project: project))))
        // A launcher that ran and failed may still have made a session, so the store notes it and the screen says it.
        if let error = data.start?.error { throw WorkSourceError(error) }
    }

    public func reminderDraft(who: String, refs: [String], tone: WorkReminderTone, language: WorkReminderLanguage?,
                              project: String?) async throws -> WorkReminderText {
        try reply(await rpc.work.reminderDraft(WorkReminderDraftParams(
            who: who, refs: refs, tone: WorkReminderDraftParamsTone(rawValue: tone.rawValue),
            language: language.flatMap { WorkReminderDraftParamsLanguage(rawValue: $0.rawValue) },
            call: .init(project: project))))
    }

    public func reminderWrite(who: String, refs: [String], tone: WorkReminderTone, language: WorkReminderLanguage?,
                              project: String?) async throws -> WorkReminderText {
        try reply(await rpc.work.reminderWrite(WorkReminderWriteParams(
            who: who, refs: refs, tone: WorkReminderWriteParamsTone(rawValue: tone.rawValue),
            language: language.flatMap { WorkReminderWriteParamsLanguage(rawValue: $0.rawValue) },
            call: .init(project: project))))
    }

    public func reminded(who: String, refs: [String], at: String?, expect: String?,
                         project: String?) async throws -> WorkReminderMarks {
        try reply(await rpc.work.reminded(WorkRemindedParams(who: who, refs: refs, at: at, expect: expect,
                                                             call: .init(project: project))))
    }

    private nonisolated func decode<D: Decodable, E: Encodable>(_ result: E) throws -> Envelope<D> {
        try JSONDecoder().decode(Envelope<D>.self, from: JSONEncoder().encode(result))
    }

    private nonisolated func reply<D: Decodable, E: Encodable>(_ result: E) throws -> D {
        let outcome: Envelope<D> = try decode(result)
        guard let value = outcome.value else {
            throw WorkSourceError(outcome.skipped.first?.reason ?? "The work service could not answer")
        }
        guard value.ok, let data = value.data else {
            throw WorkSourceError(value.diagnostics.first?.message ?? "The store refused the read")
        }
        return data
    }
}
