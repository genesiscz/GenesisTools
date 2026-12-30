import SwiftUI

/// What a dry run of a state verb answered.
public struct WorkDryAnswer: Equatable, Sendable {
    /// Why the rules refuse the move, in the store's words.
    public var refusal: String?
    /// The state the item would have.
    public var becomes: String?
    /// What the move also does.
    public var notes: [String]

    public init(refusal: String? = nil, becomes: String? = nil, notes: [String] = []) {
        self.refusal = refusal
        self.becomes = becomes
        self.notes = notes
    }
}

/// One row of the state menu: a state and the verb that reaches it from the item's state (the web's `StateMenu`).
struct WorkStateRow: Identifiable, Equatable {
    enum Verb: String {
        case unaccept, accept, release, claim, finish, confirm, drop, reopen

        /// What the words the verb needs are called, for the three that ask.
        var asks: String? {
            switch self {
            case .finish: return "Proof: the command, where it ran, the commit"
            case .drop: return "Why nobody will do it"
            case .reopen: return "What is still wrong"
            default: return nil
            }
        }

        /// What the verb does to the item, for the three that ask (the web's `VERB_EFFECT`).
        var effect: String {
            switch self {
            case .finish: return "It closes as done. The proof goes into its log."
            case .drop: return "Nobody will do it. The reason goes into its log."
            case .reopen: return "It opens again, and its worker is told. The reason goes into its log."
            default: return ""
            }
        }

        /// The inspector's popover keeps its words under the same name, so both fields share one draft.
        var draftPurpose: String { rawValue }

        func action(ref: String, words: String, commits: [String] = []) -> WorkScreenAction {
            switch self {
            case .unaccept: return .unaccept(ref: ref)
            case .accept: return .accept(ref: ref)
            case .release: return .release(ref: ref)
            case .claim: return .claim(ref: ref)
            case .finish: return .finish(ref: ref, proof: words, commits: commits)
            case .confirm: return .confirm(refs: [ref])
            case .drop: return .drop(ref: ref, why: words)
            case .reopen: return .reopen(ref: ref, why: words)
            }
        }
    }

    /// Commit ids as a person types them: with commas or spaces between them.
    static func commits(_ typed: String) -> [String] {
        typed.split { $0 == "," || $0.isWhitespace }.map(String.init)
    }

    static let states = ["spotted", "open", "active", "fixed", "done", "dropped", "reopened"]

    let state: String
    let verb: Verb
    let current: Bool
    var answer: WorkDryAnswer?

    var id: String { state }
    var refusal: String? { current ? nil : answer?.refusal }
    var pickable: Bool { !current && refusal == nil }

    var hint: String {
        if current { return "now" }
        // A finish by somebody who may close the item does not wait for the owner, so the Fixed row says so.
        if state == "fixed", answer?.becomes == "done" { return "\(verb.rawValue), which makes it Done" }
        return verb.rawValue
    }

    static func verb(to target: String, from: String) -> Verb {
        switch target {
        case "spotted": return .unaccept
        case "open": return from == "active" ? .release : .accept
        case "active": return .claim
        case "fixed": return .finish
        case "done": return from == "fixed" ? .confirm : .finish
        case "dropped": return .drop
        default: return .reopen
        }
    }

    static func rows(from: String, answers: [String: WorkDryAnswer]) -> [WorkStateRow] {
        states.map { state in
            WorkStateRow(state: state, verb: verb(to: state, from: from), current: state == from,
                         answer: answers[state])
        }
    }
}

/// The menu of the selected item over the Work screen: state, worker, due day or tags. Escape and a click outside
/// close it.
public struct WorkMenuOverlay: View {
    @ObservedObject var model: WorkScreenModel
    let drafts: WorkItemInspectorDrafts

    public init(model: WorkScreenModel, drafts: WorkItemInspectorDrafts) {
        self.model = model
        self.drafts = drafts
    }

