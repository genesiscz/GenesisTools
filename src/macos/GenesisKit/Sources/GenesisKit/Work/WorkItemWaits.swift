import AppKit
import SwiftUI

// MARK: - The saved shapes of a wait, a close check and a trigger

/// Whom an item waits for and for what: the store's `fields.waitingFor` (spec WorkWaitsTriggers). One wait per item.
public struct WorkWait: Equatable, Sendable, Decodable {
    public var who: String
    /// One of `WorkWaitWords.kinds`.
    public var what: String
    public var note: String?
    /// What it waits on, as an address: the MR or PR of a review, the pipeline of a deploy.
    public var link: String?
    /// When the wait started or its who or what last changed, as the store wrote it (ISO 8601).
    public var since: String
    /// The day a snooze ends (local `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm`): a wait with one is a snooze, never a real wait.
    public var until: String?
    /// When the owner last noted that he reminded this person.
    public var remindedAt: String?

    public init(who: String, what: String, note: String? = nil, link: String? = nil, since: String, until: String? = nil,
                remindedAt: String? = nil) {
        self.who = who; self.what = what; self.note = note; self.link = link; self.since = since; self.until = until
        self.remindedAt = remindedAt
    }

    public var isSnooze: Bool { until != nil }
}

/// How to verify that an item can be closed: the store's `fields.closeCheck`. Only the CLI runs the command.
public struct WorkCloseCheck: Equatable, Sendable, Decodable {
    /// Markdown.
    public var text: String
    public var command: String?

    public init(text: String, command: String? = nil) { self.text = text; self.command = command }
}

/// A one-shot trigger of an item: one entry of the store's `fields.triggers`.
public struct WorkTriggerDef: Equatable, Sendable, Decodable, Identifiable {
    /// "r<n>": the item's revision when it was added.
    public var id: String
    public var kind: String
    /// The kind's own form of what it watches: a web address, or a day.
    public var target: String
    /// One of the kind's event ids.
    public var on: String
    /// The event's argument: the user of "approved", the state of "state-is".
    public var arg: String?
    /// "ready" clears the wait; "note" only tells the inbox; "finish" ends the item, with the event as its proof.
    public var effect: String
    /// A review wait armed it; it leaves when that wait is cleared or replaced.
    public var fromWait: Bool

    public init(id: String, kind: String, target: String, on: String, arg: String? = nil, effect: String = "ready",
                fromWait: Bool = false) {
        self.id = id; self.kind = kind; self.target = target; self.on = on; self.arg = arg; self.effect = effect
        self.fromWait = fromWait
    }

    private enum CodingKeys: String, CodingKey { case id, kind, target, on, arg, effect, fromWait }
    public init(from decoder: Decoder) throws {
        let box = try decoder.container(keyedBy: CodingKeys.self)
        id = try box.decode(String.self, forKey: .id)
        kind = try box.decode(String.self, forKey: .kind)
        target = try box.decode(String.self, forKey: .target)
        on = try box.decode(String.self, forKey: .on)
        arg = try box.decodeIfPresent(String.self, forKey: .arg)
        effect = try box.decode(String.self, forKey: .effect)
        fromWait = try box.decodeIfPresent(Bool.self, forKey: .fromWait) ?? false
    }
}

/// One reminder of an item (`fields.remind`): the moment, and the words it shows.
public struct WorkReminder: Equatable, Sendable, Decodable {
    public var at: String
    public var label: String?
    public init(at: String, label: String? = nil) { self.at = at; self.label = label }
}

/// The triggers read of one item: each trigger's words and last check, and the kinds the add form offers.
public struct WorkTriggers: Equatable, Sendable, Decodable {
    public struct Event: Equatable, Sendable, Decodable, Identifiable {
        public var id: String
        public var label: String
        /// "user" or "state" when the event takes an argument.
        public var arg: String?
        public init(id: String, label: String, arg: String? = nil) { self.id = id; self.label = label; self.arg = arg }
    }
    public struct Kind: Equatable, Sendable, Decodable, Identifiable {
        public var id: String
        public var label: String
        /// The first is the default.
        public var events: [Event]
        public init(id: String, label: String, events: [Event]) { self.id = id; self.label = label; self.events = events }
    }
    public struct Check: Equatable, Sendable, Decodable {
        public var lastCheckTs: String?
        public var nextCheckTs: String?
        public var failures: Int
        public var lastError: String?
        public init(lastCheckTs: String? = nil, nextCheckTs: String? = nil, failures: Int = 0, lastError: String? = nil) {
            self.lastCheckTs = lastCheckTs; self.nextCheckTs = nextCheckTs; self.failures = failures
            self.lastError = lastError
        }
    }
    public struct Row: Equatable, Sendable, Decodable {
        public var def: WorkTriggerDef
        /// The store's words: the kind, a target that is no address, and the event.
        public var label: String
        public var url: String?
        public var state: Check
        public init(def: WorkTriggerDef, label: String, url: String? = nil, state: Check = .init()) {
            self.def = def; self.label = label; self.url = url; self.state = state
        }
    }

    public var rows: [Row]
    public var kinds: [Kind]

    public init(rows: [Row] = [], kinds: [Kind] = []) { self.rows = rows; self.kinds = kinds }
}

/// The changes of one edit of an item's wait or close check. nil leaves a field as it is; `.clear` removes it.
public struct WorkItemEdit: Equatable, Sendable {
    public enum Text: Equatable, Sendable {
        case set(String)
        case clear

        /// An empty text removes the field.
        public static func of(_ value: String) -> Text {
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? .clear : .set(trimmed)
        }
    }

    public var waitingFor: Text?
    /// One of `WorkWaitWords.kinds`; a wait always has one.
    public var waitingWhat: String?
    public var waitingNote: Text?
    public var waitingLink: Text?
    public var closeCheck: Text?
    public var closeCheckCommand: Text?
    /// Who should do it; `me` names the one who saves it.
    public var assignee: Text?

    public init(waitingFor: Text? = nil, waitingWhat: String? = nil, waitingNote: Text? = nil, waitingLink: Text? = nil,
                closeCheck: Text? = nil, closeCheckCommand: Text? = nil, assignee: Text? = nil) {
        self.waitingFor = waitingFor; self.waitingWhat = waitingWhat; self.waitingNote = waitingNote
        self.waitingLink = waitingLink; self.closeCheck = closeCheck; self.closeCheckCommand = closeCheckCommand
        self.assignee = assignee
    }

