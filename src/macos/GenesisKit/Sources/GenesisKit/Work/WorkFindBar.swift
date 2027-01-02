import SwiftUI

/// Place above the Items scroll view. The Hub host owns Command-F and increments `focusRequest`.
/// Counts describe the same projection the list renders, including any archive rows already read.
@MainActor
public struct WorkFindBar: View {
    @Binding private var filter: WorkFilter
    private let matchedCount: Int
    private let totalCount: Int
    private let focusRequest: Int
    private let clearRequest: Int
    private let filterNotice: String?
    /// The project's snoozed items, which the list leaves out until the reader shows them.
    private let snoozedCount: Int
    /// The project's sprint that holds today.
    private let sprint: WorkSprintValue?
    /// The sessions of the project, so the worker facet reads by the session's name.
    private let sessions: [WorkSessionValue]
    private let onClear: () -> Void
    private let onSubmit: () -> Void
    @FocusState private var searchFocused: Bool
    @State private var query: String
    @State private var searchTask: Task<Void, Never>?

    public init(filter: Binding<WorkFilter>, matchedCount: Int, totalCount: Int,
                focusRequest: Int = 0, clearRequest: Int = 0, filterNotice: String? = nil,
                snoozedCount: Int = 0, sprint: WorkSprintValue? = nil, sessions: [WorkSessionValue] = [],
                onClear: @escaping () -> Void, onSubmit: @escaping () -> Void) {
        _filter = filter
        _query = State(initialValue: filter.wrappedValue.text)
        self.matchedCount = matchedCount
        self.totalCount = totalCount
        self.focusRequest = focusRequest
        self.clearRequest = clearRequest
        self.filterNotice = filterNotice
        self.snoozedCount = snoozedCount
        self.sprint = sprint
        self.sessions = sessions
        self.onClear = onClear
        self.onSubmit = onSubmit
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            WorkFindControlsLayout {
                search
                typeMenu
                stateMenu
                severityMenu
                mineButton
                assignedButton
            }
            if let worker = filter.worker { workerFacet(worker) }
            if filter.isActive {
                HStack(spacing: 12) {
                    Text(verbatim: "\(matchedCount) of \(Plural.count(totalCount, "item"))")
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("work.find.count")
                    Spacer(minLength: 0)
                    Button("Clear filters") {
                        edit("")
                        onClear()
                    }
                        .buttonStyle(.genHoverPlain())
                        .accessibilityIdentifier("work.find.clearFilters")
                }
                .font(.system(size: 11))
            }
            if let filterNotice, !filterNotice.isEmpty {
                Text(verbatim: filterNotice)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("work.find.notice")
            }
            if let sprint { WorkSprintLine(sprint: sprint) }
            if snoozedCount > 0 { snoozedLine }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .onChange(of: focusRequest) { _, _ in searchFocused = true }
        .onChange(of: clearRequest) { _, _ in edit("") }
        .onChange(of: filter.text) { _, text in
            guard query != text else { return }
            searchTask?.cancel()
            query = text
        }
        .onDisappear { searchTask?.cancel() }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Find work items")
    }

