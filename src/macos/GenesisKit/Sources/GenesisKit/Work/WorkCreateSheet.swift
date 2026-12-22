import SwiftUI

/// The create sheet of the Work screen (Cmd N): the fields of the web's create dialog (type, title, project, parent,
/// severity, tags, for, start, due, estimate, description). Return adds the item, Esc closes; the new item opens when
/// the store answers. A refusal stays in the sheet with the store's words, and the fields stay as typed.
public struct WorkCreateSheet: View {
    @ObservedObject var model: WorkScreenModel
    @State private var item: WorkNewItem
    let close: () -> Void
    @State private var parentTitle: String?
    @State private var choosingParent = false
    @State private var start: Date?
    @State private var due: Date?
    @State private var estimate = ""
    @State private var submitting = false
    @State private var failure: String?
    @FocusState private var titleFocused: Bool

    public init(model: WorkScreenModel, item: WorkNewItem, close: @escaping () -> Void) {
        self.model = model
        _item = State(initialValue: item)
        _start = State(initialValue: Self.date(item.start))
        _due = State(initialValue: Self.date(item.due))
        _estimate = State(initialValue: item.estimate.map { $0.formatted(.number.grouping(.never)) } ?? "")
        self.close = close
    }

    /// The read parents of the sheet's project. A row without a project is one of the screen's own project.
    static func parentChoices(_ targets: [WorkMoveTarget], screen: String?, sheet: String) -> [WorkMoveTarget] {
        targets.filter { ($0.project ?? screen) == sheet }
    }

    /// A `YYYY-MM-DD` day as the start of that day in the local calendar.
    static func date(_ day: String?) -> Date? {
        guard let parts = day?.split(separator: "-").compactMap({ Int($0) }), parts.count == 3 else { return nil }
        return Calendar.current.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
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
        let parts = Calendar.current.dateComponents([.year, .month, .day], from: date)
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
            Form {
                Section {
                    Picker("Type", selection: $item.type) {
                        ForEach(WorkWords.types, id: \.self) { Text(WorkWords.type($0)).tag($0) }
                    }
                    .accessibilityIdentifier("work.create.type")
                    TextField("Title", text: $item.title, prompt: Text("What is to be done"))
                        .focused($titleFocused)
                        .accessibilityIdentifier("work.create.title")
                    Picker("Project", selection: $item.project) {
                        ForEach(projectChoices, id: \.self) { Text(verbatim: $0).tag($0) }
                    }
                    .onChange(of: item.project) { item.parent = nil; parentTitle = nil }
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
                // A dismissed sheet's late answer would close the next draft, so the sheet stays until the answer.
                KitButton("Cancel", kind: .ghost, identifier: "work.create.cancel") { close() }
                    .keyboardShortcut(.cancelAction)
                    .disabled(submitting)
                KitButton("Add item", kind: .primary, identifier: "work.create.add") { Task { await submit() } }
                    .keyboardShortcut(.defaultAction)
                    .disabled(title.isEmpty || !estimateReadable || submitting)
            }
            .padding(.horizontal, 20).padding(.vertical, 14)
        }
        .frame(width: 480, height: 680)
        .onAppear { titleFocused = true }
        .interactiveDismissDisabled(submitting)
        .accessibilityIdentifier("work.create")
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
                    Button("Set a day") { date.wrappedValue = Calendar.current.startOfDay(for: Date()) }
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
        let reason = await model.create(filled)
        submitting = false
        if let reason { failure = reason } else { close() }
    }
}