    var changesWait: Bool { waitingFor != nil || waitingWhat != nil || waitingNote != nil || waitingLink != nil }
    var changesAssignee: Bool { assignee != nil && !changesWait && closeCheck == nil && closeCheckCommand == nil }

    /// The past tense for the notice after the write.
    var done: String {
        if changesAssignee { return assignee == .clear ? "Assignee removed" : "Assignee saved" }
        if waitingFor == .clear { return "Stopped waiting" }
        if changesWait { return "Wait saved" }
        if closeCheck == .clear { return "Close check removed" }
        if closeCheck == nil, closeCheckCommand == .clear { return "Command removed" }
        return "Close check saved"
    }

    /// What a refused write could not do, before the item's title.
    var verb: String {
        changesAssignee ? "change the assignee of" : changesWait ? "change the wait of" : "change the close check of"
    }

    /// The edit that puts `item`'s wait or close check back as it was before this edit: the Undo of its notice.
    func undoing(_ item: WorkItemDetail.Item) -> WorkItemEdit {
        var back = WorkItemEdit()
        if changesWait {
            if let wait = item.wait {
                back.waitingFor = .set(wait.who)
                back.waitingWhat = wait.what
                back.waitingNote = wait.note.map { .set($0) } ?? .clear
                back.waitingLink = wait.link.map { .set($0) } ?? .clear
            } else {
                back.waitingFor = .clear
            }
        }
        if closeCheck != nil || closeCheckCommand != nil {
            if let check = item.closeCheck {
                back.closeCheck = .set(check.text)
                back.closeCheckCommand = check.command.map { .set($0) } ?? .clear
            } else {
                back.closeCheck = .clear
            }
        }
        if assignee != nil { back.assignee = item.assignee.map { .set($0) } ?? .clear }
        return back
    }
}

/// A new one-shot trigger. Without a kind the store picks the kind that reads the target, and its first event.
public struct WorkTriggerRequest: Equatable, Sendable {
    public var ref: String
    public var target: String
    public var kind: String?
    public var on: String?
    public var arg: String?
    /// "ready" or "note".
    public var effect: String

    public init(ref: String, target: String, kind: String? = nil, on: String? = nil, arg: String? = nil,
                effect: String = "ready") {
        self.ref = ref; self.target = target; self.kind = kind; self.on = on; self.arg = arg; self.effect = effect
    }
}

/// The add form of a trigger, as the web panel has it. An empty kind leaves the kind and the event to the store.
public struct WorkTriggerForm: Equatable, Sendable {
    public enum Built: Equatable, Sendable {
        case request(WorkTriggerRequest)
        /// The words that say what is missing.
        case problem(String)
    }

    public var kind = ""
    public var target: String
    public var on = ""
    public var arg = ""
    public var effect = "ready"

    /// A review wait's link is what its trigger usually watches.
    public init(target: String = "") { self.target = target }

    public func build(ref: String) -> Built {
        let target = target.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !target.isEmpty else {
            return .problem("Write what to watch: an MR or PR address, an ADO work item, or a day.")
        }
        let kind = kind.trimmingCharacters(in: .whitespaces)
        let on = on.trimmingCharacters(in: .whitespaces)
        let arg = arg.trimmingCharacters(in: .whitespacesAndNewlines)
        return .request(WorkTriggerRequest(ref: ref, target: target, kind: kind.isEmpty ? nil : kind,
                                           // Without a kind the store picks the event too.
                                           on: kind.isEmpty || on.isEmpty ? nil : on,
                                           arg: arg.isEmpty ? nil : arg, effect: effect))
    }
}

// MARK: - Words

/// The words of a wait, a trigger and a close check, the same as the web panel's (waits-model.ts), so the two
/// surfaces read one set of rules.
public enum WorkWaitWords {
    public static let kinds = ["answer", "review", "decision", "merge", "deploy", "other"]
    public static let effects = ["ready", "note"]

    /// What a wait waits for, as a person reads it.
    public static func kind(_ value: String) -> String {
        ["answer": "An answer", "review": "A review", "decision": "A decision", "merge": "A merge",
         "deploy": "A deploy", "other": "Something else"][value] ?? WorkWords.fallback(value)
    }

    /// What a firing does to the item.
    public static func effect(_ value: String) -> String {
        switch value {
        case "note": "Only tells the inbox"
        case "finish": "Ends the item, with the event as its proof"
        default: "Clears the wait"
        }
    }

    /// How long a wait runs, as the grid counts a state's age: "today", "3 d".
    public static func age(since: String, now: Date = Date()) -> String {
        guard let date = date(since) else { return "today" }
        let days = max(0, Int((now.timeIntervalSince(date) / 86_400).rounded(.down)))
        return days == 0 ? "today" : "\(days) d"
    }

    /// "Dec 4" (with the year when it is another year), or "Dec 4, 14:05" for a moment when `time` is set: the web's
    /// `formatDate` styles "day" and "dayTime", through `WorkDateWords`, the one date format of the Work screen.
    public static func day(_ iso: String, time: Bool = false, now: Date = Date()) -> String {
        WorkDateWords.text(iso, style: time ? "dayTime" : "day", now: now, calendar: .work)
    }

    /// A moment as the web's "dayTime" writes it: "Dec 15, 17:48", with the year when it is another year.
    static func moment(_ date: Date, now: Date = Date()) -> String {
        "\(WorkDateWords.dayLabel(date, now: now, calendar: .work)), \(WorkDateWords.clock(date, calendar: .work))"
    }

    /// The event of a trigger in its kind's words, with its argument: "approved by alice", "reaches the state Done".
    public static func event(_ def: WorkTriggerDef, kinds: [WorkTriggers.Kind]) -> String {
        let spec = kinds.first { $0.id == def.kind }?.events.first { $0.id == def.on }
        let label = spec?.label ?? def.on
        guard let arg = def.arg else { return label }
        return spec?.arg == "user" ? "\(label) by \(arg)" : "\(label) \(arg)"
    }

