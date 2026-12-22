import SwiftUI

/// The create sheet of the Work screen (Cmd N): the fields of the web's create dialog (type, title, project, parent,
/// severity, tags, for, start, due, estimate, description). Return adds the item; the new item opens when the store
/// answers. A refusal stays in the sheet with the store's words, and the fields stay as typed. Esc and any other close
/// keep typed words in the screen's drafts store, and the next opening shows them with a line that says from when;
/// Cancel throws them away, as the web's dialog does (work UX round 4, P6).
public struct WorkCreateSheet: View {
    @ObservedObject var model: WorkScreenModel
    @State private var item: WorkNewItem
    let close: () -> Void
    /// Where the typed fields wait while the sheet is closed.
    private let drafts: WorkItemInspectorDrafts
    /// What the sheet was opened with: Discard of kept fields starts from it again.
    private let opened: WorkNewItem
    /// When the kept fields the sheet opened with were typed; nil for a sheet that opened fresh.
    @State private var restored: Date?
    @State private var parentTitle: String?
    @State private var choosingParent = false
    @State private var start: Date?
    @State private var due: Date?
    @State private var estimate = ""
    @State private var submitting = false
    @State private var failure: String?
    /// Whether this sheet is still on screen: a create that answers after Esc closed it closes nothing, so a newer
    /// sheet stays open.
    @State private var presence = WorkCreatePresence()
    @FocusState private var titleFocused: Bool

    /// `drafts` is the screen's drafts store; nil takes the one of `model` (`WorkItemInspectorDrafts.store(for:)`).
    @MainActor public init(model: WorkScreenModel, item: WorkNewItem, drafts: WorkItemInspectorDrafts? = nil,
                close: @escaping () -> Void) {
        self.model = model
        let drafts = drafts ?? WorkItemInspectorDrafts.store(for: model)
        self.drafts = drafts
        opened = item
        let fields = Self.opening(item, kept: drafts.createDraft)
        _item = State(initialValue: fields.item)
        _start = State(initialValue: fields.start)
        _due = State(initialValue: fields.due)
        _estimate = State(initialValue: fields.estimate)
        _parentTitle = State(initialValue: fields.parentTitle)
        _restored = State(initialValue: drafts.createDraft?.at)
        self.close = close
    }

    /// The read parents of the sheet's project. A row without a project is one of the screen's own project.
    static func parentChoices(_ targets: [WorkMoveTarget], screen: String?, sheet: String) -> [WorkMoveTarget] {
        targets.filter { ($0.project ?? screen) == sheet }
    }

    /// The fields a sheet opens with: the kept ones when an earlier sheet closed with typed words, else `item`'s. The
    /// place the sheet opens for wins over the kept one: a sheet opened in another project, or under another parent,
    /// keeps the typed words but takes its project and parent from `item`, so Add never files them where the person
    /// no longer looks. The kept parent stays only in the same project when `item` names none.
    static func opening(_ item: WorkNewItem, kept: WorkCreateDraft?) -> WorkCreateDraft {
        guard var kept else {
            return WorkCreateDraft(item: item, start: date(item.start), due: date(item.due),
                                   estimate: item.estimate.map { $0.formatted(.number.grouping(.never)) } ?? "")
        }
        let parent = kept.item.project == item.project ? item.parent ?? kept.item.parent : item.parent
        if parent != kept.item.parent { kept.parentTitle = nil }
        kept.item.project = item.project
        kept.item.parent = parent
        return kept
    }

