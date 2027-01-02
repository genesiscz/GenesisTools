import CoreGraphics
import Foundation

/// Where a card stands in time. Every time is of the movie as it plays, so a part that plays faster does not hurry it.
struct TextCardMoment: Equatable {
    struct Word: Equatable {
        /// How long ago the word began; below 0 it is still to come.
        var sinceUs: Int64
        var lengthUs: Int64
    }

    /// Since the card came.
    var sinceUs: Int64
    /// Until it goes.
    var leftUs: Int64
    var words: [Word]

    /// A card that stands there finished, with its last word said.
    static func rest(words count: Int) -> TextCardMoment {
        TextCardMoment(sinceUs: 1 << 40, leftUs: 1 << 40, words: Array(repeating: Word(sinceUs: 1 << 40, lengthUs: 1), count: count))
    }
}

/// How one part of a card is moved, about a point of its own.
struct TextCardPose: Equatable {
    var opacity = 1.0
    var x = 0.0
    var y = 0.0
    var scale = 1.0
    var turn = 0.0
    var blur = 0.0

    static func + (a: TextCardPose, b: TextCardPose) -> TextCardPose {
        TextCardPose(opacity: a.opacity * b.opacity, x: a.x + b.x, y: a.y + b.y, scale: a.scale * b.scale, turn: a.turn + b.turn,
                     blur: max(a.blur, b.blur))
    }

    /// About `pivot` (y down, as the layout counts), as a transform of Core Image (y up).
    func transform(about pivot: CGPoint) -> CGAffineTransform {
        CGAffineTransform(translationX: -pivot.x, y: pivot.y)
            .concatenating(CGAffineTransform(scaleX: scale, y: scale))
            .concatenating(CGAffineTransform(rotationAngle: turn * .pi / 180))
            .concatenating(CGAffineTransform(translationX: pivot.x + x, y: -pivot.y - y))
    }
}

/// The motion of a look: nothing here knows pixels but `px`, the letter size.
struct TextCardMotion {
    var look: TextLook
    var px: Double
    var moment: TextCardMoment
    var shouts: Bool

    static func eased(_ share: Double) -> Double { 1 - pow(1 - min(1, max(0, share)), 3) }

    /// A box is quick at first and rests softly.
    private static func opened(_ share: Double) -> Double { 1 - pow(1 - min(1, max(0, share)), 4) }

    private static func share(_ us: Double, of ms: Int) -> Double {
        ms <= 0 ? (us >= 0 ? 1 : 0) : min(1, max(0, us / (Double(ms) * 1000)))
    }

    /// The word that is said: the last one that began, until the next begins or 0.3 s after its end.
    var saidWord: Int? {
        guard let at = moment.words.lastIndex(where: { $0.sinceUs >= 0 }) else { return nil }
        let word = moment.words[at]
        return word.sinceUs < word.lengthUs + 300_000 ? at : nil
    }

    /// How long a card with this look takes to stand there whole. `text` counts the parts that come one after the other.
    static func comesInUs(_ look: TextLook, text: String) -> Int64 {
        let parts = switch look.come.by {
        case .text: 1
        case .line: text.split(whereSeparator: \.isNewline).count
        case .word: text.split(whereSeparator: \.isWhitespace).count
        case .letter: text.filter { !$0.isWhitespace }.count
        }
        let letters = (look.box?.come?.leadMs ?? 0) + (look.come.how == .none ? 0 : look.come.ms)
        return Int64(max(letters, look.box?.come?.ms ?? 0) + max(0, parts - 1) * look.come.gapMs) * 1000
    }

    // MARK: a box that comes and goes by itself

    private var gapUs: Double { Double(look.come.gapMs) * 1000 }
    /// The letters come so long after the box, and are gone so long before it.
    private var leadUs: Double { Double(look.box?.come?.leadMs ?? look.box?.leave?.ms ?? 0) * 1000 }

    /// Since the letters of a part began to come; `part` counts what comes one after the other.
    func started(part: Int) -> Double {
        Double(moment.sinceUs) - (look.box?.come == nil ? 0 : leadUs) - Double(part) * gapUs
    }

