import Foundation
import Observation

/// The intro or the end of a video: a card that the service draws into the movie, with the heads of the streamers and large words.
struct VideoCard: Equatable {
    enum Kind: String, CaseIterable {
        case intro, end

        /// How the service names its part (src/clips/lib/compilation/cards.ts).
        var entry: String { "card-\(rawValue)" }
        init?(entry: String) {
            guard let kind = Self.allCases.first(where: { $0.entry == entry }) else { return nil }
            self = kind
        }

        var title: String { self == .intro ? "The intro" : "The end" }
        /// The colour that it has until somebody chooses another one.
        var color: String { self == .intro ? "#66DDD0" : "#FF86BB" }
        /// The two lines of it.
        var names: (words: String, line: String) { self == .intro ? ("Title", "Under it") : ("Words", "Under it") }
    }

    static let mostHeads = 4

    let kind: Kind
    var words: String
    var line: String?
    var seconds: Double
    var look = ClipsCompilation.CardLook()

    /// One that is new: the name of the video, or a thank you.
    static func first(_ kind: Kind, title: String) -> VideoCard { kind == .intro ? .init(kind: .intro, words: title, seconds: 4) : .init(kind: .end, words: "Thanks for watching", seconds: 6) }

    /// The look goes along each time. Without one the service would keep the look of before, so it is written as null.
    var fields: ClipsJSON {
        var fields: [String: ClipsJSON] = [kind == .intro ? "title" : "text": .text(words), "seconds": .number(seconds), "look": .null]
        if let line { fields[kind == .intro ? "subtitle" : "link"] = .text(line) }
        if !look.isUsual {
            var own: [String: ClipsJSON] = [:]
            if let color = look.color { own["color"] = .text(color) }
            if let heads = look.heads { own["heads"] = .list(heads.map(ClipsJSON.text)) }
            if let picture = look.picture { own["picture"] = .text(picture) }
            fields["look"] = .fields(own)
        }
        return .fields(fields)
    }

    /// A click on a head puts it on the card, at the right of the others, or takes it away.
    func toggling(head clip: String) -> VideoCard {
        var next = self, heads = look.heads ?? []
        if let at = heads.firstIndex(of: clip) { heads.remove(at: at) } else if heads.count < Self.mostHeads { heads.append(clip) }
        next.look.heads = heads
        return next
    }
}

extension ClipsCompilation {
    func card(_ kind: VideoCard.Kind) -> VideoCard? {
        switch kind {
        case .intro: compilation.intro.map { .init(kind: .intro, words: $0.title, line: $0.subtitle, seconds: $0.seconds, look: $0.look ?? .init()) }
        case .end: compilation.end.map { .init(kind: .end, words: $0.text, line: $0.link, seconds: $0.seconds, look: $0.look ?? .init()) }
        }
    }

    mutating func set(_ kind: VideoCard.Kind, _ card: VideoCard?) {
        switch kind {
        case .intro: compilation.intro = card.map { .init(title: $0.words, subtitle: $0.line, seconds: $0.seconds, look: $0.look.isUsual ? nil : $0.look) }
        case .end: compilation.end = card.map { .init(text: $0.words, link: $0.line, seconds: $0.seconds, look: $0.look.isUsual ? nil : $0.look) }
        }
    }
}

/// The two cards as the service draws them. It is asked again when something of a card changed, and only for what it has saved.
@MainActor
@Observable
final class CardPictures {
    private(set) var paths: [VideoCard.Kind: String] = [:]
    /// Everything that is seen on the card of a path.
    @ObservationIgnored private var asked: [VideoCard.Kind: String] = [:]

    func follow(_ video: ClipsCompilation, by backend: ClipsBackend) {
        guard backend.methods.contains(ClipsAPI.CompilationCard.name) else { return }
        for kind in VideoCard.Kind.allCases {
            guard let card = video.card(kind) else {
                (asked[kind], paths[kind]) = (nil, nil)
                continue
            }
            // Without a choice of heads the clips of the video say whose they are.
            let seen = "\(video.id) \(video.compilation.format) \(card) \(card.look.heads == nil ? video.entries.map(\.clipId) : [])"
            guard asked[kind] != seen else { continue }
            asked[kind] = seen
            Task {
                let span = HubPerf.begin("clips.videos.cardPicture", video.id, awaits: true)
                defer { span.end() }
                let path = try? await backend.call(ClipsAPI.CompilationCard.self, .init(id: video.id, card: kind.rawValue, width: 960)).path
                guard asked[kind] == seen else { return }
                if let path { paths[kind] = path } else { asked[kind] = nil }
            }
        }
    }

    func forget() { (paths, asked) = ([:], [:]) }
}