    private var search: some View {
        HStack(spacing: 7) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            TextField("Find items by words or ref", text: Binding(get: { query }, set: edit))
                .textFieldStyle(.plain)
                .font(.system(size: 12))
                .focused($searchFocused)
                .onSubmit {
                    searchTask?.cancel()
                    filter.text = query
                    onSubmit()
                }
                .onKeyPress(.escape) {
                    guard !query.isEmpty else { return .ignored }
                    edit("")
                    return .handled
                }
                .accessibilityLabel("Find items by words or ref")
                .accessibilityIdentifier("work.find.text")
            if !query.isEmpty {
                IconButton(systemName: "xmark.circle.fill", tooltip: "Clear the search text", size: 11) {
                    edit("")
                    searchFocused = true
                }
                .accessibilityLabel("Clear search")
                .accessibilityIdentifier("work.find.clearText")
            }
        }
        .padding(.horizontal, 9)
        .frame(minHeight: 30)
        .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 7))
        .overlay {
            RoundedRectangle(cornerRadius: 7)
                .strokeBorder(searchFocused ? Color.accentColor : Color.secondary.opacity(0.3),
                              lineWidth: searchFocused ? 1.5 : 0.5)
                .allowsHitTesting(false)
        }
        .contentShape(Rectangle())
        .onTapGesture { searchFocused = true }
    }

    private func edit(_ value: String) {
        query = value
        searchTask?.cancel()
        if value.isEmpty {
            filter.text = ""
        } else {
            searchTask = Task {
                try? await Task.sleep(for: .milliseconds(80))
                guard !Task.isCancelled else { return }
                filter.text = value
            }
        }
    }

    private var typeMenu: some View {
        facet("Type", values: WorkWords.types.filter { filter.types.contains($0) }.map(WorkWords.type),
              active: !filter.types.isEmpty, identifier: "work.find.type") {
            [.action("Any", checked: filter.types.isEmpty) { filter.types = [] }, .divider]
                + WorkWords.types.map { type in
                    .action(WorkWords.type(type), checked: filter.types.contains(type)) {
                        toggle(type, in: &filter.types)
                    }
                }
        }
    }

    private var stateMenu: some View {
        let choices = WorkFilter.StateGroup.allCases.filter { filter.states.contains($0) }
        let labels = choices.map { state in
            state == .open && choices.count > 1 ? WorkWords.state("open") : WorkWords.stateGroup(state)
        }
        return facet("State", values: labels, spokenValues: choices.map(WorkWords.stateGroup),
                     active: !filter.states.isEmpty, identifier: "work.find.state") {
            [.action("Any", checked: filter.states.isEmpty) { filter.states = [] }, .divider]
                + WorkFilter.StateGroup.allCases.map { state in
                    .action(WorkWords.stateGroup(state), checked: filter.states.contains(state)) {
                        toggle(state, in: &filter.states)
                    }
                }
        }
    }

    private var severityMenu: some View {
        facet("Severity", values: WorkWords.severities.filter { filter.severities.contains($0) }
            .map { WorkWords.severity($0) }, active: !filter.severities.isEmpty,
              identifier: "work.find.severity") {
            [.action("Any", checked: filter.severities.isEmpty) { filter.severities = [] }, .divider]
                + WorkWords.severities.map { severity in
                    .action(WorkWords.severity(severity), checked: filter.severities.contains(severity)) {
                        toggle(severity, in: &filter.severities)
                    }
                }
        }
    }

    private var mineButton: some View {
        check("Mine", isOn: $filter.mine, tooltip: "Show items you claimed and items nobody claimed",
              identifier: "work.find.mine")
    }

    private var assignedButton: some View {
        check("Assigned to me", isOn: $filter.assignedToMe,
              tooltip: "Show items whose assignee is you, whoever claimed them", identifier: "work.find.assigned")
    }

    /// The worker the list shows, by name, with the control that shows every worker's items again.
    private func workerFacet(_ worker: String) -> some View {
        let face = WorkSessionFace(actor: nil, label: worker, sessions: sessions)
        return HStack(spacing: 6) {
            Image(systemName: "person.crop.circle")
                .foregroundStyle(Color.accentColor)
                .accessibilityHidden(true)
            Text("Worker").foregroundStyle(.secondary)
            WorkSessionName(face: face, showModel: true)
                .foregroundStyle(Color.accentColor)
                .layoutPriority(1)
            IconButton(systemName: "xmark.circle.fill", tooltip: "Show the items of every worker", size: 11) {
                filter.worker = nil
            }
            .accessibilityLabel("Clear the worker")
            .accessibilityIdentifier("work.find.worker.clear")
        }
        .font(.system(size: 11))
        .padding(.leading, 8)
        .padding(.trailing, 2)
        .frame(minHeight: 24)
        .background(Color.accentColor.opacity(0.12), in: Capsule())
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(verbatim: "Worker \(face.spoken)"))
        .accessibilityIdentifier("work.find.worker")
    }

    private func check(_ title: String, isOn: Binding<Bool>, tooltip: String, identifier: String) -> some View {
        Button { isOn.wrappedValue.toggle() } label: {
            HStack(spacing: 5) {
                Image(systemName: isOn.wrappedValue ? "checkmark.square.fill" : "square")
                Text(title).lineLimit(1)
                Spacer(minLength: 0)
            }
            .font(.system(size: 11))
            .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
        }
        .buttonStyle(.genHoverPlain())
        .foregroundStyle(isOn.wrappedValue ? Color.accentColor : Color.primary)
        .instantTooltip(tooltip)
        .accessibilityLabel(title)
        .accessibilityValue(isOn.wrappedValue ? "On" : "Off")
        .accessibilityIdentifier(identifier)
    }

    /// The snoozed items the list leaves out, in words, with the one control that shows or hides them.
    private var snoozedLine: some View {
        HStack(spacing: 6) {
            Image(systemName: "moon.zzz").accessibilityHidden(true)
            // A narrow pane wraps the sentence instead of cutting its end off.
            Text(verbatim: Self.snoozedWords(snoozedCount, shown: filter.showsSnoozed))
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("work.find.snoozed.words")
            Button("\(filter.showsSnoozed ? "Hide" : "Show") \(snoozedCount == 1 ? "it" : "them")") { filter.showsSnoozed.toggle() }
                .buttonStyle(.genHoverPlain())
                .foregroundStyle(Color.accentColor)
                .instantTooltip(filter.showsSnoozed ? "Leave the snoozed items out until their day"
                                    : "List the snoozed items, each with the day it comes back")
                .accessibilityIdentifier("work.find.snoozed.toggle")
            Spacer(minLength: 0)
        }
        .font(.system(size: 11))
        .foregroundStyle(.secondary)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("work.find.snoozed")
    }

    nonisolated static func snoozedWords(_ count: Int, shown: Bool) -> String {
        if shown { return count == 1 ? "One snoozed item is shown." : "\(count) snoozed items are shown." }
        return count == 1 ? "One snoozed item is hidden until its day." : "\(count) snoozed items are hidden until their day."
    }

    private func facet(_ title: String, values: [String], spokenValues: [String]? = nil, active: Bool, identifier: String,
                       items: @escaping () -> [MenuButtonItem]) -> some View {
        let label = values.isEmpty ? title : "\(title): \(summary(values))"
        let spoken = (spokenValues ?? values).joined(separator: ", ")
        return MenuButton(items: items) {
            HStack(spacing: 4) {
                Text(verbatim: label).lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 0)
                Image(systemName: "chevron.down").font(.system(size: 8, weight: .semibold))
                    .accessibilityHidden(true)
            }
            .font(.system(size: 11))
            .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
        }
        .foregroundStyle(active ? Color.accentColor : Color.primary)
        .instantTooltip(label)
        .accessibilityLabel(title)
        .accessibilityValue(spoken.isEmpty ? "Any" : spoken)
        .accessibilityIdentifier(identifier)
    }

    private func summary(_ words: [String]) -> String {
        guard let first = words.first else { return "" }
        return words.count == 1 ? first : "\(first) +\(words.count - 1)"
    }

    private func toggle<Value: Hashable>(_ value: Value, in values: inout Set<Value>) {
        if values.contains(value) { values.remove(value) } else { values.insert(value) }
    }
}