    public var body: some View {
        if let menu = model.menu {
            ZStack(alignment: .top) {
                Color.black.opacity(0.35)
                    .contentShape(Rectangle())
                    .onTapGesture { model.closeMenu() }
                    .accessibilityHidden(true)
                WorkMenuCard(model: model, drafts: drafts, menu: menu)
                    // A newer menu starts fresh, without the older one's words or failure.
                    .id(menu.id)
                    .padding(.top, 90)
            }
        }
    }
}

struct WorkMenuCard: View {
    @ObservedObject var model: WorkScreenModel
    let drafts: WorkItemInspectorDrafts
    let menu: WorkMenuRequest

    private var item: WorkItemDetail.Item? {
        model.itemDetail?.item.id == menu.ref ? model.itemDetail?.item : nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                if let item {
                    Image(systemName: WorkStateLook.symbol(item.state)).foregroundStyle(WorkStateLook.color(item.state))
                }
                Text(verbatim: menu.ref).font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary)
                Text(verbatim: item?.title ?? (model.failure == nil ? "Reading the item…" : menu.ref))
                    .font(.system(size: 12)).lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(12)
            Divider()
            if let item {
                content(item)
            } else if let failure = model.failure {
                FailureInline(.unexpected(failure, outcome: "Could not read \(menu.ref)", action: "Read the item"),
                              form: .compact, identifier: "work.menu.failure") { model.reload() }
                    .padding(12)
            } else {
                Text(verbatim: "Reading the item…").font(.system(size: 12)).foregroundStyle(.secondary).padding(12)
            }
        }
        .frame(width: 440)
        .background(Color(nsColor: KitPalette.background), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color.primary.opacity(0.15)))
        .shadow(radius: 20, y: 8)
        .onExitCommand { model.closeMenu() }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(menu.key.title)
        .accessibilityIdentifier("work.menu.\(menu.key.rawValue)")
    }

    @ViewBuilder private func content(_ item: WorkItemDetail.Item) -> some View {
        switch menu.key {
        case .state: WorkStateMenu(model: model, drafts: drafts, item: item)
        case .assign: WorkWorkerMenu(model: model, item: item)
        case .due: WorkDueMenu(model: model, item: item)
        case .tags:
            WorkTagMenu(model: model, item: item, writes: model.tagWrites(for: item.id))
                .padding(4)
        case .claim, .move: EmptyView()
        }
    }
}

/// The tags menu. Each edit writes the whole list, so it is built on the last edit until the item is read again.
struct WorkTagMenu: View {
    @ObservedObject var model: WorkScreenModel
    let item: WorkItemDetail.Item
    /// The model's list for this item, so a menu opened again before the item is read builds on the last edit.
    @ObservedObject var writes: WorkTagWrites

    var body: some View {
        let tags = item.tags ?? []
        let derived = tags.filter(WorkTagField.stateTags.contains)
        let own = tags.filter { !derived.contains($0) }
        WorkTagPicker(tags: writes.shown ?? own,
                      options: { [project = item.project] in try await model.tagOptions($0, project: project) },
                      change: { next in
                          writes.save(next) {
                              await model.writeTags(ref: item.id, tags: derived + $0, project: item.project)
                          }
                      },
                      close: { model.closeMenu() })
            .onAppear { writes.itemRead(own) }
            .onChange(of: item.tags) { _, read in
                writes.itemRead((read ?? []).filter { !WorkTagField.stateTags.contains($0) })
            }
    }
}

/// One choice of a menu: its number, mark, words, and the store's words when it is refused.
private struct WorkMenuChoice: Identifiable {
    let id: String
    let label: String
    var hint = ""
    var symbol: String
    var color: Color = .secondary
    var refusal: String?
    var disabled = false
    /// The item's state now.
    var checked = false
    var run: () -> Void
}