    /// The last check of a trigger: not yet, when it ran and when the next one is due, or why it failed.
    public static func check(_ state: WorkTriggers.Check?, now: Date = Date()) -> (text: String, failing: Bool) {
        guard let state, state.lastCheckTs != nil || state.failures > 0 else { return ("Not checked yet", false) }
        let next = state.nextCheckTs.map { "; next \(day($0, time: true, now: now))" } ?? ""
        if state.failures > 0 {
            let times = state.failures == 1 ? "once" : "\(state.failures) times"
            return ("Failed \(times): \(state.lastError ?? "no reason given")\(next)", true)
        }
        return ("Checked \(day(state.lastCheckTs ?? "", time: true, now: now))\(next)", false)
    }

    /// A web address the reader can open.
    public static func webAddress(_ value: String?) -> URL? {
        guard let value, let url = URL(string: value), ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
              url.host != nil else { return nil }
        return url
    }

    /// A YYYY-MM-DD day at local midnight, a local YYYY-MM-DDTHH:mm minute (a snooze's end), or a timestamp with or
    /// without fractional seconds, read by the same rule as the date words (`WorkMoment`).
    static func date(_ iso: String) -> Date? {
        WorkMoment(iso, calendar: .work)?.date
    }
}

/// The days a snooze offers, each a local day as the store takes it: tomorrow, the next Monday and a week from today.
public enum WorkSnooze {
    public struct Choice: Equatable, Sendable, Identifiable {
        public var id: String
        public var label: String
        public var day: String
    }

    public static func choices(now: Date = Date(), calendar: Calendar = .work) -> [Choice] {
        let today = calendar.startOfDay(for: now)
        let tomorrow = calendar.date(byAdding: .day, value: 1, to: today) ?? today
        let week = calendar.date(byAdding: .day, value: 7, to: today) ?? today
        func choice(_ id: String, _ words: String, _ date: Date) -> Choice {
            let value = day(date, calendar: calendar)
            return Choice(id: id, label: "\(words), \(WorkWaitWords.day(value, now: now))", day: value)
        }
        var choices = [choice("tomorrow", "Tomorrow", tomorrow)]
        // On a Sunday the next Monday is tomorrow, and on a Monday it is a week from today: the list gives each day once.
        if let monday = calendar.nextDate(after: today, matching: DateComponents(weekday: 2), matchingPolicy: .nextTime),
           !calendar.isDate(monday, inSameDayAs: tomorrow), !calendar.isDate(monday, inSameDayAs: week) {
            choices.append(choice("monday", "Next Monday", monday))
        }
        choices.append(choice("week", "In a week", week))
        return choices
    }

    /// The first day a snooze can end on.
    public static func tomorrow(now: Date = Date(), calendar: Calendar = .work) -> Date {
        calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: now)) ?? now
    }

    /// A date as the local `YYYY-MM-DD` day the store takes.
    public static func day(_ date: Date, calendar: Calendar = .work) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }
}

/// A menu of the days a snooze can end on, with a calendar for any other day. It writes nothing until a day is chosen.
struct WorkSnoozeMenu: View {
    let title: String
    let pending: Bool
    let identifier: String
    let snooze: @MainActor (String) async -> Bool
    @State private var picking = false
    @State private var picked = WorkSnooze.tomorrow()

    var body: some View {
        MenuButton(items: {
            WorkSnooze.choices().map { choice in
                MenuButtonItem.action(choice.label, identifier: "\(identifier).\(choice.id)") {
                    Task { _ = await snooze(choice.day) }
                }
            } + [.divider, .action("Pick a day…", identifier: "\(identifier).pick") {
                picked = WorkSnooze.tomorrow()
                picking = true
            }]
        }) {
            Label(title, systemImage: "moon.zzz")
        }
        .disabled(pending)
        .instantTooltip("Put it away until a day. It comes back to the list by itself.")
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
        .popover(isPresented: $picking, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: 10) {
                DatePicker("Snooze until", selection: $picked, in: WorkSnooze.tomorrow()..., displayedComponents: .date)
                    .datePickerStyle(.graphical)
                    .labelsHidden()
                    .accessibilityIdentifier("\(identifier).calendar")
                HStack {
                    Button("Cancel") { picking = false }
                        .keyboardShortcut(.cancelAction)
                    Spacer()
                    Button("Snooze until \(WorkWaitWords.day(WorkSnooze.day(picked)))") {
                        picking = false
                        let day = WorkSnooze.day(picked)
                        Task { _ = await snooze(day) }
                    }
                    .keyboardShortcut(.defaultAction)
                    .accessibilityIdentifier("\(identifier).confirm")
                }
            }
            .padding(12)
            .frame(width: 260)
        }
    }
}

// MARK: - The inspector's sections

/// The wait, the triggers and the close check of the open item, with the web panel's fields and words (spec
/// WorkWaitsTriggers P6). Every write is an edit, a trigger or an untrigger through the screen model; the close-check
/// command is shown and copied, never run here.
struct WorkItemWaits: View {
    let item: WorkItemDetail.Item
    let pending: Bool
    /// A write and the write that takes it back (the Undo of its notice), if there is one.
    let write: @MainActor (WorkScreenAction, WorkScreenAction?) async -> Bool
    let readTriggers: @MainActor () async throws -> WorkTriggers
    let externalLink: (String, URL) -> AnyView
    /// Sections with nothing in them stay, each with its words. Off: a chip under the sections adds one.
    var showsEmpty = true
    /// A half-typed edit keeps its section on screen.
    var drafts: WorkItemInspectorDrafts?
    /// "Write a reminder" under a wait for a person.
    var reminder: ((WorkWait) -> AnyView)?
    /// The add forms open from the "Add" of their section's heading row.
    @State private var addingBlocker = false
    @State private var addingTrigger = false
    /// The empty sections a chip opened.
    @State private var opened: Set<Part> = []

    enum Part: String, CaseIterable {
        case wait, blockers, triggers, closeCheck

        var chip: String {
            switch self {
            case .wait: return "Waiting for"
            case .blockers: return "Outside blocker"
            case .triggers: return "Trigger"
            case .closeCheck: return "Close check"
            }
        }
    }

    /// Whether the item has something for this section.
    static func holds(_ part: Part, _ item: WorkItemDetail.Item) -> Bool {
        switch part {
        case .wait: return item.wait != nil
        case .blockers: return !item.blockers.isEmpty
        case .triggers: return !item.triggers.isEmpty
        case .closeCheck: return item.closeCheck != nil
        }
    }

