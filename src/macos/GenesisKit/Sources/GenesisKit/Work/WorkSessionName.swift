import Foundation
import GenesisKitBase
import SwiftUI

/// Who a stored value names (work UX round 4, point 12): a worker stamp, the store's worker label
/// ("claude-code 3f4e9da4"), a whole session id (an assignee), the owner, or a typed name, joined with what the
/// `sessions` read knows of the session. It mirrors the web's `workerFace` (src/work/ui/components/worker-face.ts)
/// rule for rule; `src/work/ui/lib/__fixtures__/worker-faces.json`, which the web's own code writes, holds the cases
/// both test suites check. A session reads by its title, else by its harness, and never by its whole id.
public struct WorkSessionFace: Equatable, Sendable {
    public enum Kind: String, Sendable { case session, owner, name }

    public let kind: Kind
    /// What a person reads first: a session's title, else its harness ("Claude Code"), else its short id; the owner's
    /// and a person's own words.
    public let name: String
    /// The web's words for the face: a session's harness and short id ("Claude Code 3f4e9da4").
    public let text: String
    /// The store's worker label ("claude-code 3f4e9da4", "Owner · web"): the key a worker filter matches.
    public let label: String
    /// The harness word the store writes ("claude-code").
    public let harness: String?
    /// The harness's own name ("Claude Code"), when the `sessions` read knows the session.
    public let harnessLabel: String?
    public let shortId: String?
    /// The whole id, when the stamp or the `sessions` read knows it.
    public let sessionId: String?
    public let title: String?
    public let model: String?
    public let project: String?
    public let live: Bool?
    public let lastAt: Date?

    /// `actor` wins over `label`: a stamp from `show`, else the label of a row or the assignee's text.
    public init(actor: WorkDetailActor?, label: String?, sessions: [WorkSessionValue]) {
        if let actor, actor.name == nil {
            self = Self.stamp(actor, sessions)
        } else if let words = actor?.name ?? label {
            self = Self.words(words, sessions)
        } else {
            self = Self.named("Unknown", kind: .name)
        }
    }

    private init(kind: Kind, name: String, text: String, label: String, harness: String? = nil,
                 harnessLabel: String? = nil, shortId: String? = nil, sessionId: String? = nil, title: String? = nil,
                 model: String? = nil, project: String? = nil, live: Bool? = nil, lastAt: Date? = nil) {
        self.kind = kind; self.name = name; self.text = text; self.label = label; self.harness = harness
        self.harnessLabel = harnessLabel; self.shortId = shortId; self.sessionId = sessionId; self.title = title
        self.model = model; self.project = project; self.live = live; self.lastAt = lastAt
    }

    /// The tooltip, as the web's `faceTooltip`: the name, the whole id, the harness when a title shows, the project,
    /// the model, whether a live place answers for it and when it was last active.
    public var tooltip: String {
        guard kind == .session else { return text }
        let said = harnessLabel ?? harness
        let id = sessionId ?? "\(shortId ?? "") (the whole id is not known here)"
        let lines: [String?] = [
            title ?? said,
            "Session \(id)",
            title != nil ? said : nil,
            project.map { "Project \($0)" },
            model.map { "Model \($0)" },
            live == true ? "Live now" : live == false ? "No live place answers for it" : nil,
            lastAt.map { "Last active \(WorkWaitWords.day(Self.iso.string(from: $0), time: true))" },
        ]
        return lines.compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n")
    }

