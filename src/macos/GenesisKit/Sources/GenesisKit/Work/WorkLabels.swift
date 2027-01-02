import AppKit
import GenesisKitBase
import SwiftUI

// The label of a type, a severity or a project on the native Work screen: a checked mirror of the web's
// `resolveLabelStyle` (src/work/ui/lib/labels.ts) and its vocabulary faces (src/work/ui/lib/vocab.ts). The web's code
// is the engine of record; `src/work/ui/lib/__fixtures__/label-looks.json`, which the web's own functions write,
// holds every case, and `WorkLooksTests` fails when this file answers one of them otherwise.

public enum WorkLabelKind: String, Sendable, CaseIterable {
    case type, severity, project
}

/// The background a label takes: none, an outline, a tint or a solid fill (the web's `LABEL_FILLS`).
public enum WorkLabelFill: String, Sendable, CaseIterable {
    case plain, outline, soft, solid
}

/// How severities are coloured (the web's `SEVERITY_COLORINGS`): one colour per severity, or the generated label looks.
public enum WorkSeverityColors: String, Sendable, CaseIterable {
    case shared, calm
}

/// The look a value shows: ids of the web's colours and icons, and its fill.
public struct WorkLabelLook: Equatable, Sendable {
    public let color: String
    public let icon: String
    public let fill: WorkLabelFill

    public init(color: String, icon: String, fill: WorkLabelFill) {
        self.color = color
        self.icon = icon
        self.fill = fill
    }
}

/// What a person changed on one value; a field left out keeps the generated one.
struct WorkLabelOverride: Equatable, Sendable {
    var color: String?
    var icon: String?
    var fill: WorkLabelFill?
}

/// The saved looks under "web.labels", read as the web reads them (`parseLabelsDoc`): `{ v: 1, kinds }` or a bare kinds
/// map of an older build, field by field, so a colour, an icon or a fill this build does not know falls back to the
/// generated look.
public struct WorkLabelsDoc: Equatable, Sendable {
    let kinds: [WorkLabelKind: [String: WorkLabelOverride]]

    public static let empty = WorkLabelsDoc(kinds: [:])

    init(kinds: [WorkLabelKind: [String: WorkLabelOverride]]) {
        self.kinds = kinds
    }

    /// The raw JSON of the key; a missing or unreadable document is an empty one.
    public init(jsonData: Data?) {
        let raw = WorkUIJSON.decode(jsonData)
        let kindsValue: GenesisToolsJSON?
        if let object = WorkUIJSON.object(raw), case .number? = object["v"] {
            kindsValue = object["kinds"]
        } else {
            kindsValue = raw
        }
        var kinds: [WorkLabelKind: [String: WorkLabelOverride]] = [:]
        if let byKind = WorkUIJSON.object(kindsValue) {
            for kind in WorkLabelKind.allCases {
                guard let values = WorkUIJSON.object(byKind[kind.rawValue]) else { continue }
                var parsed: [String: WorkLabelOverride] = [:]
                for (value, entry) in values {
                    if let fields = Self.savedFields(entry) { parsed[value] = fields }
                }
                if !parsed.isEmpty { kinds[kind] = parsed }
            }
        }
        self.kinds = kinds
    }

    func saved(_ kind: WorkLabelKind, _ value: String) -> WorkLabelOverride? {
        kinds[kind]?[value]
    }

    private static func savedFields(_ entry: GenesisToolsJSON) -> WorkLabelOverride? {
        guard let fields = WorkUIJSON.object(entry) else { return nil }
        var out = WorkLabelOverride()
        if let color = WorkUIJSON.string(fields["color"]), WorkLabelPalette.colorIds.contains(color) { out.color = color }
        if let icon = WorkUIJSON.string(fields["icon"]), WorkLabelPalette.isIcon(icon) { out.icon = icon }
        if let fill = WorkUIJSON.string(fields["fill"]).flatMap(WorkLabelFill.init(rawValue:)) { out.fill = fill }
        return out == WorkLabelOverride() ? nil : out
    }
}

/// Every label of one screen: the saved looks, the projects of the store and the fill a new label takes. It answers
/// from tables built once here, so a view body only looks a value up (the web's `setKnownProjects` plus
/// `resolveLabelStyle`).
public struct WorkLabelWorld: Equatable, Sendable {
    let doc: WorkLabelsDoc
    let fill: WorkLabelFill
    let severityColors: WorkSeverityColors
    /// A project's generated colour by its key (trimmed, lower case), for the projects the store named.
    let projectColors: [String: String]
    /// The project colours no type and no severity wears; a project nobody named hashes into these.
    let projectPool: [String]