    /// A closed item waits for nothing and nothing blocks it, so no chip offers that.
    static func offers(_ part: Part, _ item: WorkItemDetail.Item) -> Bool {
        part == .triggers || part == .closeCheck || WorkRowValue.openStates.contains(item.state)
    }

    private func shows(_ part: Part) -> Bool {
        showsEmpty || Self.holds(part, item) || opened.contains(part) || hasDraft(part)
            || (part == .blockers && addingBlocker) || (part == .triggers && addingTrigger)
    }

    private func hasDraft(_ part: Part) -> Bool {
        let fields: [String]
        switch part {
        case .wait: fields = ["work.detail.wait.note", "work.detail.wait.link"]
        case .closeCheck: fields = ["work.detail.close-check.text", "work.detail.close-check.command"]
        case .blockers, .triggers: fields = []
        }
        return fields.contains { drafts?.inline(item.id, $0) != nil }
    }

    private var chips: [Part] { Part.allCases.filter { !shows($0) && Self.offers($0, item) } }

    var body: some View {
        if shows(.wait) { waitSection }
        if shows(.blockers) { blockersSection }
        if shows(.triggers) { triggersSection }
        if shows(.closeCheck) { closeCheckSection }
        if !chips.isEmpty {
            WrapLayout(spacing: 8, lineSpacing: 6) {
                ForEach(chips, id: \.self) { part in
                    KitButton(part.chip, symbol: "plus", kind: .ghost, size: .small,
                              tooltip: "Add: \(part.chip.lowercased())",
                              identifier: "work.detail.add.\(part.rawValue)") {
                        opened.insert(part)
                        if part == .blockers { addingBlocker = true }
                        if part == .triggers { addingTrigger = true }
                    }
                }
            }
        }
    }

    private var waitSection: some View {
        WorkInspectorSection(item.wait?.isSnooze == true ? "Snoozed" : "Waiting for", identifier: "work.detail.wait") {
            WorkWaitBlock(item: item, pending: pending, write: write, externalLink: externalLink)
            // A wait on the owner is nobody to remind, and a snooze is such a wait.
            if let wait = item.wait, !wait.isSnooze, wait.who.caseInsensitiveCompare("me") != .orderedSame {
                reminder?(wait)
            }
        } accessory: {
            WorkWaitActions(item: item, pending: pending, write: write)
        }
    }

    private var blockersSection: some View {
        WorkInspectorSection("Outside blockers", count: item.blockers.count, identifier: "work.detail.blockers") {
            WorkBlockersBlock(item: item, pending: pending, adding: $addingBlocker, write: write, externalLink: externalLink)
        } accessory: {
            if !addingBlocker, WorkRowValue.openStates.contains(item.state) {
                Button { addingBlocker = true } label: { Label("Add blocker", systemImage: "plus") }
                    .buttonStyle(.genHoverPlain())
                    .disabled(pending)
                    .instantTooltip("Record an MR, a PR or an ADO work item that blocks this item")
                    .accessibilityIdentifier("work.detail.blockers.add")
            }
        }
    }

    private var triggersSection: some View {
        WorkInspectorSection("Triggers", count: item.triggers.count, identifier: "work.detail.triggers") {
            WorkTriggersBlock(item: item, pending: pending, adding: $addingTrigger, write: write, read: readTriggers,
                              externalLink: externalLink)
        } accessory: {
            if !addingTrigger {
                Button { addingTrigger = true } label: { Label("Add a trigger", systemImage: "plus") }
                    .buttonStyle(.genHoverPlain())
                    .disabled(pending)
                    .instantTooltip("Watch an MR, a PR, an ADO work item or a day")
                    .accessibilityIdentifier("work.detail.triggers.add")
            }
        }
    }

    private var closeCheckSection: some View {
        WorkInspectorSection("Close check", identifier: "work.detail.close-check") {
            WorkCloseCheckBlock(item: item, pending: pending, write: write)
        }
    }
}

/// The wait's actions in the heading row of its section: snooze an item that waits for nobody, move or end a snooze,
/// or stop a wait. Each write carries the write that takes it back.
private struct WorkWaitActions: View {
    let item: WorkItemDetail.Item
    let pending: Bool
    let write: @MainActor (WorkScreenAction, WorkScreenAction?) async -> Bool

    var body: some View {
        HStack(spacing: 12) {
            if let wait = item.wait, let until = wait.until {
                WorkSnoozeMenu(title: "Move the snooze", pending: pending, identifier: "work.detail.snooze") { day in
                    await write(.snooze(ref: item.id, until: day), .snooze(ref: item.id, until: until))
                }
                Button("Unsnooze now") {
                    Task { await write(.unsnooze(ref: item.id), .snooze(ref: item.id, until: until)) }
                }
                .buttonStyle(.genHoverPlain())
                .disabled(pending)
                .instantTooltip("Bring it back to the list now")
                .accessibilityIdentifier("work.detail.unsnooze")
            } else if item.wait != nil {
                Button("Stop waiting") {
                    let edit = WorkItemEdit(waitingFor: .clear)
                    Task { await write(.edit(ref: item.id, edit: edit), .edit(ref: item.id, edit: edit.undoing(item))) }
                }
                .buttonStyle(.genHoverPlain())
                .disabled(pending)
                .instantTooltip("Clear the wait; a trigger that the review wait armed goes with it")
                .accessibilityIdentifier("work.detail.wait.stop")
            } else if WorkRowValue.openStates.contains(item.state) {
                WorkSnoozeMenu(title: "Snooze until a day", pending: pending, identifier: "work.detail.snooze") { day in
                    await write(.snooze(ref: item.id, until: day), .unsnooze(ref: item.id))
                }
            }
        }
        .fixedSize()
    }
}

/// One heading style for every section of the item inspector: a hairline above, the title at 13 pt semibold (larger than
/// any heading inside an item's own text), its count beside it, and the section's own actions at the end of the row.
struct WorkInspectorSection<Content: View, Accessory: View>: View {
    let title: String
    var count = 0
    var identifier: String?
    let content: Content
    let accessory: Accessory

