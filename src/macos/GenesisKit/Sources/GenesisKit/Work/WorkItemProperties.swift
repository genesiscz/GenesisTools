import SwiftUI

/// Sizes the item inspector's layout shares.
enum WorkInspectorMetrics {
    /// A section's title: larger than any heading inside an item's own text (`TranscriptMarkdownStyle.workDocument`).
    static let sectionTitle: CGFloat = 13
    /// The label column of a property row: "What a user sees" fits on one line.
    static let labelWidth: CGFloat = 110
    /// From this inspector width on, the short property groups stand two to a row.
    static let twoUpWidth: CGFloat = 600
}

extension TranscriptMarkdownStyle {
    /// An item's description and acceptance: the inspector's 12 pt text, and headings no larger than a section's title,
    /// so a "## Summary" in the text never reads as a section of the inspector.
    static let workDocument: TranscriptMarkdownStyle = {
        var style = TranscriptMarkdownStyle.sessionTranscript
        style.bodySize = 12
        style.blockSpacing = 8
        style.headingScale = 1
        style.headingSizes = [12.5, 12, 12, 11.5, 11.5, 11.5]
        return style
    }()
}

/// An item's own text (its description, its acceptance) as a document: a quiet surface that sets it apart from the
/// inspector's properties and headings.
struct WorkInspectorDocument<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        content
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Color.primary.opacity(0.07)))
    }
}

/// One property: its label in the label column, its value beside it on the same baseline. A row of text reads as one
/// element ("Due, Dec 12"); a row with a control keeps its control.
struct WorkPropertyRow<Value: View>: View {
    let label: String
    let combines: Bool
    let value: Value

    init(_ label: String, combines: Bool = true, @ViewBuilder value: () -> Value) {
        self.label = label
        self.combines = combines
        self.value = value()
    }

    @ViewBuilder var body: some View {
        let row = HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(label)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(width: WorkInspectorMetrics.labelWidth, alignment: .leading)
            value.frame(maxWidth: .infinity, alignment: .leading)
        }
        if combines {
            row.accessibilityElement(children: .combine)
        } else {
            row.accessibilityElement(children: .contain).accessibilityLabel(label)
        }
    }
}

extension View {
    /// A hairline in the gap above a row of an inspector list (its blockers, its triggers), instead of a box around it.
    func workRowDivider(_ shown: Bool, gap: CGFloat = 8) -> some View {
        overlay(alignment: .top) {
            if shown {
                Rectangle().fill(KitPalette.hairline).frame(height: 1).offset(y: -gap / 2).accessibilityHidden(true)
            }
        }
    }
}

/// The words of the property values the store keeps as plain text.
enum WorkPropertyWords {
    /// An estimate in hours: "2 h", "1.5 h", "45 min". Text that is no number stays as it is.
    static func hours(_ text: String) -> String {
        guard let hours = Double(text.trimmingCharacters(in: .whitespaces)), hours >= 0 else { return text }
        if hours > 0, hours < 1 { return "\(Int((hours * 60).rounded())) min" }
        let rounded = (hours * 100).rounded() / 100
        return rounded == rounded.rounded() ? "\(Int(rounded)) h" : "\(rounded) h"
    }

    /// `fields.production`: whether a live user can hit it.
    static func production(_ text: String) -> String {
        switch text {
        case "true": return "Yes, a live user can hit it"
        case "false": return "No"
        default: return text
        }
    }

    /// An assignee as the inspector shows it: the owner as "me", an agent's session as "session 3f4e9da4".
    static func assignee(_ value: String) -> String {
        if value.caseInsensitiveCompare(WorkAssigneeBlock.owner) == .orderedSame { return "me" }
        let session = #"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"#
        if value.range(of: session, options: [.regularExpression, .caseInsensitive]) != nil {
            return "session \(value.prefix(8))"
        }
        return value
    }
}

/// The properties of an item as label and value rows, in the groups the inspector shows: the item, its people, its plan,
/// the facts a report carries (a bug's "Bug facts") and its dates. One column in a narrow inspector; from
/// `WorkInspectorMetrics.twoUpWidth` on, the short groups stand two to a row and the facts keep the full width.
struct WorkItemProperties<Assignee: View>: View {
    enum Group: String, CaseIterable { case item, people, plan, facts, dates }

    /// The fields a group shows; the others show in the item group under their own names.
    static var shownFields: Set<String> { ["start", "due", "estimate", "where", "why", "userSees", "cost", "measured", "production"] }

    let item: WorkItemDetail.Item
    let twoUp: Bool
    let projectRoot: String?
    /// The assignee row's control; nil leaves the row out.
    let assignee: Assignee?
    /// The looks of the type, severity and project labels (`WorkScreenModel.labelWorld`).
    var world: WorkLabelWorld = .empty
    /// The open project's sessions, so a worker or a maker reads by its session's title.
    var sessions: [WorkSessionValue] = []
    /// The web's saved settings: the time tones of the Start, Due and Dates rows.
    var settings: WorkWebSettings = .defaults
    /// Shows the list filtered to a worker (`WorkScreenModel.showWorker`); nil leaves the Worker's name a plain value.
    var showWorker: ((String) -> Void)?

