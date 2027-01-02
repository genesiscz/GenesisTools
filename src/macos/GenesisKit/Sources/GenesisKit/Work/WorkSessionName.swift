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
    /// The harness's own name ("Claude Code"): the `sessions` read's, else the drivers' name of the harness word, which
    /// needs no read; nil for a word no driver claims.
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
            // "intake:meetings" is the stamp of an integration (`actorName` in src/utils/work/model/identity.ts).
            return named(actor.sessionTitle ?? integration(harness) ?? harness, kind: .name)
        }
        return session(harness: actor.harness, id: id, title: actor.sessionTitle, model: actor.model,
                       row: sessions.first { $0.sessionId == id }, whole: true)
    }

    /// Only the names that a capital first letter does not make right.
    private static let spelled = ["azure-devops": "Azure DevOps", "github": "GitHub", "gitlab": "GitLab", "imessage": "iMessage"]

    private static func integration(_ harness: String) -> String? {
        guard harness.hasPrefix("intake:") else { return nil }
        let id = String(harness.dropFirst("intake:".count))
        return spelled[id] ?? id.prefix(1).uppercased() + id.dropFirst().replacingOccurrences(of: "-", with: " ")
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
        // A row of the sessions read by its whole id first: an id that is no UUID ("s-plain") is a session too.
        let exact = sessions.first { $0.sessionId.lowercased() == text.lowercased() }
        if exact != nil || Pattern.sessionId.matches(text) {
            return session(harness: nil, id: text, title: nil, model: nil, row: exact, whole: true)
        }
        if let parts = Pattern.sessionLabel.groups(text), parts.count == 2 {
            let harness = parts[0], shortId = parts[1]
            let matches = sessions.filter {
                $0.sessionId.hasPrefix(shortId.lowercased()) && $0.harness.lowercased() == harness.lowercased()
            }
            // Two sessions that share the short id: the label names neither for sure, so no row lends its title or id.
            return session(harness: harness, id: shortId, title: nil, model: nil,
                           row: matches.count == 1 ? matches.first : nil, whole: false)
        }
        return named(text, kind: .name)
    }

    private static func named(_ text: String, kind: Kind) -> Self {
        Self(kind: kind, name: text, text: text, label: text)
    }

    /// `whole` says `id` is a whole session id (a stamp's, a UUID or a row's), not the short id of a worker label.
    private static func session(harness: String?, id: String, title: String?, model: String?,
                                row: WorkSessionValue?, whole: Bool) -> Self {
        let harness = harness ?? row?.harness
        // The harness has its name before the sessions read ends, and for a session that no read knows.
        let harnessLabel = row?.harnessLabel ?? harness.flatMap(harnessName)
        let shortId = String(id.prefix(8))
        // A person says the harness by its name ("Claude Code"); the label keeps the store's word.
        let said = harnessLabel ?? harness
        let title = title ?? row?.title
        return Self(kind: .session,
                    name: [title, said, shortId].compactMap { $0 }.first { !$0.isEmpty } ?? shortId,
                    text: said.map { "\($0) \(shortId)" } ?? shortId,
                    label: harness.map { "\($0) \(shortId)" } ?? shortId,
                    harness: harness, harnessLabel: harnessLabel, shortId: shortId,
                    sessionId: row?.sessionId ?? (whole ? id : nil), title: title,
                    model: model ?? row?.model, project: row?.project, live: row?.live, lastAt: row?.lastAt)
    }

    private static let iso = ISO8601DateFormatter()

    /// A harness's name by the word the store writes ("claude-code") or its id ("claude"), as the web's `harnessName`
    /// reads its generated table; nil for a word no driver claims.
    public static func harnessName(_ word: String) -> String? {
        let key = word.lowercased()
        return Harness.allCases.first { $0.runtimeAgent.lowercased() == key || $0.rawValue == key }?.label
    }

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
/// the whole id: the chip shows the short id, so the line does not repeat it, and when the room is short the chip's
/// short id gives way before the name (the glyph, the copy and the tooltip with the whole id stay). A session that
/// nobody knows by a title or a harness reads "Session" beside the chip, never its id twice. `onOpen` makes the name
/// a button.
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
        if let sessionId = chipId {
            // The first that fits whole: the model gives way first, then the chip's short id; the name is cut only
            // when it alone is wider than the room.
            ViewThatFits(in: .horizontal) {
                chipped(sessionId, id: true, model: showModel)
                chipped(sessionId, id: true, model: false)
                chipped(sessionId, id: false, model: false)
            }
        } else {
            // The first that fits whole: the model goes first, then the short id; the name is cut only when it alone is
            // wider than the room.
            named(ViewThatFits(in: .horizontal) {
                parts(id: true, model: showModel)
                parts(id: true, model: false)
                parts(id: false, model: false)
            })
        }
    }

    /// The whole id the copy chip copies; nil when the chip is off or the id is not known.
    private var chipId: String? { copy ? face.sessionId : nil }

    /// The words in the first place. A session nobody knows by a title or a harness reads "Session" while the copy chip
    /// holds its id, so the line never shows the id twice and no name.
    static func shownName(_ face: WorkSessionFace, chipHoldsId: Bool) -> String {
        guard chipHoldsId, face.kind == .session, face.title == nil, face.name == face.shortId else { return face.name }
        return "Session"
    }

    /// The name and the copy chip, which shows the short id only while `id`.
    private func chipped(_ sessionId: String, id: Bool, model: Bool) -> some View {
        HStack(spacing: 6) {
            named(parts(id: false, model: model))
            CopyChip(label: face.shortId ?? String(sessionId.prefix(8)), value: sessionId,
                     tooltip: "Copy the session id \(sessionId)", what: "session id", showsLabel: id)
                .fixedSize()
        }
    }

    /// The harness mark and the name's parts, with the tooltip, or as the button of `onOpen`.
    @ViewBuilder private func named(_ content: some View) -> some View {
        let line = HStack(spacing: 5) {
            if face.kind == .session, let harness = face.harness {
                ProviderBadge(provider: Self.mark(harness), size: 13, tooltip: face.harnessLabel ?? harness)
            }
            content
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: face.spoken))
        if let onOpen {
            LiveButton(tooltip: face.tooltip + "\n\nShow the items of this worker", action: onOpen) { line }
                .accessibilityHint(Text("Shows the items of this worker"))
        } else {
            line.instantTooltip(face.tooltip)
        }
    }

    private func parts(id: Bool, model: Bool) -> some View {
        let name = Self.shownName(face, chipHoldsId: chipId != nil)
        return HStack(spacing: 5) {
            Text(verbatim: name)
                .lineLimit(1)
                .truncationMode(.tail)
            if id, let shortId = face.shortId, shortId != name {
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