/// The project's current sprint as one quiet line: its name, its days and when it ends. The Work web lists, adds and
/// edits sprints; this window only shows the one that holds today.
struct WorkSprintLine: View {
    let sprint: WorkSprintValue
    var now = Date()

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "flag").accessibilityHidden(true)
            Text(verbatim: sprint.name).fontWeight(.medium).foregroundStyle(.primary)
            Text(verbatim: Self.words(sprint, now: now))
            Spacer(minLength: 0)
        }
        .font(.system(size: 11))
        .foregroundStyle(.secondary)
        .lineLimit(1)
        .instantTooltip("The sprint that holds today. The Work web lists, adds and edits sprints.")
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("work.find.sprint")
    }

    /// "Dec 8 to Dec 19 · ends in 9 days".
    nonisolated static func words(_ sprint: WorkSprintValue, now: Date = Date()) -> String {
        let calendar = Calendar.work
        let days = WorkDateWords.daysFrom(sprint.end, now: now, calendar: calendar) ?? 0
        let end = days <= 0 ? "last day today" : days == 1 ? "ends tomorrow" : "ends in \(days) days"
        let start = WorkDateWords.text(sprint.start, style: "day", now: now, calendar: calendar)
        let last = WorkDateWords.text(sprint.end, style: "day", now: now, calendar: calendar)
        return "\(start) to \(last) · \(end)"
    }
}