    /// What VoiceOver reads for the name: the name, then what tells two sessions apart.
    public var spoken: String {
        guard kind == .session else { return text }
        let said = harnessLabel ?? harness
        let parts: [String?] = [name, title != nil ? said : nil, shortId.map { "session \($0)" },
                                model.map { "model \($0)" }]
        return parts.compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", ")
    }

    // MARK: - The rules of workerFace

    private static func stamp(_ actor: WorkDetailActor, _ sessions: [WorkSessionValue]) -> Self {
        let harness = actor.harness ?? ""
        if actor.kind == "owner" {
            return named(harness.isEmpty ? "Owner" : "Owner · \(harness)", kind: .owner)
        }
        guard actor.kind == "agent", let id = actor.sessionId, !id.isEmpty else {
            return named(actor.sessionTitle ?? harness, kind: .name)
        }
        return session(harness: actor.harness, id: id, title: actor.sessionTitle, model: actor.model,
                       row: sessions.first { $0.sessionId == id })
    }

    private static func words(_ value: String, _ sessions: [WorkSessionValue]) -> Self {
        let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if let surface = Pattern.ownerClaim.groups(text)?.first {
            let face = named("Owner · \(surface)", kind: .owner)
            return Self(kind: .owner, name: face.name, text: face.text, label: text)
        }
        if Pattern.owner.matches(text) {
            return named(Pattern.ownerWord.replacing(text, with: "Owner"), kind: .owner)
        }
        if Pattern.sessionId.matches(text) {
            return session(harness: nil, id: text, title: nil, model: nil,
                           row: sessions.first { $0.sessionId.lowercased() == text.lowercased() })
        }
        if let parts = Pattern.sessionLabel.groups(text), parts.count == 2 {
            let harness = parts[0], shortId = parts[1]
            return session(harness: harness, id: shortId, title: nil, model: nil, row: sessions.first {
                $0.sessionId.hasPrefix(shortId.lowercased()) && $0.harness.lowercased() == harness.lowercased()
            })
        }
        return named(text, kind: .name)
    }

    private static func named(_ text: String, kind: Kind) -> Self {
        Self(kind: kind, name: text, text: text, label: text)
    }

    private static func session(harness: String?, id: String, title: String?, model: String?,
                                row: WorkSessionValue?) -> Self {
        let harness = harness ?? row?.harness
        let harnessLabel = row?.harnessLabel
        let shortId = String(id.prefix(8))
        // A person says the harness by its name ("Claude Code"); the label keeps the store's word.
        let said = harnessLabel ?? harness
        let title = title ?? row?.title
        return Self(kind: .session,
                    name: [title, said, shortId].compactMap { $0 }.first { !$0.isEmpty } ?? shortId,
                    text: said.map { "\($0) \(shortId)" } ?? shortId,
                    label: harness.map { "\($0) \(shortId)" } ?? shortId,
                    harness: harness, harnessLabel: harnessLabel, shortId: shortId,
                    sessionId: row?.sessionId ?? (id.count > 8 ? id : nil), title: title,
                    model: model ?? row?.model, project: row?.project, live: row?.live, lastAt: row?.lastAt)
    }

    private static let iso = ISO8601DateFormatter()

    /// The web's patterns, written the same way (worker-face.ts: SESSION_ID, SESSION_LABEL, OWNER, OWNER_CLAIM).
    private enum Pattern {
        static let sessionId = make("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", caseless: true)
        static let sessionLabel = make("^(\\S+)\\s+(?:·\\s+)?([0-9a-f]{8})$", caseless: true)
        static let owner = make("^(owner|me)(\\s*·\\s*\\S.*)?$", caseless: true)
        static let ownerWord = make("^(owner|me)", caseless: true)
        static let ownerClaim = make("^(\\S+) \\?$", caseless: false)

        static func make(_ pattern: String, caseless: Bool) -> NSRegularExpression {
            // The patterns are constants of this file; a typo in one fails every face test at once.
            try! NSRegularExpression(pattern: pattern, options: caseless ? [.caseInsensitive] : [])
        }
    }
}

private extension NSRegularExpression {
    func matches(_ text: String) -> Bool {
        firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }

    /// The captured groups of the first match; nil when it does not match.
    func groups(_ text: String) -> [String]? {
        guard let match = firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) else { return nil }
        return (1..<match.numberOfRanges).compactMap { Range(match.range(at: $0), in: text).map { String(text[$0]) } }
    }

    func replacing(_ text: String, with template: String) -> String {
        stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: template)
    }
}

/// A session, the owner or a person by name, as one value of a row or a property: the harness mark, the name, the short
/// id in mono and the model. When the room is short the model gives way first, then the short id; the name is cut
/// last. The tooltip has the whole id, the project and when it was last active. `copy` adds a `CopyChip` that copies
/// the whole id (the chip shows the short id, so the line does not repeat it); `onOpen` makes the name a button.
public struct WorkSessionName: View {
    let face: WorkSessionFace
    let copy: Bool
    let showModel: Bool
    let onOpen: (() -> Void)?

    public init(face: WorkSessionFace, copy: Bool = false, showModel: Bool = false, onOpen: (() -> Void)? = nil) {
        self.face = face
        self.copy = copy
        self.showModel = showModel
        self.onOpen = onOpen
    }

    public var body: some View {
        HStack(spacing: 6) {
            if let onOpen {
                LiveButton(tooltip: face.tooltip + "\n\nShow the items of this worker", action: onOpen) { line }
                    .accessibilityHint(Text("Shows the items of this worker"))
            } else {
                line.instantTooltip(face.tooltip)
            }
            if copy, let id = face.sessionId {
                CopyChip(label: face.shortId ?? String(id.prefix(8)), value: id,
                         tooltip: "Copy the session id \(id)", what: "session id")
                    .fixedSize()
            }
        }
    }

    /// The short id stays out of the line while the copy chip shows it.
    private var lineShowsId: Bool { !(copy && face.sessionId != nil) }

    private var line: some View {
        HStack(spacing: 5) {
            if face.kind == .session, let harness = face.harness {
                ProviderBadge(provider: Self.mark(harness), size: 13, tooltip: face.harnessLabel ?? harness)
            }
            // The first that fits whole: the model goes first, then the short id; the name is cut only when it alone is
            // wider than the room.
            ViewThatFits(in: .horizontal) {
                parts(id: lineShowsId, model: showModel)
                parts(id: lineShowsId, model: false)
                parts(id: false, model: false)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: face.spoken))
    }

    private func parts(id: Bool, model: Bool) -> some View {
        HStack(spacing: 5) {
            Text(verbatim: face.name)
                .lineLimit(1)
                .truncationMode(.tail)
            if id, let shortId = face.shortId, shortId != face.name {
                Text(verbatim: shortId)
                    .monospaced()
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .fixedSize()
            }
            if model, let value = face.model {
                Text(verbatim: value)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .fixedSize()
            }
        }
    }

    /// The mark of a harness word: the store writes "claude-code", and the mark knows "claude".
    static func mark(_ harness: String) -> String {
        Harness.allCases.first { harness.lowercased().hasPrefix($0.rawValue) }?.rawValue ?? harness
    }
}
