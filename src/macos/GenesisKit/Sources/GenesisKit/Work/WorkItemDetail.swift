import Foundation
import GenesisKitBase

/// The selected item from work.show, including its relationships and journal.
public struct WorkItemDetail: Decodable, Equatable, Sendable {
    public struct Item: Decodable, Equatable, Sendable {
        public var id: String
        public var title: String
        public var type: String
        public var state: String
        public var project: String?
        public var body: String?
        public var acceptance: String?
        public var severity: String?
        public var worker: String?
        public var tags: [String]?
        public var rev: Int?
        public var fields: [String: String]?
        public var checkoutPath: String?
        /// Whom the item waits for; nil while it waits for nobody.
        public var wait: WorkWait?
        public var closeCheck: WorkCloseCheck?
        /// The armed one-shot triggers.
        public var triggers: [WorkTriggerDef] = []
        /// `fields.remind`: when the item reminds its owner, and the words of each reminder.
        public var reminders: [WorkReminder] = []
        /// Who should do it (`fields.assignee`); the worker is who claimed it.
        public var assignee: String?
        /// The MRs, PRs and ADO work items recorded as blocking it (`fields.blockers`).
        public var blockers: [WorkBlocker] = []
        /// Where an integration found it (`fields.origin`).
        public var origin: WorkOriginValue?
        /// When it was made, last changed and closed (ISO moments), and who made it.
        public var createdTs: String?
        public var updatedTs: String?
        public var closedTs: String?
        public var createdByLabel: String?
        /// The whole stamp of who claimed it and of who made it, for the session face; `worker` keeps its short label.
        public var workerActor: WorkDetailActor?
        public var createdByActor: WorkDetailActor?

        public init(id: String, title: String, type: String, state: String, project: String? = nil,
                    body: String? = nil, acceptance: String? = nil, severity: String? = nil,
                    worker: String? = nil, tags: [String]? = nil, rev: Int? = nil,
                    fields: [String: String]? = nil, wait: WorkWait? = nil, closeCheck: WorkCloseCheck? = nil,
                    triggers: [WorkTriggerDef] = [], workerActor: WorkDetailActor? = nil,
                    createdByActor: WorkDetailActor? = nil) {
            self.id = id; self.title = title; self.type = type; self.state = state
            self.project = project; self.body = body; self.acceptance = acceptance
            self.severity = severity; self.worker = worker ?? workerActor?.label; self.tags = tags; self.rev = rev
            self.fields = fields
            self.wait = wait; self.closeCheck = closeCheck; self.triggers = triggers
            self.workerActor = workerActor; self.createdByActor = createdByActor
            self.createdByLabel = createdByActor?.label
        }

        /// The fields with a section of their own in the inspector; the others show as text. A value of another shape
        /// stays a text field, so one odd value never hides the item.
        private struct TypedFields: Decodable {
            var waitingFor: WorkWait?
            var closeCheck: WorkCloseCheck?
            var triggers: [WorkTriggerDef]?
            var remind: [WorkReminder]?
            var assignee: String?
            var blockers: [WorkBlocker]?
            var origin: WorkOriginValue?
            /// The keys read here, null ones included; a key whose value did not decode is not among them.
            var read: Set<String> = []

            private enum CodingKeys: String, CodingKey, CaseIterable {
                case waitingFor, closeCheck, triggers, remind, assignee, blockers, origin
            }

            init(from decoder: Decoder) throws {
                let box = try decoder.container(keyedBy: CodingKeys.self)
                var read: Set<String> = []
                func value<T: Decodable>(_ key: CodingKeys) -> T? {
                    guard box.contains(key) else { return nil }
                    guard let value = try? box.decodeIfPresent(T.self, forKey: key) else {
                        if (try? box.decodeNil(forKey: key)) == true { read.insert(key.rawValue) }
                        return nil
                    }
                    read.insert(key.rawValue)
                    return value
                }
                waitingFor = value(.waitingFor)
                closeCheck = value(.closeCheck)
                triggers = value(.triggers)
                remind = value(.remind)
                assignee = value(.assignee)
                blockers = value(.blockers)
                origin = value(.origin)
                self.read = read
            }
        }