/// One stable set of controls through every size: resizing never replaces the focused text field.
/// A wide pane uses one row. At medium widths facets follow the field. At 320 pt they form two rows.
struct WorkFindControlsLayout: Layout {
    private let gap: CGFloat = 8
    private let rowHeight: CGFloat = 30

    /// The least width of the find field beside the facets; below it the facets go under the field.
    private let leastSearchWidth: CGFloat = 200

    func frames(width: CGFloat, ideal: [CGFloat]) -> [CGRect] {
        // A facet is as wide as its label, so a chosen value ("Type: Bug +2") is never cut to "Type:…".
        let least: [CGFloat] = [60, 116, 76, 50, 104]
        let facets = least.indices.map { max(least[$0], min(ceil($0 < ideal.count ? ideal[$0] : 0), 190)) }
        let searchWidth = width - facets.reduce(0, +) - CGFloat(facets.count) * gap
        if width >= 525, searchWidth >= leastSearchWidth {
            var frames = [CGRect(x: 0, y: 0, width: searchWidth, height: rowHeight)]
            for facetWidth in facets {
                let x = (frames.last?.maxX ?? 0) + gap
                frames.append(CGRect(x: x, y: 0, width: facetWidth, height: rowHeight))
            }
            return frames
        }
        // Where every facet fits one line under the field at its own width, that line is the filter.
        if facets.reduce(0, +) + CGFloat(facets.count - 1) * gap <= width {
            var frames = [CGRect(x: 0, y: 0, width: width, height: rowHeight)]
            var x: CGFloat = 0
            for facetWidth in facets {
                frames.append(CGRect(x: x, y: rowHeight + gap, width: facetWidth, height: rowHeight))
                x += facetWidth + gap
            }
            return frames
        }
        // As many columns as hold the widest facet in each cell, so no label is cut; two at the least.
        let fits: (Int) -> Bool = { (width - CGFloat($0 - 1) * gap) / CGFloat($0) >= (facets.max() ?? 0) }
        let columns = width >= 560 && fits(facets.count) ? facets.count : width >= 400 && fits(3) ? 3 : 2
        let facetWidth = max(0, (width - CGFloat(columns - 1) * gap) / CGFloat(columns))
        return [CGRect(x: 0, y: 0, width: width, height: rowHeight)]
            + facets.indices.map { index in
                CGRect(x: CGFloat(index % columns) * (facetWidth + gap),
                       y: CGFloat(index / columns + 1) * (rowHeight + gap),
                       width: facetWidth, height: rowHeight)
            }
    }

    private func ideal(_ subviews: Subviews) -> [CGFloat] {
        subviews.dropFirst().map { $0.sizeThatFits(.unspecified).width }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = max(0, proposal.width ?? 740)
        return CGSize(width: width, height: frames(width: width, ideal: ideal(subviews)).map(\.maxY).max() ?? rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let positions = frames(width: bounds.width, ideal: ideal(subviews))
        for (subview, frame) in zip(subviews, positions) {
            subview.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY),
                          anchor: .topLeading, proposal: ProposedViewSize(frame.size))
        }
    }
}
