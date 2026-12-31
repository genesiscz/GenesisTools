import SwiftUI

/// Where an integration found an item (`RowOrigin` and `originText` in src/utils/work/model/origin.ts).
public struct WorkOriginValue: Equatable, Sendable, Decodable {
    /// Who said or sent it; nil when a system or a summary did.
    public struct Who: Equatable, Sendable, Decodable {
        public var name: String
        public var isSelf: Bool

        public init(name: String, isSelf: Bool) { self.name = name; self.isSelf = isSelf }
        private enum CodingKeys: String, CodingKey { case name; case isSelf = "self" }
    }

    public var label: String
    public var glyph: String
    public var who: Who?
    /// The meeting title, the chat, the mail subject.
    public var place: String
    public var link: String?
    /// When it was said or sent (an ISO moment).
    public var at: String
    /// The sentence itself; only the item's own read carries it.
    public var quote: String?

    public init(label: String, glyph: String, who: Who? = nil, place: String, link: String? = nil, at: String,
                quote: String? = nil) {
        self.label = label; self.glyph = glyph; self.who = who; self.place = place
        self.link = link; self.at = at; self.quote = quote
    }

    /// "Meetings · Harbor sync", "from Bob in Teams · Pier group", "you said it in Crew chat".
    var words: String {
        guard let who else { return "\(label) · \(place)" }
        return who.isSelf ? "you said it in \(place)" : "from \(who.name) in \(label) · \(place)"
    }

    /// The words and the day it was said.
    var tooltip: String {
        let when = UsageTime.date(at).map { $0.formatted(date: .abbreviated, time: .shortened) }
        return [words, when].compactMap { $0 }.joined(separator: ", ")
    }

    /// A picture of this closed list, so a new integration changes nothing here.
    var symbol: String {
        switch glyph {
        case "meeting": return "person.2"
        case "chat": return "bubble.left"
        case "mail": return "envelope"
        case "code": return "arrow.triangle.pull"
        case "tracker": return "ticket"
        case "calendar": return "calendar"
        case "note": return "note.text"
        default: return "tray"
        }
    }
}

/// The one quiet line of a source, under or after a title. Where there is no room for its words, the picture stays.
struct WorkOriginLine: View {
    let origin: WorkOriginValue

    var body: some View {
        ViewThatFits(in: .horizontal) {
            line.fixedSize()
            line
        }
        .font(.system(size: 11))
        .foregroundStyle(KitPalette.dim)
        .instantTooltip(origin.tooltip)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: origin.words))
        .accessibilityIdentifier("work-source")
    }

    private var line: some View {
        HStack(spacing: 4) {
            Image(systemName: origin.symbol)
            Text(verbatim: origin.words).lineLimit(1).truncationMode(.tail)
        }
    }
}