    public static let empty = WorkLabelWorld(doc: .empty, projects: [], fill: .soft)

    public init(doc: WorkLabelsDoc, projects: [String], fill: WorkLabelFill,
                severityColors: WorkSeverityColors = .shared) {
        self.doc = doc
        self.fill = fill
        self.severityColors = severityColors
        let worn = WorkLabelRules.colorsOfKinds(doc)
        projectPool = WorkLabelRules.projectPool(worn)
        projectColors = WorkLabelRules.projectColors(projects, pool: projectPool)
    }

    /// The look a value shows: its saved fields over its generated look.
    public func look(_ kind: WorkLabelKind, _ value: String) -> WorkLabelLook {
        let generated = generatedLook(kind, value)
        let saved = doc.saved(kind, value)
        return WorkLabelLook(color: saved?.color ?? generated.color, icon: saved?.icon ?? generated.icon,
                             fill: saved?.fill ?? fill)
    }

    /// The colour a label is drawn in. With `shared` a severity nobody gave a colour wears its own tone, so Critical is red
    /// and High is orange as in the web; the calm colour of its look still decides which colours the projects may take.
    public func paint(_ kind: WorkLabelKind, _ value: String) -> String {
        guard kind == .severity, severityColors == .shared, doc.saved(kind, value)?.color == nil else {
            return look(kind, value).color
        }
        return WorkLabelVocab.severityFace(value).tone
    }

    private func generatedLook(_ kind: WorkLabelKind, _ value: String) -> (color: String, icon: String) {
        switch kind {
        case .type: return WorkLabelRules.fromFace(WorkLabelVocab.typeFace(value))
        case .severity: return WorkLabelRules.fromFace(WorkLabelVocab.severityFace(value))
        case .project:
            let color = projectColors[WorkLabelRules.projectKey(value)]
                ?? projectPool[Int(WorkLabelRules.nameHash(value) % UInt32(projectPool.count))]
            return (color, "letters")
        }
    }
}

/// The words of a label and its letters (`labelWords`, `labelLetters`).
public enum WorkLabelWords {
    /// "bug" reads "Bug", an unknown type "release-note" reads "Release note", a project reads as it is.
    public static func words(_ kind: WorkLabelKind, _ value: String) -> String {
        switch kind {
        case .type: return WorkLabelVocab.typeFace(value).label
        case .severity: return WorkLabelVocab.severityFace(value).label
        case .project: return value
        }
    }

    /// The kind in one word, for a label drawn without its words ("Type: Bug").
    public static func kindTitle(_ kind: WorkLabelKind) -> String {
        switch kind {
        case .type: return "Type"
        case .severity: return "Severity"
        case .project: return "Project"
        }
    }

    /// The first letters of a value: one per word for two words or more ("atlas-web" reads "AW"), else its first
    /// letter; "?" when it has no letter or digit. A word ends at anything that is not a letter or a digit, and
    /// between a lower-case and an upper-case letter ("GenesisTools" reads "GT").
    public static func letters(_ value: String) -> String {
        var words: [String] = []
        var current = ""
        var previousLower = false
        for scalar in value.trimmingCharacters(in: .whitespacesAndNewlines).unicodeScalars {
            let category = scalar.properties.generalCategory
            guard isLetterOrNumber(category) else {
                if !current.isEmpty { words.append(current) }
                current = ""
                previousLower = false
                continue
            }
            if category == .uppercaseLetter, previousLower, !current.isEmpty {
                words.append(current)
                current = ""
            }
            current.unicodeScalars.append(scalar)
            previousLower = category == .lowercaseLetter
        }
        if !current.isEmpty { words.append(current) }
        guard let first = words.first?.unicodeScalars.first else { return "?" }
        var letters = String(first)
        if words.count >= 2, let second = words[1].unicodeScalars.first { letters.unicodeScalars.append(second) }
        return letters.uppercased()
    }

    private static func isLetterOrNumber(_ category: Unicode.GeneralCategory) -> Bool {
        switch category {
        case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter,
             .decimalNumber, .letterNumber, .otherNumber:
            return true
        default:
            return false
        }
    }
}

/// The web's vocabulary faces (src/work/ui/lib/vocab.ts): a label, a tone and the icon id of each type, severity and
/// state. A value this table does not know reads as a sentence in the neutral tone with the circle.
enum WorkLabelVocab {
    struct Face: Equatable {
        let label: String
        let tone: String
        let icon: String
    }