        private enum CodingKeys: String, CodingKey {
            case id, title, type, state, project, body, acceptance, severity, worker, tags, rev, fields, createdBy
            case createdTs, updatedTs, closedTs
        }

        public init(from decoder: Decoder) throws {
            let box = try decoder.container(keyedBy: CodingKeys.self)
            id = try box.decode(String.self, forKey: .id)
            title = try box.decode(String.self, forKey: .title)
            type = try box.decode(String.self, forKey: .type)
            state = try box.decode(String.self, forKey: .state)
            project = try box.decodeIfPresent(String.self, forKey: .project)
            struct Origin: Decodable { var repoRoot: String?; var project: String? }
            if let origin = try box.decodeIfPresent(Origin.self, forKey: .createdBy), let project,
               origin.project?.caseInsensitiveCompare(project) == .orderedSame,
               origin.repoRoot?.hasPrefix("/") == true {
                checkoutPath = origin.repoRoot
            }
            createdByActor = (try? box.decodeIfPresent(WorkDetailActor.self, forKey: .createdBy)) ?? nil
            createdByLabel = createdByActor?.label
            createdTs = try? box.decodeIfPresent(String.self, forKey: .createdTs)
            updatedTs = try? box.decodeIfPresent(String.self, forKey: .updatedTs)
            closedTs = try? box.decodeIfPresent(String.self, forKey: .closedTs)
            body = try box.decodeIfPresent(String.self, forKey: .body)
            acceptance = try box.decodeIfPresent(String.self, forKey: .acceptance)
            severity = try box.decodeIfPresent(String.self, forKey: .severity)
            workerActor = try box.decodeIfPresent(WorkDetailActor.self, forKey: .worker)
            worker = workerActor?.label
            tags = try box.decodeIfPresent([String].self, forKey: .tags)
            rev = try box.decodeIfPresent(Int.self, forKey: .rev)
            let typed = try box.decodeIfPresent(TypedFields.self, forKey: .fields)
            wait = typed?.waitingFor
            closeCheck = typed?.closeCheck
            triggers = typed?.triggers ?? []
            reminders = typed?.remind ?? []
            assignee = typed?.assignee
            blockers = typed?.blockers ?? []
            origin = typed?.origin
            let read = typed?.read ?? []
            fields = try box.decodeIfPresent([String: GenesisToolsJSON].self, forKey: .fields)?
                .filter { !read.contains($0.key) }
                .mapValues { $0.workDetailText }
        }
    }

    public struct Ref: Decodable, Equatable, Sendable, Identifiable {
        public var kind: String
        public var other: String
        public var outgoing: Bool
        public var byTitle: String?
        /// Who linked it, whole.
        public var byActor: WorkDetailActor?
        public var id: String { (outgoing ? "out:" : "in:") + kind + ":" + other }

        public init(kind: String, other: String, outgoing: Bool, byTitle: String? = nil, byActor: WorkDetailActor? = nil) {
            self.kind = kind; self.other = other; self.outgoing = outgoing
            self.byTitle = byTitle ?? byActor?.sessionTitle; self.byActor = byActor
        }

        private enum CodingKeys: String, CodingKey { case kind, other, outgoing, byTitle, to, from, by }
        public init(from decoder: Decoder) throws {
            let box = try decoder.container(keyedBy: CodingKeys.self)
            kind = try box.decode(String.self, forKey: .kind)
            outgoing = try box.decodeIfPresent(Bool.self, forKey: .outgoing) ?? box.contains(.to)
            if let value = try box.decodeIfPresent(String.self, forKey: .other) { other = value }
            else { other = try box.decode(String.self, forKey: outgoing ? .to : .from) }
            byActor = try box.decodeIfPresent(WorkDetailActor.self, forKey: .by)
            byTitle = try box.decodeIfPresent(String.self, forKey: .byTitle) ?? byActor?.sessionTitle
        }
    }

    public struct Pointer: Decodable, Equatable, Sendable, Identifiable {
        public var kind: String
        public var target: String
        /// What the pointer is, as `point` saved it beside the target (`meta.label`); nil when nobody named it.
        public var label: String?
        /// Everything the store keeps beside the target (`label`, `title`, `filename`, `mime`).
        public var meta: [String: String]
        public var id: String { kind + ":" + target }
        public init(kind: String, target: String, label: String? = nil, meta: [String: String] = [:]) {
            self.kind = kind; self.target = target; self.meta = meta
            self.label = label ?? meta["label"]
        }