/// Numbered rows that a digit, the arrows with Return, or a click picks.
private struct WorkMenuList: View {
    let choices: [WorkMenuChoice]
    @State private var active = 0
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            ForEach(Array(choices.enumerated()), id: \.element.id) { index, choice in
                Button { pick(choice) } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(verbatim: index < 9 ? String(index + 1) : "")
                            .font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary).frame(width: 12)
                        Image(systemName: choice.symbol).foregroundStyle(choice.color).frame(width: 16)
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 8) {
                                Text(verbatim: choice.label).font(.system(size: 13)).lineLimit(1)
                                Text(verbatim: choice.hint).font(.system(size: 11)).foregroundStyle(.secondary)
                            }
                            if let refusal = choice.refusal {
                                Text(verbatim: refusal).font(.system(size: 11)).foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        Spacer(minLength: 0)
                        if choice.checked {
                            Image(systemName: "checkmark").font(.system(size: 11)).accessibilityLabel("Current state")
                        }
                    }
                    .padding(.horizontal, 10)
                    .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
                    .background(index == active ? Color.primary.opacity(0.08) : .clear,
                                in: RoundedRectangle(cornerRadius: 6))
                    .contentShape(Rectangle())
                    .opacity((choice.disabled && !choice.checked) || choice.refusal != nil ? 0.55 : 1)
                }
                .buttonStyle(.genHoverPlain())
                .disabled(choice.disabled || choice.refusal != nil)
                .accessibilityIdentifier("work.menu.row.\(choice.id)")
            }
        }
        .padding(6)
        .focusable()
        .focusEffectDisabled()
        .focused($focused)
        .onAppear { focused = true }
        .onKeyPress(phases: .down) { press in
            guard press.modifiers.isDisjoint(with: [.command, .control, .option]) else { return .ignored }
            if let number = Int(press.characters), number >= 1, number <= choices.count {
                pick(choices[number - 1])
            } else if press.key == .downArrow {
                active = (active + 1) % max(choices.count, 1)
            } else if press.key == .upArrow {
                active = (active + max(choices.count, 1) - 1) % max(choices.count, 1)
            } else if press.key == .return, choices.indices.contains(active) {
                pick(choices[active])
            } else {
                return .ignored
            }
            return .handled
        }
    }

    private func pick(_ choice: WorkMenuChoice) {
        guard !choice.disabled, choice.refusal == nil else { return }
        choice.run()
    }
}

/// Every state with the verb that reaches it; a refused one is grey with the reason, from a dry run of the verb. A
/// proof or a reason is asked inside the menu.
struct WorkStateMenu: View {
    @ObservedObject var model: WorkScreenModel
    @ObservedObject var drafts: WorkItemInspectorDrafts
    let item: WorkItemDetail.Item
    @State private var answers: [String: WorkDryAnswer]
    @State private var asked: WorkStateRow?
    /// The row whose words the verb dialog asks for, when the settings say "dialog".
    @State private var dialog: WorkStateRow?
    @State private var failure: String?
    @FocusState private var wordsFocused: Bool

    init(model: WorkScreenModel, drafts: WorkItemInspectorDrafts, item: WorkItemDetail.Item,
         answers: [String: WorkDryAnswer] = [:]) {
        self.model = model
        self.drafts = drafts
        self.item = item
        _answers = State(initialValue: answers)
    }