    init(_ title: String, count: Int = 0, identifier: String? = nil, @ViewBuilder content: () -> Content,
         @ViewBuilder accessory: () -> Accessory) {
        self.title = title; self.count = count; self.identifier = identifier
        self.content = content(); self.accessory = accessory()
    }

    @ViewBuilder var body: some View {
        let stack = VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(title).font(.system(size: WorkInspectorMetrics.sectionTitle, weight: .semibold))
                    if count > 0 {
                        Text(verbatim: "\(count)").font(.system(size: 12)).monospacedDigit().foregroundStyle(.secondary)
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 8)
                accessory
            }
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 12)
        .overlay(alignment: .top) {
            Rectangle().fill(KitPalette.hairline).frame(height: 1).accessibilityHidden(true)
        }
        if let identifier {
            stack.accessibilityElement(children: .contain).accessibilityIdentifier(identifier)
        } else {
            stack
        }
    }
}

extension WorkInspectorSection where Accessory == EmptyView {
    init(_ title: String, count: Int = 0, identifier: String? = nil, @ViewBuilder content: () -> Content) {
        self.init(title, count: count, identifier: identifier, content: content) { EmptyView() }
    }
}

/// A short line that explains an empty field or what a choice does.
struct WorkHint: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View {
        Text(text).font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }
}

private struct WorkWaitBlock: View {
    let item: WorkItemDetail.Item
    let pending: Bool
    /// A write and the write that takes it back (the Undo of its notice), if there is one.
    let write: @MainActor (WorkScreenAction, WorkScreenAction?) async -> Bool
    let externalLink: (String, URL) -> AnyView

    var body: some View {
        if let wait = item.wait, let until = wait.until {
            snoozed(until: until)
        } else if let wait = item.wait {
            waiting(wait)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                WorkHint("Not waiting for anyone. Name a person, a role or a team; a trigger can clear the wait later.")
                whoField(nil)
            }
        }
    }

    /// A snooze is a wait on the owner with its own end: it reads as the day the item comes back.
    private func snoozed(until: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label {
                Text(verbatim: "Snoozed until \(WorkWaitWords.day(until, time: true))")
            } icon: {
                Image(systemName: "moon.zzz").foregroundStyle(.secondary)
            }
            .accessibilityIdentifier("work.detail.snoozed")
            WorkHint("It stays out of the list until that day, then it comes back by itself.")
        }
    }

    private func waiting(_ wait: WorkWait) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 7) {
                GridRow {
                    label("Who")
                    whoField(wait.who)
                }
                GridRow {
                    label("What")
                    MenuButton(items: {
                        WorkWaitWords.kinds.map { kind in
                            .action(WorkWaitWords.kind(kind), checked: kind == wait.what,
                                    identifier: "work.detail.wait.what.\(kind)") {
                                guard kind != wait.what else { return }
                                Task { await save(.init(waitingWhat: kind)) }
                            }
                        }
                    }) {
                        HStack(spacing: 3) {
                            Text(WorkWaitWords.kind(wait.what))
                            Image(systemName: "chevron.up.chevron.down").font(.system(size: 9)).accessibilityHidden(true)
                        }
                    }
                    .disabled(pending)
                    .instantTooltip("What it waits for")
                    .accessibilityLabel("What it waits for")
                    .accessibilityValue(WorkWaitWords.kind(wait.what))
                    .accessibilityIdentifier("work.detail.wait.what")
                }
                GridRow {
                    label("Note")
                    WorkInlineText(value: wait.note ?? "", empty: "Add what exactly it waits for",
                                   label: "What exactly it waits for", identifier: "work.detail.wait.note",
                                   multiline: true, disabled: pending, ref: item.id) { note in
                        await save(.init(waitingNote: .of(note)))
                    }
                }
                GridRow {
                    label("Link")
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        WorkInlineText(value: wait.link ?? "", empty: "Add the MR, PR or page it waits on",
                                       label: "What it waits on, as an address", identifier: "work.detail.wait.link",
                                       disabled: pending, ref: item.id) { link in
                            await save(.init(waitingLink: .of(link)))
                        }
                        if let url = WorkWaitWords.webAddress(wait.link) {
                            externalLink("Open", url).accessibilityIdentifier("work.detail.wait.open-link")
                        }
                    }
                }
                GridRow {
                    label("Since")
                    Text(verbatim: "\(WorkWaitWords.day(wait.since)) · \(WorkWaitWords.age(since: wait.since))")
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("work.detail.wait.since")
                }
            }
            if wait.what == "review", wait.link == nil {
                WorkHint("A review wait with the MR or PR as its link arms an approved trigger by itself.")
            }
        }
    }

    private func label(_ text: String) -> some View {
        Text(text).foregroundStyle(.secondary).gridColumnAlignment(.leading).frame(minWidth: 44, alignment: .leading)
    }

    /// Whom it waits for, picked from the sessions and people of the project or typed. A session is stored by its
    /// worker label, as the web's picker stores it; stopping the wait is its own action, so the picker has no Nobody.
    private func whoField(_ who: String?) -> some View {
        WorkPersonField(value: who, empty: "Set who it waits for", label: "Who it waits for",
                        identifier: "work.detail.wait.who", stores: .label, nobody: false, disabled: pending) { picked in
            guard let picked else { return false }
            return await save(.init(waitingFor: .of(picked)))
        }
    }

    private func save(_ edit: WorkItemEdit) async -> Bool {
        await write(.edit(ref: item.id, edit: edit), .edit(ref: item.id, edit: edit.undoing(item)))
    }
}

private struct WorkTriggersBlock: View {
    let item: WorkItemDetail.Item
    let pending: Bool
    /// The add form is open; the section's heading row opens it.
    @Binding var adding: Bool
    /// A write and the write that takes it back (the Undo of its notice), if there is one.
    let write: @MainActor (WorkScreenAction, WorkScreenAction?) async -> Bool
    let read: @MainActor () async throws -> WorkTriggers
    let externalLink: (String, URL) -> AnyView
    @State private var loaded: WorkTriggers?
    @State private var failure: String?