        private enum CodingKeys: String, CodingKey { case kind, target, meta }
        public init(from decoder: Decoder) throws {
            let box = try decoder.container(keyedBy: CodingKeys.self)
            let meta = (try? box.decodeIfPresent([String: GenesisToolsJSON].self, forKey: .meta)) ?? nil
            self.init(kind: try box.decode(String.self, forKey: .kind), target: try box.decode(String.self, forKey: .target),
                      meta: (meta ?? [:]).compactMapValues(\.workDetailString))
        }
    }

    public struct Event: Decodable, Equatable, Sendable, Identifiable {
        public var seq: Int
        public var ts: Date
        public var kind: String
        public var actor: String
        /// Who did it, whole: the session face reads it.
        public var byActor: WorkDetailActor?
        public var summary: String?
        /// The summary is a proof, and a proof is markdown ("[acme/web#12 was merged](https://…)"); the rest is plain words.
        public var summaryIsProof = false
        /// The event's verb and subject, derived from its payload before the view reads it.
        public var action: String
        /// The other item a link names (`linked`, `unlinked`): the history writes its title after the action, so the
        /// row names the item and not its ref.
        public var subject: String?
        public var id: Int { seq }

        public init(seq: Int, ts: Date, kind: String, actor: String, summary: String? = nil,
                    action: String? = nil, byActor: WorkDetailActor? = nil, subject: String? = nil) {
            self.seq = seq; self.ts = ts; self.kind = kind; self.actor = actor; self.summary = summary
            self.byActor = byActor
            self.subject = subject
            self.action = action ?? Self.action(kind, payload: [:])
        }

        private enum CodingKeys: String, CodingKey { case seq, ts, kind, actor, summary, payload }
        public init(from decoder: Decoder) throws {
            let box = try decoder.container(keyedBy: CodingKeys.self)
            seq = try box.decode(Int.self, forKey: .seq)
            let timestamp = try box.decode(String.self, forKey: .ts)
            let fractional = ISO8601DateFormatter()
            fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            guard let date = fractional.date(from: timestamp) ?? ISO8601DateFormatter().date(from: timestamp) else {
                throw DecodingError.dataCorruptedError(forKey: .ts, in: box, debugDescription: "Invalid work event timestamp")
            }
            ts = date
            kind = try box.decode(String.self, forKey: .kind)
            let who = try box.decode(WorkDetailActor.self, forKey: .actor)
            actor = who.label
            byActor = who
            let payload = try box.decodeIfPresent([String: GenesisToolsJSON].self, forKey: .payload) ?? [:]
            let said = try box.decodeIfPresent(String.self, forKey: .summary)
                ?? payload["text"]?.workDetailString ?? payload["why"]?.workDetailString
            // "auto: " marks for the store that an event ended the item (`proofWords` in src/utils/work/triggers/types.ts).
            let proof = payload["proof"]?.workDetailObject?["text"]?.workDetailString
                .map { $0.hasPrefix("auto: ") ? String($0.dropFirst("auto: ".count)) : $0 }
            summary = said ?? proof ?? payload["note"]?.workDetailString
            summaryIsProof = said == nil && proof != nil
            if let measured = payload["measured"]?.workDetailString {
                summary = [summary, measured].compactMap { $0 }.joined(separator: "\n")
            }
            // A firing says what happened and where: "MR !17 was approved" and the MR's address.
            if kind == "triggered", let url = payload["url"]?.workDetailString {
                summary = [summary, url].compactMap { $0 }.joined(separator: "\n")
            }
            if kind == "linked" || kind == "unlinked" {
                subject = payload["to"]?.workDetailString.flatMap { $0.isEmpty ? nil : $0 }
            }
            action = Self.action(kind, payload: payload)
        }