    /// The box behind a part of the letters. It leaves in the order in which it came, backwards.
    func opening(_ box: TextLook.Box, part: Int) -> TextCardOpening {
        let late = Double(part) * gapUs
        let barMs = box.come?.barMs ?? 0
        let come = box.come.map { Self.opening(box, $0.how, us: Double(moment.sinceUs) - late, ms: $0.ms, barMs: barMs) }
        let leave = box.leave.map { Self.opening(box, $0.how, us: Double(moment.leftUs) - late, ms: $0.ms, barMs: min(barMs, $0.ms / 2)) }
        guard let leave, !leave.isOpen else { return come ?? TextCardOpening() }
        guard let come, come.plate < leave.plate else { return leave }
        return come
    }

    private static func opening(_ box: TextLook.Box, _ how: TextLook.PlateWay, us: Double, ms: Int, barMs: Int) -> TextCardOpening {
        // A bar without a plate, or a plate without a bar, has the whole time for itself.
        let alone = box.bar == nil || box.opacity <= 0 || barMs <= 0 || how == .none
        let whole = opened(share(us, of: how == .none ? 0 : ms))
        guard !alone else { return TextCardOpening(how: how == .none ? .fade : how, bar: whole, plate: whole) }
        let bar = min(barMs, ms)
        return TextCardOpening(how: how, bar: opened(share(us, of: bar)), plate: opened(share(us - Double(bar) * 1000, of: ms - bar)))
    }

    /// How the letters of a part go when their box goes by itself. Else the whole card goes (`card`). The box closes the way
    /// it opened, so the letters go back too: one that rose sinks behind its edge again.
    func leave(part: Int) -> TextCardPose {
        guard look.box?.leave != nil else { return TextCardPose() }
        let leftUs = Double(moment.leftUs) - leadUs - Double(part) * gapUs
        return leftUs <= 0 ? TextCardPose(opacity: 0) : back(leftUs: leftUs)
    }

    /// The way in which the letters go, played backwards.
    private func back(leftUs: Double) -> TextCardPose {
        let left = Self.share(leftUs, of: look.leave.ms)
        guard look.leave.how != .none, left < 1 else { return TextCardPose() }
        return Self.pose(look.leave.how == .type ? .fade : look.leave.how, share: left, px: px, spring: 0)
    }

    /// The whole card goes on in its direction, up or to the right.
    private func gone(leftUs: Double) -> TextCardPose {
        var gone = back(leftUs: leftUs)
        if look.leave.how == .rise { gone.y = -gone.y }
        if look.leave.how == .slide { gone.x = -gone.x }
        return gone
    }

    /// How far a part has come that starts `afterUs` into the card, or with a word.
    func come(startedUs: Double) -> TextCardPose {
        guard startedUs >= 0 else { return TextCardPose(opacity: 0) }
        return Self.pose(look.come.how, share: Self.share(startedUs, of: look.come.ms), px: px, spring: look.come.spring)
    }

    private static func pose(_ how: TextLook.ComeWay, share: Double, px: Double, spring: Double) -> TextCardPose {
        guard share < 1 else { return TextCardPose() }
        let soft = eased(share)
        // The letters are there before they rest: a slow fade would hide the first word that is said.
        let seen = min(1, share * 2.5)
        return switch how {
        case .none, .type: TextCardPose()
        case .fade: TextCardPose(opacity: share)
        case .pop: TextCardPose(opacity: seen, scale: sprung(share, over: spring, from: 0.55))
        case .rise: TextCardPose(opacity: seen, y: (1 - soft) * 0.7 * px)
        case .drop: TextCardPose(opacity: seen, y: -(1 - sprung(share, over: spring, from: 0)) * 1.1 * px)
        case .slide: TextCardPose(opacity: seen, x: -(1 - soft) * 1.3 * px)
        case .zoom: TextCardPose(opacity: seen, scale: 1 + (1 - soft) * 0.8)
        case .blur: TextCardPose(opacity: soft, scale: 1 + (1 - soft) * 0.12, blur: (1 - soft) * 0.32 * px)
        }
    }

