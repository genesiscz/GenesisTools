import Foundation

// The owner's judgement: how good a moment is and what can get the channel punished. The Swift mirror of
// src/clips/lib/moment-level.ts and danger.ts.

enum ClipsLevelName: String, Codable, CaseIterable, Sendable {
    case top, good, mid, low

    var title: String {
        switch self {
        case .top: "Top"
        case .good: "Good"
        case .mid: "Mid"
        case .low: "Low"
        }
    }

    /// The key that gives it.
    var digit: Int { (Self.allCases.firstIndex(of: self) ?? 0) + 1 }

    var rank: Int { digit - 1 }

    /// Filled: a person said it. An outline: the guess of this Mac.
    func symbol(filled: Bool) -> String {
        let name = switch self {
        case .top: "star"
        case .good: "diamond"
        case .mid: "circle"
        case .low: "arrowtriangle.down"
        }
        return filled ? "\(name).fill" : name
    }

    /// The keys 1 to 4 by their place, because a Czech keyboard types letters there.
    static func of(keyCode: UInt16) -> ClipsLevelName? {
        switch keyCode {
        case 18: .top
        case 19: .good
        case 20: .mid
        case 21: .low
        default: nil
        }
    }

    /// A low one is dropped, every other one is kept, and nothing is a new one again.
    static func decision(of level: ClipsLevelName?) -> ClipsDecision {
        guard let level else { return .new }
        return level == .low ? .dropped : .kept
    }
}

struct ClipsLevel: Decodable, Equatable {
    enum Maker: String, Decodable { case person, finder }
    let level: ClipsLevelName
    let by: Maker
    let say: String

    private enum CodingKeys: String, CodingKey {
        case level = "is"
        case by, say
    }

    /// What the window shows before the service answers.
    static func person(_ level: ClipsLevelName) -> ClipsLevel { ClipsLevel(level: level, by: .person, say: "you said \(level.rawValue)") }

    /// The line over the keys of the stage.
    var line: String {
        if by == .person { return "You said \(level.title)." }
        return say.isEmpty ? "The Mac says \(level.rawValue)." : "The Mac says \(level.rawValue): \(say)"
    }

    var spoken: String { "\(level.title), \(by == .person ? "you said" : "the guess of this Mac")" }
}

/// What can get a channel punished. Nil in the window means that nothing was found, which is not the same as clean.
struct ClipsDanger: Decodable, Equatable {
    enum Level: String, Decodable { case red, unknown }

    struct Mark: Decodable, Equatable {
        enum Place: String, Decodable {
            case speech, song, screen

            func says(_ word: String) -> String {
                switch self {
                case .speech: "Says \"\(word)\""
                case .song: "The song says \"\(word)\""
                case .screen: "\"\(word)\" stands on the screen"
                }
            }
        }

        /// In the clip's own movie, which the ways out edit.
        let atSec: Double
        /// The word as a page may show it.
        let masked: String
        let `where`: Place
        /// Where "play it" goes. A card names the second of its preview, and nil when it knows none.
        let playSec: Double?

        private enum CodingKeys: String, CodingKey { case atSec, masked, `where`, playSec }

        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            atSec = try values.decode(Double.self, forKey: .atSec)
            masked = try values.decode(String.self, forKey: .masked)
            `where` = try values.decode(Place.self, forKey: .`where`)
            playSec = values.contains(.playSec) ? try values.decodeIfPresent(Double.self, forKey: .playSec) : atSec
        }
    }

    let level: Level
    let say: String
    let marks: [Mark]

    var isRed: Bool { level == .red }
}

/// What a list of moments shows and in which order. Kept for each recording, and the last choice holds for a new one.
struct MomentChoice: Equatable {
    enum Show: String, CaseIterable {
        case topGood, butLow, all

        var title: String {
            switch self {
            case .topGood: "Top and good"
            case .butLow: "Everything but low"
            case .all: "All"
            }
        }
    }

    enum Order: String, CaseIterable {
        case best, time

        var title: String { self == .best ? "Best first" : "By time" }
    }

    var show = Show.all
    var order = Order.time

    private static let showKey = "clips.moments.show"
    private static let orderKey = "clips.moments.order"

    static func read(_ defaults: UserDefaults, recording: String) -> MomentChoice {
        var choice = MomentChoice()
        let show = defaults.string(forKey: "\(showKey).\(recording)") ?? defaults.string(forKey: showKey)
        let order = defaults.string(forKey: "\(orderKey).\(recording)") ?? defaults.string(forKey: orderKey)
        choice.show = show.flatMap(Show.init(rawValue:)) ?? choice.show
        choice.order = order.flatMap(Order.init(rawValue:)) ?? choice.order
        return choice
    }

    func write(_ defaults: UserDefaults, recording: String) {
        defaults.set(show.rawValue, forKey: Self.showKey)
        defaults.set(show.rawValue, forKey: "\(Self.showKey).\(recording)")
        defaults.set(order.rawValue, forKey: Self.orderKey)
        defaults.set(order.rawValue, forKey: "\(Self.orderKey).\(recording)")
    }

    /// A moment without a level counts as mid, and a skipped one as low.
    private static func level(_ moment: ClipsActivity.Spike) -> ClipsLevelName {
        moment.state == .dropped ? .low : moment.level?.level ?? .mid
    }

    func shows(_ moment: ClipsActivity.Spike) -> Bool {
        switch show {
        case .topGood: Self.level(moment).rank <= ClipsLevelName.good.rank
        case .butLow: Self.level(moment) != .low
        case .all: true
        }
    }

    /// Top first. Inside a level what a person said comes before a guess, then the score, then the time.
    static func isBetter(_ one: ClipsActivity.Spike, than other: ClipsActivity.Spike) -> Bool {
        let first = level(one).rank, second = level(other).rank
        if first != second { return first < second }
        let isOne = one.level?.by == .person, isOther = other.level?.by == .person
        if isOne != isOther { return isOne }
        if one.score != other.score { return one.score > other.score }
        return one.fromSec < other.fromSec
    }
}