    /// A read runs when the item has triggers or the add form needs the kinds, and again after every change of it.
    private var readKey: String? {
        item.triggers.isEmpty && !adding ? nil : "\(item.id):\(item.rev ?? 0):\(item.triggers.map(\.id))"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if item.triggers.isEmpty {
                WorkHint("No trigger. A trigger watches an MR, a PR, an ADO work item or a day, and fires once.")
            } else {
                ForEach(item.triggers) { def in
                    WorkTriggerRowView(def: def, row: loaded?.rows.first { $0.def.id == def.id },
                                       kinds: loaded?.kinds ?? [], pending: pending,
                                       armedBy: item.wait?.isSnooze == true ? "the snooze"
                                           : item.wait?.what == "review" ? "the review wait" : "the wait",
                                       externalLink: externalLink) {
                        // Its Undo adds the same trigger again, which checks its target from the start.
                        let again = WorkTriggerRequest(ref: item.id, target: def.target, kind: def.kind, on: def.on,
                                                       arg: def.arg, effect: def.effect)
                        Task { await write(.untrigger(ref: item.id, id: def.id), .trigger(again)) }
                    }
                }
            }
            if let failure {
                FailureInline(.unexpected(failure, outcome: "Could not read the triggers", action: "Read the triggers"),
                              form: .compact, identifier: "work.detail.triggers.failure") {
                    Task { await load() }
                }
            }
            if adding {
                WorkTriggerAddForm(ref: item.id, kinds: loaded?.kinds ?? [], target: item.wait?.link ?? "",
                                   pending: pending, write: write) { adding = false }
            }
        }
        .task(id: readKey) { if readKey != nil { await load() } }
    }

    private func load() async {
        do {
            let value = try await read()
            if loaded != value { loaded = value }
            if failure != nil { failure = nil }
        } catch {
            guard !Task.isCancelled else { return }
            failure = error.localizedDescription
        }
    }
}

private struct WorkTriggerRowView: View {
    let def: WorkTriggerDef
    let row: WorkTriggers.Row?
    let kinds: [WorkTriggers.Kind]
    let pending: Bool
    /// The wait that armed a `fromWait` trigger, in words: "the snooze", "the review wait".
    let armedBy: String
    let externalLink: (String, URL) -> AnyView
    let remove: () -> Void

    var body: some View {
        // The store's label names the kind, a target that is no address, and the event; a day reads as "Dec 17".
        let stored = row?.label ?? "\(def.target) · \(WorkWaitWords.event(def, kinds: kinds))"
        let label = def.target.count == 10 && WorkWaitWords.date(def.target) != nil
            ? stored.replacingOccurrences(of: def.target, with: WorkWaitWords.day(def.target)) : stored
        let check = WorkWaitWords.check(row?.state)
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: label).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                if let url = WorkWaitWords.webAddress(row?.url) {
                    externalLink(url.absoluteString, url).font(.system(size: 11))
                }
                Text(WorkWaitWords.effect(def.effect) + (def.fromWait ? "; armed by \(armedBy)" : ""))
                    .foregroundStyle(.secondary)
                Text(verbatim: check.text).font(.system(size: 11))
                    .foregroundStyle(check.failing ? KitPalette.removed : Color.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("work.detail.trigger.\(def.id).check")
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            IconButton(systemName: "xmark", tooltip: "Remove the trigger on \(label)", action: remove)
                .disabled(pending)
                .accessibilityIdentifier("work.detail.trigger.\(def.id).remove")
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("work.detail.trigger.\(def.id)")
        // At rest the remove control draws without its responder, as every row's controls do.
        .liveRow()
    }
}

private struct WorkTriggerAddForm: View {
    let ref: String
    let kinds: [WorkTriggers.Kind]
    let pending: Bool
    /// A write and the write that takes it back (the Undo of its notice), if there is one.
    let write: @MainActor (WorkScreenAction, WorkScreenAction?) async -> Bool
    let done: () -> Void
    @State private var form: WorkTriggerForm
    @State private var problem: String?
    @State private var saving = false
    @FocusState private var typing: Bool

    init(ref: String, kinds: [WorkTriggers.Kind], target: String, pending: Bool,
         write: @escaping @MainActor (WorkScreenAction, WorkScreenAction?) async -> Bool, done: @escaping () -> Void) {
        self.ref = ref; self.kinds = kinds; self.pending = pending; self.write = write; self.done = done
        _form = State(initialValue: WorkTriggerForm(target: target))
    }

    private var kind: WorkTriggers.Kind? { kinds.first { $0.id == form.kind } }
    private var event: WorkTriggers.Event? { kind.flatMap { kind in kind.events.first { $0.id == form.on } ?? kind.events.first } }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField("An MR or PR address, an ADO work item, or a day like 2026-12-20", text: $form.target)
                .textFieldStyle(.roundedBorder)
                .focused($typing)
                // The reader pressed "Add a trigger" to type what it watches.
                .onAppear { typing = true }
                .onSubmit(submit)
                .onExitCommand(perform: done)
                // What is typed while the trigger is saved would go with the form.
                .disabled(saving)
                .accessibilityLabel("What to watch")
                .accessibilityIdentifier("work.detail.trigger-add.target")
            WrapLayout(spacing: 10, lineSpacing: 6) {
                picker(kind?.label ?? "Kind from the address", tooltip: "Kind of the trigger",
                       identifier: "work.detail.trigger-add.kind") {
                    [.action("Kind from the address", checked: form.kind.isEmpty) { pick(kind: "") }]
                        + kinds.map { entry in .action(entry.label, checked: entry.id == form.kind) { pick(kind: entry.id) } }
                }
                if let kind, let event {
                    picker(event.label, tooltip: "The event", identifier: "work.detail.trigger-add.event") {
                        kind.events.map { entry in
                            .action(entry.label, checked: entry.id == event.id) { form.on = entry.id; form.arg = "" }
                        }
                    }
                }
                picker(WorkWaitWords.effect(form.effect), tooltip: "What a firing does",
                       identifier: "work.detail.trigger-add.effect") {
                    WorkWaitWords.effects.map { effect in
                        .action(WorkWaitWords.effect(effect), checked: effect == form.effect) { form.effect = effect }
                    }
                }
            }
            if let arg = event?.arg {
                TextField(arg == "user" ? "Who approves; empty: any named approver" : "The state, like Done",
                          text: $form.arg)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit(submit)
                    .disabled(saving)
                    .accessibilityLabel(arg == "user" ? "Who approves" : "The state it waits for")
                    .accessibilityIdentifier("work.detail.trigger-add.arg")
            }
            if let problem {
                Text(verbatim: problem).font(.system(size: 11)).foregroundStyle(KitPalette.removed)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("work.detail.trigger-add.problem")
            }
            HStack(spacing: 10) {
                Button(saving ? "Adding…" : "Add the trigger", action: submit)
                    .buttonStyle(.genHoverPlain())
                    .disabled(saving || pending)
                    .accessibilityIdentifier("work.detail.trigger-add.save")
                Button("Cancel", action: done)
                    .buttonStyle(.genHoverPlain())
                    .accessibilityIdentifier("work.detail.trigger-add.cancel")
            }
        }
        .padding(8)
        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(KitPalette.hairline))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Add a trigger")
        .accessibilityIdentifier("work.detail.trigger-add")
    }

    private func picker(_ title: String, tooltip: String, identifier: String,
                        items: @escaping () -> [MenuButtonItem]) -> some View {
        MenuButton(items: items) {
            HStack(spacing: 3) {
                Text(title)
                Image(systemName: "chevron.up.chevron.down").font(.system(size: 9)).accessibilityHidden(true)
            }
        }
        .instantTooltip(tooltip)
        .accessibilityLabel(tooltip)
        .accessibilityValue(title)
        .accessibilityIdentifier(identifier)
    }

    private func pick(kind: String) {
        form.kind = kind; form.on = ""; form.arg = ""
    }

    private func submit() {
        guard !saving, !pending else { return }
        switch form.build(ref: ref) {
        case let .problem(words):
            problem = words
        case let .request(request):
            problem = nil
            saving = true
            Task { @MainActor in
                let saved = await write(.trigger(request), nil)
                saving = false
                // A refused trigger keeps the form and what was typed; the notice says why.
                if saved { done() } else { typing = true }
            }
        }
    }
}