    var body: some View {
        let shown = Group.allCases.filter(has)
        if twoUp {
            let short = shown.filter { $0 != .facts }
            VStack(alignment: .leading, spacing: 14) {
                ForEach(Array(stride(from: 0, to: short.count, by: 2)), id: \.self) { index in
                    HStack(alignment: .top, spacing: 24) {
                        group(short[index]).frame(maxWidth: .infinity, alignment: .topLeading)
                        if index + 1 < short.count {
                            group(short[index + 1]).frame(maxWidth: .infinity, alignment: .topLeading)
                        } else {
                            Color.clear.frame(maxWidth: .infinity, maxHeight: 0)
                        }
                    }
                }
                if shown.contains(.facts) { group(.facts) }
            }
        } else {
            VStack(alignment: .leading, spacing: 14) {
                ForEach(shown, id: \.self) { group($0) }
            }
        }
    }

    private var fields: [String: String] { item.fields ?? [:] }

    private func field(_ key: String) -> String? {
        fields[key].flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
    }

    private var otherFields: [String] {
        fields.keys.filter { !Self.shownFields.contains($0) && field($0) != nil }.sorted()
    }

    private static var factKeys: [String] { ["where", "why", "userSees", "cost", "measured", "production"] }

    private func has(_ group: Group) -> Bool {
        switch group {
        case .item: return true
        case .people: return assignee != nil || item.worker?.isEmpty == false || item.createdByLabel != nil
        case .plan: return ["start", "due", "estimate"].contains { field($0) != nil }
        case .facts: return Self.factKeys.contains { field($0) != nil }
        case .dates: return item.createdTs != nil || item.updatedTs != nil || item.closedTs != nil
        }
    }

    private func title(_ group: Group) -> String {
        switch group {
        case .item: return "Item"
        case .people: return "People"
        case .plan: return "Plan"
        case .facts: return ["bug": "Bug facts", "incident": "Incident facts"][item.type] ?? "Facts"
        case .dates: return "Dates"
        }
    }

    private func group(_ group: Group) -> some View {
        WorkInspectorSection(title(group), identifier: "work.detail.group.\(group.rawValue)") {
            VStack(alignment: .leading, spacing: 7) { rows(group) }
        }
        .frameProbe("work.detail.group.\(group.rawValue)")
    }

    @ViewBuilder private func rows(_ group: Group) -> some View {
        switch group {
        case .item:
            WorkPropertyRow("Type") {
                WorkLabelChip(kind: .type, value: item.type, world: world).frameProbe("work.detail.label.type")
            }
            WorkPropertyRow("State") {
                Label(WorkWords.state(item.state), systemImage: WorkStateLook.symbol(item.state))
                    .foregroundStyle(WorkStateLook.color(item.state))
            }
            // A bug or an incident is judged; another type shows a severity only when it has one.
            if item.severity != nil || ["bug", "incident"].contains(item.type) {
            WorkPropertyRow("Severity") {
                if let severity = item.severity {
                    WorkLabelChip(kind: .severity, value: severity, world: world).frameProbe("work.detail.label.severity")
                } else {
                    Text("Not judged").foregroundStyle(.secondary)
                }
            }
            }
            ForEach(otherFields, id: \.self) { key in
                WorkPropertyRow(WorkWords.field(key)) { text(field(key) ?? "") }
            }
        case .people:
            if let assignee {
                WorkPropertyRow("Assignee", combines: false) { assignee }
            }
            if let worker = item.worker, !worker.isEmpty {
                let face = WorkSessionFace(actor: item.workerActor, label: worker, sessions: sessions)
                // The name filters the list to this worker; the chip copies the whole session id.
                WorkPropertyRow("Worker", combines: false) {
                    WorkSessionName(face: face, copy: true, showModel: true,
                                    onOpen: showWorker.map { show in { show(face.sessionId ?? face.label) } })
                        .frameProbe("work.detail.worker")
                        .accessibilityIdentifier("work.detail.worker")
                }
            }
            if let by = item.createdByLabel {
                WorkPropertyRow("Created by") {
                    WorkSessionName(face: WorkSessionFace(actor: item.createdByActor, label: by, sessions: sessions))
                }
            }
        case .plan:
            if let start = field("start") { WorkPropertyRow("Start") { time("start", start) } }
            if let due = field("due") { WorkPropertyRow("Due") { time("due", due) } }
            if let estimate = field("estimate") {
                WorkPropertyRow("Estimate") { Text(verbatim: WorkPropertyWords.hours(estimate)) }
            }
        case .facts:
            if let place = field("where") {
                WorkPropertyRow("Where", combines: false) { WorkInspectorPath(value: place, root: projectRoot) }
            }
            if let why = field("why") { WorkPropertyRow("Why") { text(why) } }
            if let sees = field("userSees") { WorkPropertyRow(WorkWords.field("userSees")) { text(sees) } }
            if let cost = field("cost") { WorkPropertyRow("Cost") { text(cost) } }
            if let measured = field("measured") { WorkPropertyRow("Measured") { text(measured) } }
            if let production = field("production") {
                WorkPropertyRow("In production") { Text(verbatim: WorkPropertyWords.production(production)) }
            }
        case .dates:
            if let created = item.createdTs { WorkPropertyRow("Created") { time("created", created) } }
            if let updated = item.updatedTs { WorkPropertyRow("Updated") { time("updated", updated) } }
            if let closed = item.closedTs { WorkPropertyRow("Closed") { time("closed", closed) } }
        }
    }

    private func text(_ value: String) -> some View {
        Text(verbatim: value).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
    }

    /// One time of the item as the web's settings say: its text, a tone with a glyph and words when it is late, due
    /// soon or stale ("3 d late"), and the exact moment in the tooltip.
    private func time(_ kind: String, _ at: String) -> some View {
        WorkTimeCell(kind: kind, at: at, state: item.state, options: settings.time, room: .row,
                     stateDays: settings.stateDays)
            .accessibilityIdentifier("work.detail.time.\(kind)")
    }
}