    /// A stand-in for the words of a verb, so a dry run judges the move itself and not the empty field.
    static let dryWords = "dry run"

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let asked {
                followUp(asked, inDialog: false)
                    // Escape steps back to the states; a second one closes the menu.
                    .onExitCommand { self.asked = nil }
            } else {
                WorkMenuList(choices: WorkStateRow.rows(from: item.state, answers: answers).map(choice))
            }
            if let failure {
                Text(verbatim: failure).font(.system(size: 11)).foregroundStyle(KitPalette.modified)
                    .fixedSize(horizontal: false, vertical: true).padding(.horizontal, 12).padding(.bottom, 10)
            }
        }
        .sheet(item: $dialog) { row in
            followUp(row, inDialog: true).frame(width: 440)
        }
        .task(id: item.state) {
            // Drawn first; the verbs are judged after.
            await Task.yield()
            for row in WorkStateRow.rows(from: item.state, answers: [:]) where !row.current {
                let answer = await model.dryRun(row.verb.action(ref: item.id, words: Self.dryWords))
                guard !Task.isCancelled else { return }
                answers[row.state] = answer
            }
        }
    }

    private func choice(_ row: WorkStateRow) -> WorkMenuChoice {
        WorkMenuChoice(id: row.state, label: WorkWords.state(row.state), hint: row.hint,
                       symbol: WorkStateLook.symbol(row.state), color: WorkStateLook.color(row.state),
                       refusal: row.refusal,
                       // An unjudged row waits for its dry run, so a refused move cannot be picked early.
                       disabled: row.current || row.answer == nil || model.pending.contains(item.id),
                       checked: row.current) {
            failure = nil
            if row.verb.asks == nil { run(row, words: "") }
            else if model.webSettings.asksInDialog { dialog = row }
            else { asked = row }
        }
    }

    private func key(_ row: WorkStateRow) -> WorkItemInspectorDrafts.Key {
        .init(ref: item.id, purpose: row.verb.draftPurpose)
    }

    private var commitsKey: WorkItemInspectorDrafts.Key { .init(ref: item.id, purpose: "finish-commits") }

    private func followUp(_ row: WorkStateRow, inDialog: Bool) -> some View {
        let text = drafts.binding(key(row))
        let commits = drafts.binding(commitsKey)
        let verb = row.verb.rawValue.capitalized
        let empty = text.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: inDialog ? "\(verb) “\(item.title)”"
                 : "\(WorkWords.state(item.state)) → \(WorkWords.state(row.state)), runs \(row.verb.rawValue)")
                .font(.system(size: inDialog ? 14 : 12, weight: inDialog ? .semibold : .medium))
            TextField(row.verb.asks ?? "", text: text, axis: .vertical)
                .textFieldStyle(.roundedBorder)
                .lineLimit(2...6)
                .focused($wordsFocused)
                .onAppear { wordsFocused = true }
                .onSubmit { run(row, words: text.wrappedValue) }
                .accessibilityIdentifier("work.menu.words")
            if row.verb == .finish {
                TextField("Commits, when there are some (for example abc1234, def5678)", text: commits)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { run(row, words: text.wrappedValue) }
                    .accessibilityIdentifier("work.menu.commits")
            }
            ForEach([row.verb.effect] + (row.answer?.notes ?? []), id: \.self) { note in
                Text(verbatim: note).font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if inDialog, let failure {
                Text(verbatim: failure).font(.system(size: 11)).foregroundStyle(KitPalette.modified)
            }
            HStack {
                Spacer()
                KitButton(inDialog ? "Cancel" : "Back", kind: .ghost, size: .small, identifier: "work.menu.back") {
                    // Cancel in the dialog throws the words away, as the web's does; Escape keeps them.
                    if inDialog {
                        text.wrappedValue = ""
                        // The commits draft is Finish's own: cancelling Drop or Reopen keeps it.
                        if row.verb == .finish {
                            commits.wrappedValue = ""
                        }
                        dialog = nil
                    } else { asked = nil }
                }
                KitButton(inDialog ? "\(verb) item" : verb, kind: .primary, size: .small, identifier: "work.menu.run") {
                    run(row, words: text.wrappedValue)
                }
                .disabled(empty || model.pending.contains(item.id))
            }
        }
        .padding(12)
    }

    private func run(_ row: WorkStateRow, words: String) {
        let words = words.trimmingCharacters(in: .whitespacesAndNewlines)
        guard row.verb.asks == nil || !words.isEmpty else { return }
        let ref = item.id
        // Taken at the press: the write can end after a newer edit or after another menu opened.
        let request = model.menu
        let commits = row.verb == .finish ? WorkStateRow.commits(drafts.binding(commitsKey).wrappedValue) : []
        let used = (row.verb.asks == nil ? [] : [key(row)]) + (row.verb == .finish ? [commitsKey] : [])
        let clearSent = drafts.holding(used)
        Task {
            if await model.write(row.verb.action(ref: ref, words: words, commits: commits)) {
                clearSent()
                dialog = nil
                model.closeMenu(request)
            } else {
                failure = model.lastOutcome?.message ?? "The change did not run."
            }
        }
    }
}