        private static func action(_ kind: String, payload: [String: GenesisToolsJSON]) -> String {
            switch kind {
            case "created": return "created it"
            case "claimed": return "claimed it"
            case "released": return "released it"
            case "moved":
                switch payload["to"]?.workDetailString {
                case "open": return payload["from"]?.workDetailString == "active" ? "released it" : "accepted it"
                case "active": return "claimed it"
                case "done": return "finished it"
                case "dropped": return "dropped it"
                case "reopened": return "reopened it"
                default: return "changed its state"
                }
            case "edited":
                let changes = payload["set"]?.workDetailObject ?? [:]
                let names = changes.keys.sorted().flatMap { key -> [String] in
                    if key == "fields", let fields = changes[key]?.workDetailObject { return fields.keys.sorted() }
                    return [key]
                }
                return names.isEmpty ? "edited it" : "edited " + names.map(WorkWords.field).joined(separator: ", ")
            case "linked", "unlinked":
                // The other item is `subject`: the view names it by its title after these words.
                let verb = kind == "linked" ? "linked it" : "removed a link"
                guard payload["to"]?.workDetailString?.isEmpty == false else { return verb }
                let relationship = WorkWords.ref(kind: payload["kind"]?.workDetailString ?? "related", outgoing: true)
                return "\(verb): \(relationship.lowercased())"
            case "commented": return "commented"
            case "pointed":
                guard let pointer = payload["pointer"]?.workDetailObject else { return "added a reference" }
                let label = WorkWords.pointer(pointer["kind"]?.workDetailString ?? "reference").lowercased()
                // A pointer somebody named reads by its name, as its attachment row does.
                if let named = pointer["meta"]?.workDetailObject?["label"]?.workDetailString, !named.isEmpty {
                    return "added \(label) “\(named)”"
                }
                return "added \(label) \(pointer["target"]?.workDetailString ?? "")".trimmingCharacters(in: .whitespaces)
            case "logged":
                // An attempt with no known result says only that it was logged.
                guard let result = payload["result"]?.workDetailString, !result.isEmpty, result != "unknown" else {
                    return "logged an attempt"
                }
                return "logged an attempt: \(WorkWords.word(result).lowercased())"
            case "delivered":
                let receipt = payload["receipt"]?.workDetailObject
                let target = receipt?["to"]?.workDetailObject
                let label = (target?["sessionTitle"]?.workDetailString ?? target?["harness"]?.workDetailString)
                    .flatMap { $0.isEmpty ? nil : $0 }
                // The outcomes of the store's receipt (ports.ts `DeliveryReceipt`); an unknown one leaves the outcome out.
                switch receipt?["outcome"]?.workDetailString {
                case "delivered": return label.map { "delivered to \($0)" } ?? "delivered a message"
                case "queued": return label.map { "queued a message for \($0)" } ?? "queued a message"
                case "nobody-alive": return label.map { "could not reach \($0): it is not live" } ?? "could not reach a live session"
                default: return label.map { "sent a message to \($0)" } ?? "sent a message"
                }
            case "paired": return "paired it"
            case "triggered": return "fired a trigger"
            // A reminder of the triggers run: its text (the summary) says what it told.
            case "reminded": return payload["reminder"]?.workDetailString == "wait" ? "nudged about the wait" : "sent a due reminder"
            case "unpaired": return "unpaired it"
            default: return WorkWords.word(kind)
            }
        }
    }

    public var item: Item
    public var members: [WorkRowValue]?
    /// The items above this one in the plan tree, root first.
    public var ancestors: [WorkRowValue]
    /// The items right below this one in the plan tree.
    public var children: [WorkRowValue]
    /// How many items sit below this one on every level; nil when none does.
    public var rollup: WorkRollupValue?
    public var refs: [Ref]
    public var pointers: [Pointer]
    public var log: [Event]
    /// When an outside event ended it and nobody said so since (ISO); nil when a person or an agent did.
    public var eventEnded: String?
    /// With `eventEnded`: a reopen sends its reason to the session that worked on it.
    public var reopenTells: Bool?

    /// How long "done by its event" offers its Undo; after that "Reopen" stays in the actions.
    public static let eventUndoWindow: TimeInterval = 24 * 60 * 60

    /// When the Undo of an event end stops: a day after it; nil for a time that does not read.
    public static func eventUndoEnds(_ eventEnded: String?) -> Date? {
        eventEnded.flatMap { WorkMoment($0, calendar: .work) }?.date.addingTimeInterval(eventUndoWindow)
    }

