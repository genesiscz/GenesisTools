import Foundation

/// A thing on the landscape: a clip, or a moment that has no clip yet.
struct RecordingItem: Identifiable, Equatable {
    enum Thing: Equatable { case clip(ClipCard), moment(ClipsActivity.Spike) }

    let thing: Thing
    let atSec: Double
    /// A clip stands before a moment, and a strong moment before a weak one, when there is not room for all.
    let weight: Double

    var id: String {
        switch thing {
        case .clip(let card): card.id
        case .moment(let moment): moment.id
        }
    }

    /// Whether this second of the recording is in it.
    func holds(_ second: Double) -> Bool {
        switch thing {
        case .clip(let card): (atSec...atSec + max(0, card.durationSec)).contains(second)
        case .moment(let moment): (moment.fromSec...max(moment.fromSec, moment.toSec)).contains(second)
        }
    }

    /// In the order of the night. A moment that was skipped is gone, and one whose part is in a clip is that clip.
    static func all(_ moments: [ClipsActivity.Spike], _ cards: [ClipCard]) -> [RecordingItem] {
        let clips = cards.compactMap { card in card.atSec.map { RecordingItem(thing: .clip(card), atSec: $0, weight: 1000) } }
        return (clips + free(moments, cards).filter { $0.state != .dropped }.map { RecordingItem(thing: .moment($0), atSec: $0.fromSec, weight: $0.score) }).sorted { ($0.atSec, $0.id) < ($1.atSec, $1.id) }
    }

    /// What he skipped keeps a small mark on the curve, so that he can take it back on another day.
    static func skipped(_ moments: [ClipsActivity.Spike], _ cards: [ClipCard]) -> [RecordingItem] {
        free(moments, cards).filter { $0.state == .dropped }.map { RecordingItem(thing: .moment($0), atSec: $0.fromSec, weight: -1) }
    }

    /// Moments whose part is in no clip.
    private static func free(_ moments: [ClipsActivity.Spike], _ cards: [ClipCard]) -> [ClipsActivity.Spike] {
        moments.filter { moment in !cards.contains { card in card.atSec.map { $0 < moment.toSec && $0 + card.durationSec > moment.fromSec } ?? false } }
    }

    var isSkipped: Bool { if case .moment(let moment) = thing { moment.state == .dropped } else { false } }
}

extension ClipsActivity.Spike {
    /// The same sentence everywhere. The short summary counts another way, and two numbers for one moment are one too many.
    var says: String { reasons.first ?? summary }


    /// What it is, for its colour. The viewers know best, then the laughs.
    var reason: ClipsReason? { (clips ?? 0) > 0 ? .viewers : (laughed ?? 0) > 0 ? .laugh : (chatPercent ?? 0) > 0 ? .chat : nil }
}

/// A row under the landscape: one thing that was counted, and where it came.
struct RecordingLine: Identifiable, Equatable {
    struct Group: Equatable, Identifiable {
        /// Where the most of it was, for a click.
        let atSec: Double
        /// The middle of it, for its place.
        let middle: Double
        let count: Int
        var id: Double { middle }
    }

    let title: String
    let picture: String?
    let reason: ClipsReason
    let groups: [Group]
    let says: String
    /// What the numbers count, in two words under the title. A word of the chat needs none.
    var unit: String?
    var id: String { title }

    /// "1 peak in the chat", "4 peaks in the chat"
    func counted(_ count: Int) -> String {
        guard count == 1 else { return "\(count) \(says)" }
        let words = says.split(separator: " ", maxSplits: 1).map(String.init), first = words[0] == "people" ? "person" : words[0].hasSuffix("s") ? String(words[0].dropLast()) : words[0]
        return (["1", first] + words.dropFirst()).joined(separator: " ")
    }

    private static let colours: [ClipsReason] = [.laugh, .chat, .game]

    /// The words when the service counts them, else what the curve of the recording holds.
    static func all(_ activity: ClipsActivity, _ words: ClipsRecordingWords?, bins: Int) -> [RecordingLine] {
        let duration = activity.vod.durationSec
        if let words, !words.words.isEmpty {
            return words.words.prefix(3).enumerated().map { index, word in
                RecordingLine(title: word.word, picture: word.picture, reason: colours[index], groups: groups(word.counts, step: words.stepSec, duration: duration, bins: bins) { $0.reduce(0, +) },
                              says: word.who == "he" ? "times he said it" : "peaks in the chat")
            }
        }
        let lanes: [(id: String, title: String, reason: ClipsReason, says: String, unit: String)] = [
            ("laughs", "Laughing", .laugh, "people laughed at once", "people at once"), ("clips", "Clipped", .viewers, "clips by viewers", "clips by viewers"), ("subs", "Subs", .sound, "subs and gifts", "with gifts"),
        ]
        return lanes.compactMap { id, title, reason, says, unit in
            guard let lane = activity.lanes.first(where: { $0.id == id }), let values = lane.values else { return nil }
            // How many laughed at once is a height and is never added up. Below its line it is the usual noise.
            let isHeight = id == "laughs", least = isHeight ? lane.threshold ?? 0 : 0
            let found = groups(values.map { ($0 ?? 0) > least ? $0 ?? 0 : 0 }, step: activity.stepSec, duration: duration, bins: bins) { isHeight ? $0.max() ?? 0 : $0.reduce(0, +) }
            return found.isEmpty ? nil : RecordingLine(title: title, picture: nil, reason: reason, groups: found, says: says, unit: unit)
        }
    }

    static func groups(_ counts: [Double], step: Double, duration: Double, bins: Int, _ sum: ([Double]) -> Double) -> [Group] {
        guard !counts.isEmpty, step > 0, duration > 0, bins > 0 else { return [] }
        // Whole steps go together, so that a count which comes in quarters of an hour stays one.
        let together = max(1, Int((min(Double(counts.count), duration / step) / Double(bins)).rounded(.up)))
        let parts = Dictionary(grouping: counts.indices.filter { counts[$0] > 0 }) { $0 / together }
        return parts.sorted { $0.key < $1.key }.compactMap { _, steps in
            let total = steps.map { counts[$0] }.reduce(0, +), count = Int(sum(steps.map { counts[$0] }).rounded())
            guard count > 0, let most = steps.max(by: { counts[$0] < counts[$1] }) else { return nil }
            return Group(atSec: Double(most) * step, middle: steps.map { (Double($0) + 0.5) * step * counts[$0] }.reduce(0, +) / total, count: count)
        }
    }
}

extension ClipsActivity {
    func lane(_ id: String) -> [Double]? {
        guard let values = lanes.first(where: { $0.id == id })?.values, values.contains(where: { $0 != nil }) else { return nil }
        // Loudness counts below zero, so what was not measured is as quiet as the quietest.
        let low = values.compactMap { $0 }.min() ?? 0
        return values.map { ($0 ?? low) - low }
    }

    /// A part of a curve at `points` places, against the highest of the whole recording.
    static func part(_ values: [Double], step: Double, _ part: ClosedRange<Double>, points: Int = 48) -> [Double] {
        guard let high = values.max(), high > 0, step > 0, points > 1 else { return [] }
        return (0..<points).map { index in
            let second = part.lowerBound + (part.upperBound - part.lowerBound) * Double(index) / Double(points - 1)
            let place = min(Double(values.count - 1), max(0, second / step - 0.5)), low = Int(place), share = place - Double(low)
            return (values[low] * (1 - share) + values[min(values.count - 1, low + 1)] * share) / high
        }
    }
}
