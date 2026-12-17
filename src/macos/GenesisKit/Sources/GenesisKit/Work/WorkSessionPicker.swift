import Foundation
import GenesisKitBase
import SwiftUI

/// Picks who an item names (its assignee, whom it waits for), as the web's person picker does (`PersonPicker.tsx`,
/// work UX round 4, points 6 and 12): a search field, then the live sessions, then the other sessions of the project,
/// then the people the project's items name, then the roles, and a typed name that is none of them. Each row is a
/// `WorkSessionName` with the session's project and when it last worked. Up and Down move the highlight, Return picks
/// it (or, with nothing highlighted, the first match of what was typed), Esc closes, as in `WorkMovePicker`. It is
/// built when its popover opens.
public struct WorkSessionPicker: View {
    /// What a picked session stores: its whole id (an assignee: the store's "me" of an agent is its session id), or
    /// the store's worker label ("claude-code 3f4e9da4"), which the web stores for whom an item waits.
    public enum Stores: Sendable { case sessionId, label }

    let sessions: [WorkSessionValue]
    let people: [String]
    let current: String?
    let project: String?
    let stores: Stores
    let nobody: Bool
    let cancel: (() -> Void)?
    let onPick: (String?) -> Void
    @State private var query = ""
    @State private var highlighted: String?
    @FocusState private var focused: Bool

    /// `project` keeps the sessions of that project (the `sessions` read of a project holds only those already);
    /// `nobody` offers a "Nobody" row that picks nil while something is picked; `cancel` runs on Esc.
    public init(sessions: [WorkSessionValue], people: [String], current: String?, project: String? = nil,
                stores: Stores = .sessionId, nobody: Bool = true, cancel: (() -> Void)? = nil,
                onPick: @escaping (String?) -> Void) {
        self.sessions = sessions
        self.people = people
        self.current = current
        self.project = project
        self.stores = stores
        self.nobody = nobody
        self.cancel = cancel
        self.onPick = onPick
    }