    static let types: [String: Face] = [
        "epic": Face(label: "Epic", tone: "info", icon: "layers"),
        "handoff": Face(label: "Handoff", tone: "info", icon: "arrow-right-left"),
        "feature": Face(label: "Feature", tone: "neutral", icon: "puzzle"),
        "bug": Face(label: "Bug", tone: "danger", icon: "bug"),
        "incident": Face(label: "Incident", tone: "danger", icon: "siren"),
        "task": Face(label: "Task", tone: "neutral", icon: "clipboard-list"),
        "test": Face(label: "Test", tone: "neutral", icon: "flask-conical"),
        "cleanup": Face(label: "Cleanup", tone: "muted", icon: "brush"),
        "check": Face(label: "Check", tone: "neutral", icon: "list-checks"),
        "idea": Face(label: "Idea", tone: "muted", icon: "lightbulb"),
        "risk": Face(label: "Risk", tone: "warn", icon: "triangle-alert"),
        "limit": Face(label: "Limit", tone: "warn", icon: "gauge"),
        "todo": Face(label: "Todo", tone: "neutral", icon: "sticky-note"),
    ]

    static let severities: [String: Face] = [
        "critical": Face(label: "Critical", tone: "danger", icon: "chevrons-up"),
        "high": Face(label: "High", tone: "warn", icon: "chevron-up"),
        "medium": Face(label: "Medium", tone: "neutral", icon: "equal"),
        "low": Face(label: "Low", tone: "muted", icon: "chevron-down"),
    ]

    static let stateLabels: [String: String] = [
        "spotted": "Spotted", "open": "Open", "active": "Active", "fixed": "Fixed", "done": "Done",
        "dropped": "Dropped", "reopened": "Reopened",
    ]

    static func typeFace(_ value: String) -> Face {
        types[value] ?? Face(label: sentence(value), tone: "neutral", icon: "circle")
    }

    static func severityFace(_ value: String) -> Face {
        severities[value] ?? Face(label: sentence(value), tone: "neutral", icon: "circle")
    }

    static func stateLabel(_ value: String) -> String {
        stateLabels[value] ?? sentence(value)
    }

    /// "release-note" reads "Release note": the first letter upper case, the dashes after it spaces.
    static func sentence(_ value: String) -> String {
        guard let first = value.first else { return value }
        return first.uppercased() + value.dropFirst().replacingOccurrences(of: "-", with: " ")
    }
}

/// The generator of the web's looks (labels.ts): the calm colours a type or a severity takes, and the free colours
/// of the projects (Y-13, Z-03).
enum WorkLabelRules {
    static let typeOrder = ["epic", "handoff", "feature", "bug", "incident", "task", "test", "cleanup", "check", "idea",
                            "risk", "limit", "todo"]
    static let severityOrder = ["critical", "high", "medium", "low"]
    static let projectColorIds = ["chart-3", "mix-1", "mix-2"]
    /// Colours that paint alike in the web's default looks: a kind that wears one takes the other from the projects.
    static let samePaint = ["info": "chart-2", "success": "chart-3"]
    /// A generated look never takes the hue of late or failed.
    static let calmColor = ["danger": "chart-4", "warn": "progress"]

    static func fromFace(_ face: WorkLabelVocab.Face) -> (color: String, icon: String) {
        (calmColor[face.tone] ?? face.tone, face.icon)
    }

    static func colorsOfKinds(_ doc: WorkLabelsDoc) -> Set<String> {
        var worn = Set<String>()
        let known: [(WorkLabelKind, [String])] = [(.type, typeOrder), (.severity, severityOrder)]
        for (kind, values) in known {
            let all = Set(values).union(doc.kinds[kind]?.keys.map { $0 } ?? [])
            for value in all {
                let generated = kind == .type ? fromFace(WorkLabelVocab.typeFace(value))
                    : fromFace(WorkLabelVocab.severityFace(value))
                let color = doc.saved(kind, value)?.color ?? generated.color
                worn.insert(color)
                if let same = samePaint[color] { worn.insert(same) }
            }
        }
        return worn
    }

    static func projectPool(_ worn: Set<String>) -> [String] {
        let free = projectColorIds.filter { !worn.contains($0) }
        return free.isEmpty ? projectColorIds : free
    }

