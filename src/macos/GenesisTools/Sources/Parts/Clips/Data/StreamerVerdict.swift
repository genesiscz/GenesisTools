import SwiftUI

/// What the clipping policy of a streamer says, in words and a glyph.
struct StreamerVerdict {
    let words: String
    let symbol: String
    let tint: Color

    init(_ streamer: ClipsOverview.Streamer) { self.init(verdict: streamer.verdict, program: streamer.program) }

    init(verdict: String?, program: String?) {
        switch verdict {
        case "official-program":
            (words, symbol, tint) = (program.map { "Programme: \($0)" } ?? "Official programme", "checkmark.seal.fill", Color(nsColor: TimelineInk.keptWord))
        case "tolerated", "allowed": (words, symbol, tint) = ("Clips tolerated", "hand.thumbsup", .secondary)
        case "forbidden", "refused": (words, symbol, tint) = ("Clips forbidden", "nosign", .red)
        case "unknown", nil: (words, symbol, tint) = ("Policy not known", "questionmark.circle", .secondary)
        case .some(let other): (words, symbol, tint) = (ClipsWords.effect(other), "info.circle", .secondary)
        }
    }
}

extension ClipsWindowModel {
    func streamerName(_ slug: String) -> String { overview.value?.streamers.first { $0.slug == slug }?.name ?? slug }
}