    /// Typed words worth keeping, as the web's `hasTypedWords`: a title, a description, who it is for, an estimate or a tag.
    static func hasTypedWords(_ fields: WorkCreateDraft) -> Bool {
        let words = [fields.item.title, fields.item.body ?? "", fields.item.for ?? "", fields.estimate]
        return !fields.item.tags.isEmpty || words.contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    /// The fields as they stand.
    private var fields: WorkCreateDraft {
        WorkCreateDraft(item: item, start: start, due: due, estimate: estimate, parentTitle: parentTitle)
    }

    /// Keeps the fields for the next opening at each change, or forgets them when no words are typed. Kept at once,
    /// every way the sheet can go (Esc, a switch of the hub's mode, a closed window) leaves them; only Add and Cancel
    /// forget them.
    private func keep() {
        let now = fields
        drafts.keepCreate(Self.hasTypedWords(now) ? WorkCreateDraft(now, at: Date()) : nil)
    }

    /// Cancel: the typed fields go, and the sheet closes.
    private func discard() {
        drafts.keepCreate(nil)
        close()
    }

    /// Discard of the kept line: the fields start again from what the sheet was opened with.
    private func discardKept() {
        let fresh = Self.opening(opened, kept: nil)
        item = fresh.item
        start = fresh.start
        due = fresh.due
        estimate = fresh.estimate
        parentTitle = nil
        restored = nil
        drafts.keepCreate(nil)
    }

    /// A `YYYY-MM-DD` day as the start of that day in the local calendar.
    static func date(_ day: String?) -> Date? {
        guard let parts = day?.split(separator: "-").compactMap({ Int($0) }), parts.count == 3 else { return nil }
        return Calendar.work.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
    }

    private var title: String { item.title.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// Hours as typed: a number with a dot or a comma; nil for empty or unreadable text.
    static func hours(_ text: String) -> Double? {
        let value = text.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ",", with: ".")
        guard !value.isEmpty, let hours = Double(value), hours >= 0 else { return nil }
        return hours
    }

    private var estimateReadable: Bool { estimate.trimmingCharacters(in: .whitespaces).isEmpty || Self.hours(estimate) != nil }

    /// A day as the store takes it: `YYYY-MM-DD` in the local calendar.
    static func day(_ date: Date?) -> String? {
        guard let date else { return nil }
        let parts = Calendar.work.dateComponents([.year, .month, .day], from: date)
        guard let year = parts.year, let month = parts.month, let day = parts.day else { return nil }
        return String(format: "%04d-%02d-%02d", year, month, day)
    }

    /// The item the sheet sends: the typed fields, the dates as days, the estimate in hours.
    var filled: WorkNewItem {
        var sent = item
        sent.start = Self.day(start)
        sent.due = Self.day(due)
        sent.estimate = Self.hours(estimate)
        return sent
    }

    public var body: some View {
        VStack(spacing: 0) {
            if let restored {
                keptLine(restored)
            }
            Form {
                Section {
                    Picker("Type", selection: $item.type) {
                        ForEach(WorkWords.types, id: \.self) { Text(WorkWords.type($0)).tag($0) }
                    }
                    .accessibilityIdentifier("work.create.type")
                    TextField("Title", text: $item.title, prompt: Text("What is to be done"))
                        .focused($titleFocused)
                        .accessibilityIdentifier("work.create.title")
                    // A project picked by hand leaves the parent of the old one behind; Discard of the kept line puts
                    // back the opening project and parent together, so it goes around this setter.
                    Picker("Project", selection: Binding(get: { item.project }, set: { project in
                        guard project != item.project else { return }
                        item.project = project
                        item.parent = nil
                        parentTitle = nil
                    })) {
                        ForEach(projectChoices, id: \.self) { Text(verbatim: $0).tag($0) }
                    }
                    .accessibilityIdentifier("work.create.project")
                    LabeledContent("Parent") { parentField }
                }
                Section {
                    Picker("Severity", selection: $item.severity) {
                        Text(WorkWords.severity(nil)).tag(String?.none)
                        ForEach(WorkWords.severities, id: \.self) { Text(WorkWords.severity($0)).tag(String?.some($0)) }
                    }
                    .accessibilityIdentifier("work.create.severity")
                    LabeledContent("Tags") {
                        WorkTagField(tags: item.tags, options: { [project = item.project] in
                            try await model.tagOptions($0, project: project)
                        }, change: { item.tags = $0; return true })
                    }
                    TextField("For", text: Binding(get: { item.for ?? "" }, set: { item.for = $0.isEmpty ? nil : $0 }),
                              prompt: Text("A person or an agent"))
                        .accessibilityIdentifier("work.create.for")
                    dayRow("Start", date: $start, identifier: "work.create.start")
                    dayRow("Due", date: $due, identifier: "work.create.due")
                    TextField("Estimate", text: $estimate, prompt: Text("Hours"))
                        .accessibilityIdentifier("work.create.estimate")
                    if !estimateReadable {
                        Text("Type the hours as a number, such as 1.5.").font(.system(size: 11)).foregroundStyle(KitPalette.removed)
                    }
                }
                Section("Description") {
                    TextEditor(text: Binding(get: { item.body ?? "" }, set: { item.body = $0.isEmpty ? nil : $0 }))
                        .font(.system(size: 12))
                        .frame(minHeight: 90)
                        .accessibilityLabel("Description")
                        .accessibilityIdentifier("work.create.body")
                }
            }
            .formStyle(.grouped)
            .disabled(submitting)
            if let failure {
                FailureInline(.unexpected(failure, outcome: "Could not add “\(title)”", action: "Add the item", area: "work"),
                              form: .compact, identifier: "work.create.failure") { Task { await submit() } }
                    .padding(.horizontal, 20)
            }
            HStack(spacing: 10) {
                if submitting { ProgressView().controlSize(.small).accessibilityLabel("Adding the item") }
                Spacer()
                KitButton("Cancel", kind: .ghost, identifier: "work.create.cancel", action: discard)
                    .instantTooltip("Close and throw the typed fields away. Esc closes and keeps them for the next new item.")
                    .frameProbe("work.create.cancel")
                    // The item is on its way to the store; only Esc leaves the sheet until the answer.
                    .disabled(submitting)
                KitButton("Add item", kind: .primary, identifier: "work.create.add") { Task { await submit() } }
                    .keyboardShortcut(.defaultAction)
                    .disabled(title.isEmpty || !estimateReadable || submitting)
            }
            .padding(.horizontal, 20).padding(.vertical, 14)
        }
        .frame(width: 480, height: 680)
        .onAppear {
            presence.shown = true
            titleFocused = true
        }
        .onDisappear { presence.shown = false }
        .onChange(of: fields.withoutTime) { keep() }
        // Esc closes and keeps what was typed; Cancel throws it away.
        .onExitCommand(perform: close)
        .accessibilityIdentifier("work.create")
    }

    /// The line over the fields that came back: since when they wait, and Discard to start again.
    private func keptLine(_ since: Date) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "clock.arrow.circlepath").foregroundStyle(.secondary).accessibilityHidden(true)
            Text(verbatim: "Not created yet: your item from \(WorkWaitWords.moment(since)).")
                .font(.system(size: 12)).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("work.create.kept.words")
            Spacer(minLength: 0)
            Button("Discard", action: discardKept)
                .buttonStyle(.genHoverPlain())
                .instantTooltip("Throw the kept words away and start from where this sheet was opened")
                .accessibilityIdentifier("work.create.kept.discard")
        }
        .padding(.horizontal, 20).padding(.top, 14)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("work.create.kept")
    }

    private var projectChoices: [String] {
        model.projects.contains(item.project) ? model.projects : [item.project] + model.projects
    }

    @ViewBuilder private var parentField: some View {
        HStack(spacing: 6) {
            Button { choosingParent = true } label: {
                Text(verbatim: parentTitle ?? item.parent ?? "None").lineLimit(1).truncationMode(.middle)
            }
            .buttonStyle(.genHoverPlain())
            .instantTooltip("Put the new item below another item")
            .accessibilityLabel("Parent, \(parentTitle ?? "none")")
            .accessibilityIdentifier("work.create.parent")
            .popover(isPresented: $choosingParent, arrowEdge: .bottom) {
                WorkMovePicker(heading: "Put it below", note: nil,
                               targets: Self.parentChoices(model.parentTargets(), screen: model.snapshot?.project ?? model.project,
                                                           sheet: item.project),
                               project: item.project, current: item.parent,
                               search: { query in try await model.searchParents(query).filter { $0.project == item.project } }) { ref in
                    choosingParent = false
                    item.parent = ref
                    parentTitle = model.title(for: ref) ?? ref
                } cancel: {
                    choosingParent = false
                }
            }
            if item.parent != nil {
                Button { item.parent = nil; parentTitle = nil } label: { Image(systemName: "xmark.circle.fill") }
                    .buttonStyle(.genHoverPlain())
                    .instantTooltip("No parent")
                    .accessibilityLabel("Remove the parent")
            }
        }
    }

    /// A day that is not set until the reader turns it on.
    private func dayRow(_ label: String, date: Binding<Date?>, identifier: String) -> some View {
        LabeledContent(label) {
            HStack(spacing: 8) {
                if let value = date.wrappedValue {
                    DatePicker(label, selection: Binding(get: { value }, set: { date.wrappedValue = $0 }),
                               displayedComponents: .date)
                        .labelsHidden()
                        .accessibilityIdentifier(identifier)
                    Button { date.wrappedValue = nil } label: { Image(systemName: "xmark.circle.fill") }
                        .buttonStyle(.genHoverPlain())
                        .instantTooltip("No \(label.lowercased()) day")
                        .accessibilityLabel("Remove the \(label.lowercased()) day")
                } else {
                    Button("Set a day") { date.wrappedValue = Calendar.work.startOfDay(for: Date()) }
                        .buttonStyle(.genHoverPlain())
                        .accessibilityIdentifier(identifier)
                }
            }
        }
    }

    /// Sends the item once; the sheet closes when the store took it.
    func submit() async {
        guard !submitting, !title.isEmpty, estimateReadable else { return }
        submitting = true
        failure = nil
        let sent = fields.withoutTime
        let presence = presence
        let reason = await model.create(filled)
        submitting = false
        if let reason {
            failure = reason
        } else {
            // Only the fields this sheet sent leave the drafts: words a newer sheet kept while the create ran stay.
            if drafts.createDraft.map({ $0.withoutTime == sent }) ?? true { drafts.keepCreate(nil) }
            if presence.shown { close() }
        }
    }
}