    /// From `from` past 1 by `over` (0...1: up to a third) and back to it.
    private static func sprung(_ share: Double, over: Double, from: Double) -> Double {
        let s = 1.70158 * over * 1.9
        let t = min(1, max(0, share)) - 1
        return from + (1 - from) * (t * t * ((s + 1) * t + s) + 1)
    }

    /// The whole card: how it stays, how it goes, and the shake of a shout.
    var card: TextCardPose {
        var pose = TextCardPose(turn: look.card.turn)
        if let stay = look.stay, stay.ms > 0 {
            let phase = Double(moment.sinceUs % (1 << 38)) / (Double(stay.ms) * 1000) * 2 * .pi
            switch stay.how {
            case .wave: break
            case .float:
                pose.y += sin(phase) * stay.size * px
                pose.turn += sin(phase * 0.5) * stay.size * 8
            case .pulse: pose.scale *= 1 + (0.5 - cos(phase) / 2) * stay.size
            case .shake: pose = pose + jitter(stay.size, stepUs: Double(stay.ms) * 1000 / 12)
            // At most three a second, and never dark.
            case .flicker: pose.opacity *= sin(phase) > 0.93 ? 1 - stay.size : 1
            }
        }
        if shouts, let shout = look.shout, shout.shake > 0 {
            let fades = 0.25 + 0.75 * exp(-Double(moment.sinceUs) / 380_000)
            pose = pose + jitter(shout.shake * fades, stepUs: 34_000)
        }
        return look.box?.leave == nil ? pose + gone(leftUs: Double(moment.leftUs)) : pose
    }

    private func jitter(_ size: Double, stepUs: Double) -> TextCardPose {
        var dice = TextCardBoxes.Dice(Int(Double(moment.sinceUs % (1 << 38)) / max(1, stepUs)) + 7)
        return TextCardPose(x: dice.roll() * size * px, y: dice.roll() * size * px, turn: dice.roll() * size * 14)
    }

    /// A letter of a wave: `at` counts through the whole card.
    func wave(letter at: Int) -> TextCardPose {
        guard let stay = look.stay, stay.how == .wave, stay.ms > 0 else { return TextCardPose() }
        let phase = Double(moment.sinceUs % (1 << 38)) / (Double(stay.ms) * 1000) * 2 * .pi
        return TextCardPose(y: sin(phase - Double(at) * 0.55) * stay.size * px)
    }

    /// How much a word is lit, 0...1: it comes at once when the word begins, and goes softly.
    func lit(_ word: Int) -> Double {
        guard moment.words.indices.contains(word) else { return 0 }
        let since = Double(moment.words[word].sinceUs)
        guard since >= 0 else { return 0 }
        let come = Self.eased(since / 70_000)
        guard word != saidWord else { return come }
        let next = moment.words.indices.contains(word + 1) ? Double(moment.words[word + 1].sinceUs) : -1
        let after = next >= 0 ? next : since - Double(moment.words[word].lengthUs) - 300_000
        return max(0, 1 - Self.eased(after / 110_000))
    }

    /// How much a word has grown, 0...1. The next word takes the growth from it, so all of a line together never grow by
    /// more than one word does (TextCardLayout.swift keeps that much room).
    func grown(_ word: Int) -> Double {
        guard moment.words.indices.contains(word), moment.words[word].sinceUs >= 0 else { return 0 }
        let later = moment.words.indices.dropFirst(word + 1).filter { moment.words[$0].sinceUs >= 0 }
        let own = Self.eased(Double(moment.words[word].sinceUs) / 90_000)
        let left = later.reduce(own) { $0 * (1 - Self.eased(Double(moment.words[$1].sinceUs) / 90_000)) }
        guard later.isEmpty, word != saidWord else { return left }
        return left * (1 - Self.eased(Double(moment.words[word].sinceUs - moment.words[word].lengthUs - 300_000) / 110_000))
    }

    /// Letters that nobody has said yet.
    func waits(_ word: Int) -> Bool { moment.words.indices.contains(word) && moment.words[word].sinceUs < 0 }
}