    /// What the tooltip of that Undo says.
    public static func eventUndoHelp(tells: Bool) -> String {
        let opens = "Nobody said that it is done. This opens the item again."
        return tells ? "\(opens) The last session that worked on it gets a message, if it still runs." : opens
    }

    public func offersEventUndo(now: Date = Date()) -> Bool {
        guard item.state == "done", let ends = Self.eventUndoEnds(eventEnded) else { return false }
        return now < ends
    }

    /// The item right above this one in the plan tree: its outgoing `parent` link. A handoff it is only a task of
    /// is among the ancestors but is no parent.
    public var planParent: String? { refs.first { $0.kind == "parent" && $0.outgoing }?.other }

    /// Whether a claim of this item is a handoff's: it is a handoff or one of its tasks.
    public var claimsThroughHandoff: Bool {
        item.type == "handoff" || refs.contains {
            ($0.kind == "member-of" && $0.outgoing) || ($0.kind == "member" && !$0.outgoing)
        }
    }

    /// Whether a release gives a claim back: the item is active, or it is an open handoff (or one of its tasks) that a
    /// worker holds.
    public var offersRelease: Bool {
        if item.state == "active" { return true }
        return claimsThroughHandoff && item.worker?.isEmpty == false && ["open", "reopened"].contains(item.state)
    }

    /// The rows of the History: one row for one action (`oneRowPerAction`).
    public var history: [Event] { Self.oneRowPerAction(log) }

    /// One row for one action. A claim or a give-back writes its own change and the state move it causes, in one moment
    /// with the next seq; the move says the same words again ("claimed it"), so it joins the row of its claim. A move
    /// with other words, by someone else or at another moment keeps its own row. The work web reads the same rule
    /// (`oneRowPerAction` in src/work/ui/features/detail/model.ts), so both screens show one row for one claim.
    public static func oneRowPerAction(_ events: [Event]) -> [Event] {
        let bySeq = Dictionary(events.map { ($0.seq, $0) }, uniquingKeysWith: { first, _ in first })
        return events.filter { event in
            guard event.kind == "moved", let cause = bySeq[event.seq - 1], ["claimed", "released"].contains(cause.kind)
            else { return true }
            return !(cause.ts == event.ts && cause.actor == event.actor && cause.byActor == event.byActor
                     && cause.action == event.action)
        }
    }

    public init(item: Item, members: [WorkRowValue]? = nil, refs: [Ref] = [], pointers: [Pointer] = [], log: [Event] = [],
                ancestors: [WorkRowValue] = [], children: [WorkRowValue] = [], rollup: WorkRollupValue? = nil,
                eventEnded: String? = nil) {
        self.item = item; self.members = members; self.refs = refs; self.pointers = pointers; self.log = log
        self.ancestors = ancestors; self.children = children; self.rollup = rollup; self.eventEnded = eventEnded
    }

    private enum CodingKeys: String, CodingKey { case item, members, ancestors, children, rollup, refs, pointers, log, eventEnded, reopenTells }
    public init(from decoder: Decoder) throws {
        let box = try decoder.container(keyedBy: CodingKeys.self)
        item = try box.decode(Item.self, forKey: .item)
        members = try box.decodeIfPresent([WorkRowValue].self, forKey: .members)
        ancestors = try box.decodeIfPresent([WorkRowValue].self, forKey: .ancestors) ?? []
        children = try box.decodeIfPresent([WorkRowValue].self, forKey: .children) ?? []
        rollup = try box.decodeIfPresent(WorkRollupValue.self, forKey: .rollup)
        let relationships = try box.decodeIfPresent(References.self, forKey: .refs)
        refs = (relationships?.out ?? []).map { Ref(kind: $0.kind, other: $0.to, outgoing: true, byActor: $0.by) }
            + (relationships?.incoming ?? []).map { Ref(kind: $0.kind, other: $0.from, outgoing: false, byActor: $0.by) }
        pointers = try box.decodeIfPresent([Pointer].self, forKey: .pointers) ?? []
        log = try box.decodeIfPresent([Event].self, forKey: .log) ?? []
        eventEnded = try box.decodeIfPresent(String.self, forKey: .eventEnded)
        reopenTells = try box.decodeIfPresent(Bool.self, forKey: .reopenTells)
    }