private struct WorkCloseCheckBlock: View {
    let item: WorkItemDetail.Item
    let pending: Bool
    /// A write and the write that takes it back (the Undo of its notice), if there is one.
    let write: @MainActor (WorkScreenAction, WorkScreenAction?) async -> Bool

    var body: some View {
        let check = item.closeCheck
        VStack(alignment: .leading, spacing: 8) {
            WorkInlineText(value: check?.text ?? "", empty: "Add how to verify it can be closed",
                           label: "How to verify it can be closed", identifier: "work.detail.close-check.text",
                           multiline: true, markdown: true, disabled: pending, ref: item.id) { text in
                await save(.init(closeCheck: .of(text)))
            }
            if let check {
                if let command = check.command {
                    HStack(alignment: .top, spacing: 6) {
                        Text(verbatim: command)
                            .font(.system(size: 11, design: .monospaced))
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 6))
                            .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(KitPalette.hairline))
                            .accessibilityIdentifier("work.detail.close-check.command")
                        CopyChip(label: "Copy", value: command, tooltip: "Copy the command", what: "command")
                            .accessibilityIdentifier("work.detail.close-check.copy")
                    }
                    WorkHint("Run it in a terminal. The app shows the command and never runs it.")
                    HStack(spacing: 12) {
                        WorkInlineText(value: command, empty: "Add a shell command that verifies it",
                                       label: "The command that verifies it",
                                       identifier: "work.detail.close-check.edit-command", monospaced: true,
                                       editTitle: "Change the command", disabled: pending, ref: item.id) { next in
                            await save(.init(closeCheckCommand: .of(next)))
                        }
                        Button("Remove the command") { Task { await save(.init(closeCheckCommand: .clear)) } }
                            .buttonStyle(.genHoverPlain())
                            .disabled(pending)
                            .accessibilityIdentifier("work.detail.close-check.remove-command")
                    }
                } else {
                    WorkInlineText(value: "", empty: "Add a shell command that verifies it",
                                   label: "A shell command that verifies it",
                                   identifier: "work.detail.close-check.command", monospaced: true,
                                   disabled: pending, ref: item.id) { command in
                        await save(.init(closeCheckCommand: .of(command)))
                    }
                }
            }
        }
    }

    private func save(_ edit: WorkItemEdit) async -> Bool {
        await write(.edit(ref: item.id, edit: edit), .edit(ref: item.id, edit: edit.undoing(item)))
    }
}

// MARK: - Editing one value in place

/// One value of the open item that the reader changes in place. At rest: the value as selectable text with a pencil
/// button beside it, or, when it is empty, a button with the words that ask for it (`editTitle` shows only a button).
/// A click opens a field with Save and Cancel: Return saves a one-line value, ⌘Return a multi-line one, Esc cancels. A
/// refused write keeps the field open with what was typed; the screen's notice says why. With the inspector's drafts
/// (`workEditContext`) and the item's `ref`, a half-typed edit outlives the field: another item, a switch of the hub's
/// mode and a closed inspector bring it back open, with a line that says from when; Cancel and Esc throw it away.
struct WorkInlineText: View {
    let value: String
    /// The words shown at rest when they differ from the value the field edits ("session 3f4e9da4" for a session id).
    var display: String?
    /// The words of the button while the value is empty.
    let empty: String
    /// What the value is, for the field and VoiceOver.
    let label: String
    let identifier: String
    var multiline = false
    var markdown = false
    var monospaced = false
    /// Shows only a button with these words at rest, never the value.
    var editTitle: String?
    var disabled = false
    /// An empty value cannot be saved.
    var required = false
    /// The item whose field this is: the drafts keep a half-typed edit by it and `identifier`. Nil keeps the edit
    /// only while the field lives.
    var ref: String?
    let save: @MainActor (String) async -> Bool
    @Environment(\.workEditContext) private var context
    @State private var editing = false
    @State private var draft = ""
    @State private var saving = false
    /// When the edit that came back was typed last; nil for an edit begun here.
    @State private var kept: Date? = nil