    public var body: some View {
        let choices = Self.choices(sessions: sessions, people: people, current: current, project: project, query: query,
                                   stores: stores, nobody: nobody)
        let rows = choices.rows
        VStack(alignment: .leading, spacing: 8) {
            TextField("Find a session or type a name", text: $query)
                .textFieldStyle(.roundedBorder)
                .focused($focused)
                .onSubmit { submit(rows) }
                .onKeyPress(.upArrow, phases: [.down, .repeat]) { _ in step(-1, in: rows) }
                .onKeyPress(.downArrow, phases: [.down, .repeat]) { _ in step(1, in: rows) }
                .onKeyPress(.escape) {
                    guard let cancel else { return .ignored }
                    cancel()
                    return .handled
                }
                .accessibilityLabel("Find a session or a person")
                .accessibilityIdentifier("work.person.find")
                .overlay(alignment: .trailing) {
                    if !query.isEmpty {
                        IconButton(systemName: "xmark.circle.fill", tooltip: "Clear the search", size: 11) {
                            query = ""
                            focused = true
                        }
                        .padding(.trailing, 2)
                        .accessibilityIdentifier("work.person.find.clear")
                    }
                }
            ScrollViewReader { proxy in
                FittedScroll(maxHeight: 340) {
                    LazyVStack(alignment: .leading, spacing: 1) {
                        ForEach(Self.lines(choices)) { line($0) }
                    }
                }
                .onChange(of: highlighted) { _, id in
                    if let id { proxy.scrollTo(id) }
                }
            }
            if sessions.isEmpty, query.isEmpty {
                Text("No session of this project is known yet. Type a name to use it.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(12)
        .frame(width: 340)
        .onAppear { focused = true }
        .onChange(of: query) { highlighted = nil }
        .accessibilityIdentifier("work.person.picker")
    }

    // MARK: - The choices

    /// One choice of the picker.
    public struct Row: Identifiable, Equatable, Sendable {
        public enum Group: String, Sendable, CaseIterable { case nobody, live, sessions, people, roles, typed }

        public let id: String
        public let group: Group
        /// What a pick stores; nil for Nobody.
        public let value: String?
        public let face: WorkSessionFace
    }

    /// The choices in their groups and order, and how many rows of a group the cap left out.
    public struct Choices: Equatable, Sendable {
        public var rows: [Row] = []
        public var cut: [Row.Group: Int] = [:]
    }

    /// At most this many rows of one group, as in the web's picker (`GROUP_ROWS`); typing finds the others.
    static let groupRows = 20
    /// The roles the store reads as a person, as the web's picker offers them (`ROLE_ORDER`).
    static let roles = [(token: "owner", name: "Owner"), (token: "lead", name: "Lead"), (token: "worker", name: "Worker"),
                        (token: "poster", name: "Poster")]

    /// The rows for `query`: Nobody (only while something is picked and nothing is typed), the live sessions and the
    /// other sessions of `project` (each the most recent first), the people, the roles, and the typed name when no row
    /// is exactly it. One row per person or session: a name without regard to case, a session by its id.
    public static func choices(sessions: [WorkSessionValue], people: [String], current: String?, project: String?,
                               query: String, stores: Stores = .sessionId, nobody: Bool = true) -> Choices {
        let typed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let needle = typed.lowercased()
        var listed = Set<String>()
        var groups: [Row.Group: [Row]] = [:]
        func key(_ face: WorkSessionFace) -> String {
            // A session by its whole id when it is known, so two sessions that share their first eight characters
            // both list, as the web's picker keys them.
            face.kind == .session ? "session " + (face.sessionId ?? face.shortId ?? face.label).lowercased()
                : face.label.lowercased()
        }
        func add(_ group: Row.Group, _ value: String, _ face: WorkSessionFace) {
            let key = key(face)
            guard listed.insert(key).inserted else { return }
            groups[group, default: []].append(Row(id: "\(group.rawValue):\(key)", group: group, value: value, face: face))
        }
        func stored(_ face: WorkSessionFace) -> String {
            stores == .sessionId ? (face.sessionId ?? face.label) : face.label
        }
        let here = sessions.enumerated().filter { _, session in
            guard let project, session.project != nil || !session.projects.isEmpty else { return true }
            return session.project == project || session.projects.contains(project)
        }
        let recent = here.sorted { left, right in
            let (a, b) = (left.element.lastAt ?? .distantPast, right.element.lastAt ?? .distantPast)
            return a != b ? a > b : left.offset < right.offset
        }.map(\.element)
        for session in recent where session.live == true {
            let face = WorkSessionFace(actor: nil, label: session.sessionId, sessions: sessions)
            add(.live, stored(face), face)
        }
        for session in recent where session.live != true {
            let face = WorkSessionFace(actor: nil, label: session.sessionId, sessions: sessions)
            add(.sessions, stored(face), face)
        }
        let roleTokens = Set(roles.map(\.token))
        for name in people + [current].compactMap({ $0 }) {
            let face = WorkSessionFace(actor: nil, label: name, sessions: sessions)
            switch face.kind {
            case .session: add(.sessions, stored(face), face)
            case .owner: continue // the Owner of the roles
            case .name:
                if !roleTokens.contains(name.lowercased()) { add(.people, face.label, face) }
            }
        }
        for role in roles {
            add(.roles, role.token, WorkSessionFace(actor: nil, label: role.name, sessions: []))
        }

        func matches(_ row: Row) -> Bool {
            guard !needle.isEmpty else { return true }
            let face = row.face
            return [face.name, face.title, face.text, face.label, face.sessionId, face.shortId, face.project,
                    face.harness, face.harnessLabel, row.value]
                .compactMap { $0 }.contains { $0.lowercased().contains(needle) }
        }
        var choices = Choices()
        if nobody, current != nil, needle.isEmpty {
            choices.rows.append(Row(id: "nobody", group: .nobody, value: nil,
                                    face: WorkSessionFace(actor: nil, label: "Nobody", sessions: [])))
        }
        var exact = false
        for group in [Row.Group.live, .sessions, .people, .roles] {
            let matched = (groups[group] ?? []).filter(matches)
            exact = exact || matched.contains { row in
                [row.value, row.face.name, row.face.text].compactMap { $0 }.contains { $0.lowercased() == needle }
            }
            choices.rows += matched.prefix(groupRows)
            if matched.count > groupRows { choices.cut[group] = matched.count - groupRows }
        }
        if !typed.isEmpty, !exact {
            choices.rows.append(Row(id: "typed", group: .typed, value: typed,
                                    face: WorkSessionFace(actor: nil, label: typed, sessions: sessions)))
        }
        return choices
    }

    /// The names the project's items carry as their worker or their assignee (the index, else the snapshot's rows),
    /// the most used first, one spelling of each.
    @MainActor public static func people(of model: WorkScreenModel) -> [String] {
        var rows = model.index
        if rows.isEmpty, let snapshot = model.snapshot { rows = snapshot.containers.flatMap(\.members) }
        let triage = model.snapshot?.triage.compactMap(\.worker) ?? []
        return people(rows.flatMap { [$0.worker, $0.assignee].compactMap { $0 } } + triage)
    }

    /// `names` by how often each comes, the most first; one spelling of a name without regard to case, the first met.
    static func people(_ names: [String]) -> [String] {
        var seen: [String: (name: String, count: Int, first: Int)] = [:]
        for (index, raw) in names.enumerated() {
            let name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty else { continue }
            seen[name.lowercased(), default: (name, 0, index)].count += 1
        }
        return seen.values.sorted { $0.count != $1.count ? $0.count > $1.count : $0.first < $1.first }.map(\.name)
    }

    // MARK: - Drawing

    /// A row, a group's heading, or the line under a group the cap cut.
    enum Line: Identifiable {
        case heading(Row.Group)
        case row(Row)
        case more(Row.Group, Int)

        var id: String {
            switch self {
            case let .heading(group): return "heading:\(group.rawValue)"
            case let .row(row): return row.id
            case let .more(group, _): return "more:\(group.rawValue)"
            }
        }
    }

    static func lines(_ choices: Choices) -> [Line] {
        var lines: [Line] = []
        var last: Row.Group?
        for row in choices.rows {
            if row.group != last {
                if let last, let count = choices.cut[last] { lines.append(.more(last, count)) }
                if title(row.group) != nil { lines.append(.heading(row.group)) }
                last = row.group
            }
            lines.append(.row(row))
        }
        if let last, let count = choices.cut[last] { lines.append(.more(last, count)) }
        return lines
    }

    static func title(_ group: Row.Group) -> String? {
        switch group {
        case .live: return "Live sessions"
        case .sessions: return "Other sessions"
        case .people: return "People"
        case .roles: return "Roles"
        case .nobody, .typed: return nil
        }
    }

    @ViewBuilder private func line(_ line: Line) -> some View {
        switch line {
        case let .heading(group):
            Text(Self.title(group) ?? "")
                .font(.system(size: 11)).foregroundStyle(.secondary)
                .padding(.horizontal, 6).padding(.top, 6).padding(.bottom, 1)
                .accessibilityAddTraits(.isHeader)
                .id(line.id)
        case let .more(_, count):
            Text("Type to find \(count) more.")
                .font(.system(size: 11)).foregroundStyle(.secondary)
                .padding(.horizontal, 6).padding(.vertical, 2)
                .id(line.id)
        case let .row(row):
            rowView(row)
        }
    }

    private func rowView(_ row: Row) -> some View {
        let picked = isPicked(row)
        return HStack(spacing: 8) {
            // The pick has a check mark, so it is not told by a colour alone.
            Image(systemName: "checkmark")
                .font(.system(size: 10, weight: .semibold))
                .opacity(picked ? 1 : 0)
                .frame(width: 12)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                switch row.group {
                case .nobody: Text("Nobody")
                case .typed: Text(verbatim: "Use “\(row.value ?? "")”")
                default: WorkSessionName(face: row.face, showModel: true)
                }
                if row.face.kind == .session, row.face.project != nil || row.face.lastAt != nil {
                    WorkSessionHint(project: row.face.project, lastAt: row.face.lastAt)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 3).padding(.horizontal, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 5, style: .continuous)
            .fill(highlighted == row.id ? Color.accentColor.opacity(0.15) : Color.clear))
        .contentShape(Rectangle())
        .rowButton(cornerRadius: 5) { onPick(row.value) }
        .accessibilityLabel(Self.spoken(row))
        .accessibilityAddTraits(picked ? .isSelected : [])
        .accessibilityIdentifier("work.person.row.\(row.id)")
        .id(row.id)
    }

    static func spoken(_ row: Row) -> String {
        switch row.group {
        case .nobody: return "Nobody"
        case .typed: return "Use \(row.value ?? "")"
        case .live: return row.face.spoken + ", live"
        default: return row.face.spoken
        }
    }

    /// Whether `row` names what is picked now, however either is spelled.
    private func isPicked(_ row: Row) -> Bool {
        guard let current, let value = row.value else { return false }
        return WorkFilter.workerKey(current) == WorkFilter.workerKey(value)
    }

    /// Return picks the highlighted row; with none, the first match of what was typed. With nothing typed it picks
    /// nothing, so a stray Return never clears the value (Nobody is the first row then).
    private func submit(_ rows: [Row]) {
        if let highlighted, let row = rows.first(where: { $0.id == highlighted }) {
            onPick(row.value)
            return
        }
        guard !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let first = rows.first(where: { $0.group != .nobody }) else { return }
        onPick(first.value)
    }

    private func step(_ delta: Int, in rows: [Row]) -> KeyPress.Result {
        guard !rows.isEmpty else { return .ignored }
        let index = highlighted.flatMap { id in rows.firstIndex { $0.id == id } }
        let next = index.map { min(max(0, $0 + delta), rows.count - 1) } ?? (delta > 0 ? 0 : rows.count - 1)
        highlighted = rows[next].id
        return .handled
    }
}

/// A session row's second line: its project and when it last worked ("App · active 5 min ago"), in the web's words.
/// Only this line follows the clock, once a minute.
private struct WorkSessionHint: View {
    let project: String?
    let lastAt: Date?

    var body: some View {
        TimelineView(.everyMinute) { context in
            Text(verbatim: [project, lastAt.map {
                "active " + WorkDateWords.relative($0, isDay: false, now: context.date, calendar: .work)
            }].compactMap { $0 }.joined(separator: " · "))
                .font(.system(size: 11)).foregroundStyle(.secondary)
                .lineLimit(1).truncationMode(.middle)
        }
    }
}

// MARK: - A person in a field

/// A value that names who (the Assignee, "Who it waits for"): at rest the name through `WorkSessionName`, with a copy
/// of a session's whole id and a pencil; a click opens `WorkSessionPicker` in a popover, built when it opens. The edit
/// and its Undo are the caller's `pick`; a refused one says why in the screen's notice.
struct WorkPersonField: View {
    let value: String?
    /// The words of the button while nobody is named.
    let empty: String
    /// What the value is, for the pencil's tooltip and VoiceOver.
    let label: String
    let identifier: String
    var stores: WorkSessionPicker.Stores = .sessionId
    /// The picker offers Nobody, which picks nil.
    var nobody = true
    var disabled = false
    let pick: @MainActor (String?) async -> Bool
    @Environment(\.workEditContext) private var context
    @State private var choosing = false
    @State private var saving = false

    var body: some View {
        Group {
            if let value, !value.isEmpty {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    WorkSessionName(face: WorkSessionFace(actor: nil, label: value, sessions: context?.sessions ?? []),
                                    copy: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("\(identifier).value")
                    IconButton(systemName: "pencil", tooltip: "Change \(label.prefix(1).lowercased() + label.dropFirst())",
                               size: 11, action: open)
                        .disabled(disabled || saving)
                        .accessibilityIdentifier("\(identifier).edit")
                }
            } else {
                // Secondary, as every prompt of the inspector is: in the value's colour it read as a saved value.
                Button(empty, action: open)
                    .buttonStyle(.genHoverPlain())
                    .foregroundStyle(.secondary)
                    .disabled(disabled || saving)
                    .accessibilityLabel(empty)
                    .accessibilityIdentifier("\(identifier).edit")
            }
        }
        .popover(isPresented: $choosing, arrowEdge: .bottom) {
            WorkSessionPicker(sessions: context?.sessions ?? [],
                              people: context.map { WorkSessionPicker.people(of: $0.model) } ?? [],
                              current: value, project: context?.model.project, stores: stores, nobody: nobody,
                              cancel: { choosing = false }) { picked in choose(picked) }
        }
    }

    private func open() {
        guard !disabled, !saving else { return }
        choosing = true
    }

    /// Closes the picker and saves the pick, unless it names who is there already.
    private func choose(_ picked: String?) {
        choosing = false
        let same: Bool
        switch (value, picked) {
        case let (now?, next?): same = WorkFilter.workerKey(now) == WorkFilter.workerKey(next)
        case (nil, nil): same = true
        default: same = false
        }
        guard !same else { return }
        saving = true
        Task { @MainActor in
            _ = await pick(picked)
            saving = false
        }
    }
}

// MARK: - What the edits in place read from the screen

/// The screen, its sessions and its drafts store, for the edits in place of the inspector: the person fields name a
/// session by the screen's `sessions` and list its people, and `WorkInlineText` keeps a half-typed edit in the drafts.
/// The inspector sets it with `.workEditContext(model:drafts:)`; without it a picker offers the roles and a typed
/// name, and an edit lives only as long as its field.
public struct WorkEditContext: Equatable {
    let model: WorkScreenModel
    let drafts: WorkItemInspectorDrafts
    let sessions: [WorkSessionValue]

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.model === rhs.model && lhs.drafts === rhs.drafts && lhs.sessions == rhs.sessions
    }
}

private struct WorkEditContextKey: EnvironmentKey {
    static let defaultValue: WorkEditContext? = nil
}

extension EnvironmentValues {
    var workEditContext: WorkEditContext? {
        get { self[WorkEditContextKey.self] }
        set { self[WorkEditContextKey.self] = newValue }
    }
}

public extension View {
    /// Gives the edits in place below the screen's sessions, people and drafts. A view that observes `model` sets it,
    /// so a new read of the sessions reaches the names at once.
    @MainActor func workEditContext(model: WorkScreenModel, drafts: WorkItemInspectorDrafts) -> some View {
        environment(\.workEditContext, WorkEditContext(model: model, drafts: drafts, sessions: model.sessions))
    }
}