    private struct References: Decodable {
        struct Out: Decodable { var kind: String; var to: String; var by: WorkDetailActor? }
        struct In: Decodable { var kind: String; var from: String; var by: WorkDetailActor? }
        var out: [Out]?
        var incoming: [In]?
        enum CodingKeys: String, CodingKey { case out; case incoming = "in" }
    }
}

/// Who did something, as the store stamps it: a session (its id, title, harness and model), the owner at a surface
/// ("web"), a connector, or a person's name kept as plain words. `WorkSessionFace` turns it into the name a person
/// reads; `label` is the short word the inspector used before that face.
public struct WorkDetailActor: Decodable, Equatable, Sendable {
    /// "agent", "owner", "connector" or "legacy"; nil for a name kept as plain words.
    public var kind: String?
    /// The harness word of a session ("claude-code"), or the surface the owner acted from ("web").
    public var harness: String?
    public var sessionId: String?
    public var sessionTitle: String?
    public var model: String?
    /// A person or an older label, kept as plain words ("dana", "claude-code 3f4e9da4").
    public var name: String?

    public init(kind: String? = nil, harness: String? = nil, sessionId: String? = nil, sessionTitle: String? = nil,
                model: String? = nil, name: String? = nil) {
        self.kind = kind; self.harness = harness; self.sessionId = sessionId; self.sessionTitle = sessionTitle
        self.model = model; self.name = name
    }

    /// The surface the owner acted from; nil for anyone else.
    public var surface: String? { kind == "owner" ? harness : nil }

    /// The session's title, "you" for the owner, else the harness: the inspector's word before the session face.
    public var label: String {
        if let name { return name }
        if let sessionTitle, !sessionTitle.isEmpty { return sessionTitle }
        return kind == "owner" ? "you" : harness ?? "Unknown"
    }

    private enum CodingKeys: String, CodingKey { case kind, harness, sessionId, sessionTitle, model }
    public init(from decoder: Decoder) throws {
        if let string = try? decoder.singleValueContainer().decode(String.self) {
            self.init(name: string)
            return
        }
        let box = try decoder.container(keyedBy: CodingKeys.self)
        self.init(kind: try box.decodeIfPresent(String.self, forKey: .kind),
                  harness: try box.decodeIfPresent(String.self, forKey: .harness),
                  sessionId: try box.decodeIfPresent(String.self, forKey: .sessionId),
                  sessionTitle: try box.decodeIfPresent(String.self, forKey: .sessionTitle),
                  model: try box.decodeIfPresent(String.self, forKey: .model))
    }
}

private extension GenesisToolsJSON {
    var workDetailString: String? { if case .string(let value) = self { return value }; return nil }
    var workDetailObject: [String: GenesisToolsJSON]? { if case .object(let value) = self { return value }; return nil }
    /// A field's value as words: a list of plain values as its items, a small record of plain values as its pairs
    /// ("Height: 80, Width: 120"), anything deeper as how many entries it has, never as JSON; null as nothing, so the
    /// row is left out.
    var workDetailText: String {
        switch self {
        case let .string(value): return value
        case .null: return ""
        case let .array(items):
            let words = items.compactMap(\.workDetailScalar)
            return words.count == items.count ? words.joined(separator: ", ") : Plural.count(items.count, "entry", "entries")
        case let .object(fields):
            let pairs = fields.keys.sorted().compactMap { key in
                fields[key]?.workDetailScalar.map { "\(WorkWords.field(key)): \($0)" }
            }
            return pairs.count == fields.count && pairs.count <= 4 ? pairs.joined(separator: ", ")
                : Plural.count(fields.count, "entry", "entries")
        case .bool, .number: return workDetailScalar ?? ""
        }
    }

    /// A string, a number or a flag as its text ("2", "1.5", "true"); nil for null, a list or a record.
    var workDetailScalar: String? {
        switch self {
        case let .string(value): return value
        case let .bool(flag): return flag ? "true" : "false"
        case let .number(number):
            let encoder = JSONEncoder()
            guard let data = try? encoder.encode(number) else { return nil }
            return String(decoding: data, as: UTF8.self)
        case .null, .array, .object: return nil
        }
    }
}