    /// In the order of the names (by UTF-16, as JavaScript sorts), a project takes the colour its name hashes to when
    /// that one is free, else the next free one; the colours repeat only once every one is taken.
    static func projectColors(_ names: [String], pool: [String]) -> [String: String] {
        let keys = Set(names.map(projectKey)).filter { !$0.isEmpty }
            .sorted { $0.utf16.lexicographicallyPrecedes($1.utf16) }
        var colors: [String: String] = [:]
        var taken = Set<Int>()
        for key in keys {
            if taken.count == pool.count { taken = [] }
            var slot = Int(nameHash(key) % UInt32(pool.count))
            while taken.contains(slot) { slot = (slot + 1) % pool.count }
            taken.insert(slot)
            colors[key] = pool[slot]
        }
        return colors
    }

    static func projectKey(_ name: String) -> String {
        name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    /// FNV-1a over the code points of the name without case or outer spaces (the web's `nameHash`).
    static func nameHash(_ name: String) -> UInt32 {
        var hash: UInt32 = 2_166_136_261
        for scalar in projectKey(name).unicodeScalars {
            hash = (hash ^ scalar.value) &* 16_777_619
        }
        return hash
    }
}

/// The native colour of each colour id and the SF Symbol of each icon id of the web. The tone ids take the hub's own
/// tone colours; the chart and mix ids take fixed hues near the web's default dark look (its oklch values in sRGB).
public enum WorkLabelPalette {
    public static let colorIds = ["neutral", "muted", "info", "progress", "success", "warn", "danger", "chart-1",
                                  "chart-2", "chart-3", "chart-4", "chart-5", "mix-1", "mix-2"]

    /// Marks that are no glyph: the value's first letters, a dot, or the words alone.
    public static let marks: Set<String> = ["letters", "dot", "none"]

    /// The colour of a colour id; nil for an id this build does not know.
    public static func color(_ id: String) -> Color? {
        switch id {
        case "neutral": return KitPalette.text
        case "muted": return KitPalette.dim
        case "info": return KitPalette.renamed
        case "progress": return KitTheme.accent
        case "success": return KitPalette.added
        case "warn": return KitPalette.modified
        case "danger": return KitPalette.removed
        case "chart-1": return Color(red: 0.99, green: 0.63, blue: 0.0)
        case "chart-2": return Color(red: 0.0, green: 0.71, blue: 0.72)
        case "chart-3": return Color(red: 0.19, green: 0.67, blue: 0.25)
        case "chart-4": return Color(red: 0.73, green: 0.48, blue: 0.99)
        case "chart-5": return Color(red: 0.90, green: 0.26, blue: 0.26)
        case "mix-1": return Color(red: 0.86, green: 0.36, blue: 0.75)
        case "mix-2": return Color(red: 0.71, green: 0.67, blue: 0.0)
        default: return nil
        }
    }

    /// Each glyph id of the web (its lucide icon) and the SF Symbol drawn for it.
    public static let symbols: [String: String] = [
        "layers": "square.3.layers.3d",
        "arrow-right-left": "arrow.left.arrow.right",
        "puzzle": "puzzlepiece",
        "bug": "ladybug",
        "siren": "light.beacon.max",
        "clipboard-list": "list.clipboard",
        "flask-conical": "flask",
        "brush": "paintbrush",
        "list-checks": "checklist",
        "lightbulb": "lightbulb",
        "triangle-alert": "exclamationmark.triangle",
        "gauge": "gauge.with.dots.needle.50percent",
        "sticky-note": "note.text",
        "chevrons-up": "chevron.up.2",
        "chevron-up": "chevron.up",
        "equal": "equal",
        "chevron-down": "chevron.down",
        "circle": "circle",
        "flag": "flag",
        "star": "star",
        "flame": "flame",
        "zap": "bolt",
        "rocket": "paperplane",
        "shield": "shield",
        "target": "target",
        "sparkles": "sparkles",
        "heart": "heart",
        "folder": "folder",
        "box": "shippingbox",
        "book-open": "book",
        "code": "chevron.left.forwardslash.chevron.right",
        "wrench": "wrench",
        "globe": "globe",
        "server": "server.rack",
        "database": "cylinder.split.1x2",
        "hash": "number",
        "tag": "tag",
    ]

    public static func symbol(_ icon: String) -> String? {
        symbols[icon]
    }

    static func isIcon(_ id: String) -> Bool {
        symbols[id] != nil || marks.contains(id)
    }