/// Me first, so `a` then Return claims; then the live sessions of the item's project, then Nobody (the web's
/// `WorkerMenu`).
struct WorkWorkerMenu: View {
    @ObservedObject var model: WorkScreenModel
    let item: WorkItemDetail.Item
    @State private var mine: WorkDryAnswer?
    @State private var failure: String?

    static let shownSessions = 7

    static func live(_ sessions: [WorkSessionValue], project: String?) -> [WorkSessionValue] {
        guard let project else { return [] }
        return Array(sessions.filter { $0.live == true && ($0.project == project || $0.projects.contains(project)) }
            .prefix(shownSessions))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            WorkMenuList(choices: choices)
            if let failure {
                Text(verbatim: failure).font(.system(size: 11)).foregroundStyle(KitPalette.modified)
                    .padding(.horizontal, 12).padding(.bottom, 10)
            }
        }
        .task { mine = await model.dryRun(.claim(ref: item.id)) }
    }

    private var choices: [WorkMenuChoice] {
        let assignee = item.assignee
        // `item` is the model's open item, so its links say whether a handoff holds the claim.
        let releases = model.itemDetail?.offersRelease == true
        let busy = model.pending.contains(item.id)
        let me = WorkMenuChoice(id: "me", label: "Me", hint: "claims it", symbol: "person.crop.circle.badge.checkmark",
                                refusal: mine?.refusal, disabled: busy || mine == nil) {
            finish([.claim(ref: item.id)])
        }
        let sessions = Self.live(model.sessions, project: item.project).map { session in
            WorkMenuChoice(id: session.sessionId, label: session.title ?? String(session.sessionId.prefix(8)),
                           hint: session.harnessLabel ?? session.harness, symbol: "circle.fill",
                           color: KitPalette.added, disabled: busy) {
                finish([.edit(ref: item.id, edit: WorkItemEdit(assignee: .set(session.sessionId)))])
            }
        }
        let nobody = WorkMenuChoice(id: "nobody", label: "Nobody", hint: releases ? "releases it" : "clears the assignee",
                                    symbol: "person.slash",
                                    refusal: !releases && assignee == nil ? "Nobody holds it now." : nil,
                                    disabled: busy) {
            finish((releases ? [.release(ref: item.id)] : [])
                + (assignee == nil ? [] : [.edit(ref: item.id, edit: WorkItemEdit(assignee: .clear))]))
        }
        return [me] + sessions + [nobody]
    }

    private func finish(_ actions: [WorkScreenAction]) {
        let request = model.menu
        Task {
            for action in actions {
                guard await model.write(action) else {
                    failure = model.lastOutcome?.message ?? "The change did not run."
                    return
                }
            }
            model.closeMenu(request)
        }
    }
}

struct WorkDueMenu: View {
    @ObservedObject var model: WorkScreenModel
    let item: WorkItemDetail.Item
    @State private var picked = Date()
    @State private var failure: String?

    private var due: String? { item.fields?["due"] }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            DatePicker("Due day", selection: $picked, displayedComponents: .date)
                .datePickerStyle(.graphical)
                .labelsHidden()
                .accessibilityIdentifier("work.menu.due")
            if let failure {
                Text(verbatim: failure).font(.system(size: 11)).foregroundStyle(KitPalette.modified)
            }
            HStack {
                if due != nil {
                    KitButton("Clear the due day", kind: .ghost, size: .small, identifier: "work.menu.due.clear") {
                        save(nil)
                    }
                }
                Spacer()
                KitButton("Set", kind: .primary, size: .small, identifier: "work.menu.due.set") {
                    save(WorkSnooze.day(picked, calendar: .work))
                }
            }
        }
        .padding(12)
        .disabled(model.pending.contains(item.id))
        .onAppear { if let due, let date = Self.date(due) { picked = date } }
    }

    static func date(_ day: String) -> Date? {
        let parts = day.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return Calendar.work.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
    }

    private func save(_ day: String?) {
        let request = model.menu
        Task {
            if await model.write(.setDue(ref: item.id, day: day)) { model.closeMenu(request) }
            else { failure = model.lastOutcome?.message ?? "The change did not run." }
        }
    }
}