/// Whether one create sheet is on screen. A reference, so the end of a create that outlived its sheet reads the same
/// value as the sheet's `onDisappear` wrote.
@MainActor final class WorkCreatePresence {
    var shown = false
}

/// The typed fields of a create sheet that closed without Add or Cancel, kept in the screen's drafts store
/// (`WorkItemInspectorDrafts.createDraft`) for the next opening.
public struct WorkCreateDraft: Equatable, Sendable {
    public var item: WorkNewItem
    public var start: Date?
    public var due: Date?
    /// The estimate as typed.
    public var estimate: String
    public var parentTitle: String?
    /// When the fields last changed.
    public var at: Date

    public init(item: WorkNewItem, start: Date? = nil, due: Date? = nil, estimate: String = "", parentTitle: String? = nil,
                at: Date = Date()) {
        self.item = item; self.start = start; self.due = due; self.estimate = estimate; self.parentTitle = parentTitle
        self.at = at
    }

    init(_ fields: WorkCreateDraft, at: Date) {
        self = fields
        self.at = at
    }

    /// The fields without their time: a change of this is a change somebody made.
    var withoutTime: WorkCreateDraft { WorkCreateDraft(self, at: .distantPast) }
}

extension WorkItemInspectorDrafts {
    private static let stores = NSMapTable<WorkScreenModel, WorkItemInspectorDrafts>.weakToStrongObjects()

    /// The drafts store of `model`'s screen, one per screen model. The model lives as long as the hub, so typed words
    /// outlive the views that show them: a switch of the hub's mode removes the Work view and each `@StateObject` in it.
    public static func store(for model: WorkScreenModel) -> WorkItemInspectorDrafts {
        if let store = stores.object(forKey: model) { return store }
        let store = WorkItemInspectorDrafts()
        stores.setObject(store, forKey: model)
        return store
    }
}