    var body: some View {
        Group {
            if editing {
                WorkInlineEditor(label: label, identifier: identifier, multiline: multiline, monospaced: monospaced,
                                 required: required, saving: saving, kept: kept, draft: $draft, cancel: cancel,
                                 commit: commit)
            } else if let editTitle {
                openButton(editTitle)
            } else if value.isEmpty {
                // Secondary, as every prompt of the inspector is: in the value's colour it read as a saved value.
                openButton(empty).foregroundStyle(.secondary)
            } else {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    shown.frame(maxWidth: .infinity, alignment: .leading)
                    IconButton(systemName: "pencil", tooltip: "Change \(label.prefix(1).lowercased() + label.dropFirst())",
                               size: 11, action: begin)
                        .disabled(disabled)
                        .accessibilityIdentifier("\(identifier).edit")
                }
            }
        }
        .onAppear(perform: restore)
        .onChange(of: draft) { _, text in keep(text) }
    }

    /// The drafts of the inspector, when this field has an item to keep its edit by.
    private var drafts: WorkItemInspectorDrafts? { ref == nil ? nil : context?.drafts }

    /// A half-typed edit of this field waits in the drafts: the field opens with it, and says from when.
    private func restore() {
        guard !editing, let ref, let drafts, let text = drafts.inline(ref, identifier) else { return }
        draft = text
        kept = drafts.inlineSince(ref, identifier)
        editing = true
    }

    /// Every change of an open edit goes to the drafts; the value the item holds removes the draft, unless a save runs.
    private func keep(_ text: String) {
        guard editing, let ref else { return }
        // While a save runs, the value the item holds is about to change, so typing the old value back is an edit.
        drafts?.setInline(text, ref, identifier, saved: saving ? nil : value)
    }

    private func forget() {
        if let ref { drafts?.setInline(nil, ref, identifier) }
        kept = nil
    }

    @ViewBuilder private var shown: some View {
        if markdown, let rendered = GenesisKit.host?.transcriptMarkdown(value, style: .workDocument) {
            rendered
        } else if markdown {
            Text(.init(value)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        } else {
            Text(verbatim: display ?? value)
                .font(monospaced ? .system(size: 11, design: .monospaced) : nil)
                .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("\(identifier).value")
        }
    }

    private func openButton(_ title: String) -> some View {
        Button(title, action: begin)
            .buttonStyle(.genHoverPlain())
            .disabled(disabled)
            .accessibilityLabel(title)
            .accessibilityIdentifier("\(identifier).edit")
    }

    private func begin() {
        guard !disabled else { return }
        draft = value
        kept = nil
        editing = true
    }

    /// Cancel and Esc throw the edit away, a kept one too.
    private func cancel() {
        guard !saving else { return }
        forget()
        editing = false
    }

    private func commit() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !saving, !(required && text.isEmpty) else { return }
        guard text != value else {
            forget()
            editing = false
            return
        }
        let sent = draft
        saving = true
        Task { @MainActor in
            let saved = await save(text)
            saving = false
            if saved {
                // Text typed in this field while the save ran is newer than the saved text: the field stays open
                // with it, and its draft stays.
                if draft != sent {
                    kept = nil
                    return
                }
                // A draft typed again while the save ran (the inspector closed and opened again) is newer than the
                // saved text: it stays.
                if let ref, let waiting = drafts?.inline(ref, identifier), waiting != sent {
                    kept = nil
                } else {
                    forget()
                }
                editing = false
            } else if draft == value, let ref {
                // The save was refused and the field holds the old value again: nothing differs, so nothing waits.
                drafts?.setInline(nil, ref, identifier)
            }
        }
    }
}

/// Puts the caret after the text of the field that takes the keys once it has focus. AppKit selects a field's whole
/// text when it takes the keys; for an edit that came back that would make the next key replace it.
private struct WorkCaretAtEnd: NSViewRepresentable {
    let text: String

    func makeNSView(context: Context) -> Probe { Probe(text: text) }
    func updateNSView(_ view: Probe, context: Context) {}

    final class Probe: NSView {
        private let text: String
        private var tries = 0

        init(text: String) {
            self.text = text
            super.init(frame: .zero)
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if window != nil, tries == 0 { place() }
        }

        /// The focus lands a turn or two after the field appears; a few short tries, then it gives up.
        private func place() {
            tries += 1
            if let editor = window?.firstResponder as? NSTextView, editor.string == text {
                editor.setSelectedRange(NSRange(location: (editor.string as NSString).length, length: 0))
                return
            }
            guard tries < 8 else { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.03) { [weak self] in self?.place() }
        }
    }
}

/// The open field of `WorkInlineText`. It owns the focus state, so a focus change elsewhere never runs the value's body.
private struct WorkInlineEditor: View {
    let label: String
    let identifier: String
    let multiline: Bool
    let monospaced: Bool
    let required: Bool
    let saving: Bool
    /// When the edit that came back was typed last; nil for an edit begun here.
    let kept: Date?
    @Binding var draft: String
    let cancel: () -> Void
    let commit: () -> Void
    @FocusState private var typing: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let kept {
                Text(verbatim: "Not saved yet: your edit from \(WorkWaitWords.moment(kept)). Cancel or Esc throws it away.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("\(identifier).kept")
            }
            Group {
                if multiline {
                    TextField(label, text: $draft, axis: .vertical).lineLimit(2...8)
                } else {
                    TextField(label, text: $draft).onSubmit(commit)
                }
            }
            .textFieldStyle(.roundedBorder)
            .font(monospaced ? .system(size: 11, design: .monospaced) : .system(size: 12))
            .focused($typing)
            // The reader clicked to change this value: the field takes the keys at once, no second click.
            .onAppear { typing = true }
            // A kept edit goes on where it stopped: the caret after its text, not the text selected whole, so the next
            // key does not replace it.
            .background { if kept != nil { WorkCaretAtEnd(text: draft) } }
            .onExitCommand(perform: cancel)
            .accessibilityLabel(label)
            .accessibilityIdentifier("\(identifier).field")
            HStack(spacing: 10) {
                if multiline {
                    Text("Return adds a line. ⌘Return saves.").font(.system(size: 11)).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                Button("Cancel", action: cancel)
                    .buttonStyle(.genHoverPlain())
                    .accessibilityIdentifier("\(identifier).cancel")
                Button(saving ? "Saving…" : "Save", action: commit)
                    .buttonStyle(.genHoverPlain())
                    .keyboardShortcut(multiline && typing ? KeyboardShortcut(.return, modifiers: .command) : nil)
                    .disabled(saving || (required && draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
                    .accessibilityIdentifier("\(identifier).save")
            }
            .font(.system(size: 12))
        }
    }
}