    /// The words on a solid label: the window's own ground, as the web draws them in its background colour.
    static let onSolid = Color(nsColor: KitPalette.background)
}

/// A type, a severity or a project as a label: the value's mark (glyph, letters or dot) in its colour, its words, and
/// its fill, in the same capsule as `Badge`. `compact` draws the mark alone, with the kind and words in the tooltip
/// and for VoiceOver (the web's `LabelIcon`; "No icon" draws the dot there, so the label never vanishes).
public struct WorkLabelChip: View {
    let kind: WorkLabelKind
    let value: String
    let world: WorkLabelWorld
    let compact: Bool

    public init(kind: WorkLabelKind, value: String, world: WorkLabelWorld, compact: Bool = false) {
        self.kind = kind
        self.value = value
        self.world = world
        self.compact = compact
    }

    public var body: some View {
        let look = world.look(kind, value)
        let words = WorkLabelWords.words(kind, value)
        let color = WorkLabelPalette.color(world.paint(kind, value)) ?? KitPalette.text
        if compact {
            WorkLabelMark(icon: look.icon, value: value, color: color, fallbackDot: true)
                .frame(minWidth: 10, minHeight: 10)
                .instantTooltip("\(WorkLabelWords.kindTitle(kind)): \(words)")
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(verbatim: "\(WorkLabelWords.kindTitle(kind)) \(words)"))
        } else {
            let solid = look.fill == .solid
            HStack(spacing: 3) {
                WorkLabelMark(icon: look.icon, value: value, color: solid ? WorkLabelPalette.onSolid : color,
                              fallbackDot: false)
                Text(verbatim: words)
                    .font(.system(size: 10.5, weight: .medium))
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .foregroundStyle(solid ? WorkLabelPalette.onSolid : Color.primary)
            .padding(.horizontal, look.fill == .plain ? 0 : 6)
            .padding(.vertical, 1)
            .background(Capsule().fill(Self.fill(look.fill, color)))
            .overlay(Capsule().strokeBorder(Self.stroke(look.fill, color), lineWidth: 0.5))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: words))
        }
    }

    static func fill(_ fill: WorkLabelFill, _ color: Color) -> Color {
        switch fill {
        case .plain, .outline: return .clear
        case .soft: return color.opacity(0.14)
        case .solid: return color
        }
    }

    static func stroke(_ fill: WorkLabelFill, _ color: Color) -> Color {
        switch fill {
        case .plain: return .clear
        case .outline: return color.opacity(0.55)
        case .soft: return color.opacity(0.28)
        case .solid: return color
        }
    }
}

/// The icon of a look: a glyph, the value's first letters or a dot; "none" draws nothing unless `fallbackDot`.
struct WorkLabelMark: View {
    let icon: String
    let value: String
    let color: Color
    let fallbackDot: Bool

    var body: some View {
        if let symbol = WorkLabelPalette.symbol(icon) {
            Image(systemName: symbol)
                .font(.system(size: 8.5, weight: .semibold))
                .foregroundStyle(color)
                .accessibilityHidden(true)
        } else if icon == "letters" {
            // The default design: in the monospaced one an "O" reads as the digit zero.
            Text(verbatim: WorkLabelWords.letters(value))
                .font(.system(size: 8, weight: .semibold))
                .foregroundStyle(color)
                .accessibilityHidden(true)
        } else if icon == "dot" || fallbackDot {
            Circle().fill(color).frame(width: 5, height: 5).accessibilityHidden(true)
        }
    }
}

/// Reading the raw JSON of a UI document ("web.labels", "web.settings") as the web's parsers do: a value of the wrong
/// type is no value.
enum WorkUIJSON {
    static func decode(_ data: Data?) -> GenesisToolsJSON? {
        guard let data else { return nil }
        return try? JSONDecoder().decode(GenesisToolsJSON.self, from: data)
    }

    /// An object, and never an array or null (the web's `isObject`).
    static func object(_ value: GenesisToolsJSON?) -> [String: GenesisToolsJSON]? {
        if case let .object(fields)? = value { return fields }
        return nil
    }

    static func string(_ value: GenesisToolsJSON?) -> String? {
        if case let .string(text)? = value { return text }
        return nil
    }

    static func bool(_ value: GenesisToolsJSON?) -> Bool? {
        if case let .bool(flag)? = value { return flag }
        return nil
    }

    /// A whole number within `range` (zod's `z.int()` with a minimum and a maximum).
    static func int(_ value: GenesisToolsJSON?, in range: ClosedRange<Int>) -> Int? {
        guard case let .number(number)? = value, number.isFinite, number.rounded() == number,
              number >= Double(range.lowerBound), number <= Double(range.upperBound) else { return nil }
        return Int(number)
    }
}
