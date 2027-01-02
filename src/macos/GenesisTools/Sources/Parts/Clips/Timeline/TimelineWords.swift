import AppKit
import os

/// The spoken words of a clip as a lane, each block from the second at which its first word is said. A phrase that has no room
/// to be read stands in one block with the next ones, so a block always says something. It shows whole words and never a
/// part of one; the pointer and a closer zoom show all of them.
enum TimelineWords {
    struct Phrase: Equatable { let words: Range<Int>; let from: Double }
    struct Box: Equatable { let word: Int; let frame: CGRect }
    struct Chip: Equatable {
        /// All words of the block, which can be several phrases.
        let phrase: Phrase
        let frame: CGRect
        let font: NSFont
        /// The words that have room.
        let boxes: [Box]
        /// More words follow, and there is room to say so.
        let goesOn: Bool

        /// The word at a place; in a block without room for words it is the first one.
        func word(at x: CGFloat) -> Int {
            boxes.min { abs($0.frame.midX - x) < abs($1.frame.midX - x) }?.word ?? phrase.words.lowerBound
        }
    }

    /// A pause this long starts a new phrase, and so does the end of a sentence.
    private static let pause = 0.45
    private static let gap: CGFloat = 5
    private static let inset: CGFloat = 9
    private static let least: CGFloat = 5
    private static let space: CGFloat = 4
    /// The width of "…".
    private static let dots: CGFloat = 13
    /// So many words of a longer phrase are enough to know which one it is.
    private static let enough = 3

    /// A cut ends a phrase too, and what was taken out is not in one.
    static func phrases(_ words: [ClipsSpoken], joins: [ClipsJoin] = []) -> [Phrase] {
        var phrases: [Phrase] = []
        var start = 0
        /// Before how many cuts, or inside which one, a word is said.
        func place(_ word: ClipsSpoken) -> (cuts: Int, isOut: Bool) {
            let middle = (word.fromSec + word.toSec) / 2
            return (joins.count { $0.to <= middle }, joins.contains { $0.from < middle && middle < $0.to })
        }
        for index in words.indices {
            let isLast = index == words.count - 1, here = place(words[index])
            if here.isOut {
                start = index + 1
                continue
            }
            let ends = isLast || place(words[index + 1]) != here || words[index + 1].fromSec - words[index].toSec > pause || words[index].text.last.map { ".!?…".contains($0) } == true
            guard ends else { continue }
            phrases.append(Phrase(words: start..<(index + 1), from: words[start].fromSec))
            start = index + 1
        }
        return phrases
    }

    /// A word is as wide in every draw, and one draw asks for it several times: the choice of the size, the joining and
    /// the boxes. Measuring the text was most of what a draw of the lane cost, so each word is measured once per font.
    private static let widths = OSAllocatedUnfairLock(uncheckedState: (known: [NSFont: [String: CGFloat]](), measured: 0))
    /// How many texts were measured since the process began.
    static var measured: Int { widths.withLockUnchecked { $0.measured } }

    private static func width(_ word: ClipsSpoken, _ font: NSFont) -> CGFloat {
        widths.withLockUnchecked { cache in
            if let known = cache.known[font]?[word.text] { return known }
            let width = ceil((word.text as NSString).size(withAttributes: [.font: font]).width)
            // Far more words than a clip has; a long life of the app starts over.
            if (cache.known[font]?.count ?? 0) > 20_000 { cache.known[font] = nil }
            cache.known[font, default: [:]][word.text] = width
            cache.measured += 1
            return width
        }
    }
    private static func room(_ phrases: [Phrase], _ index: Int, _ scale: ClipWindow) -> CGFloat {
        let left = scale.x(phrases[index].from)
        return max(6, (index + 1 < phrases.count ? scale.x(phrases[index + 1].from) - gap : max(scale.width, left + 40)) - left)
    }

    /// One size for the whole lane: the one in which the most phrases show a word, and of these the largest.
    private static func font(_ words: [ClipsSpoken], _ phrases: [Phrase], _ scale: ClipWindow) -> NSFont {
        let rooms = phrases.indices.map { room(phrases, $0, scale) }
        let shown = TimelineSkin.words.map { font in zip(phrases, rooms).count { width(words[$0.words.lowerBound], font) + 2 * least <= $1 } }
        return TimelineSkin.words[shown.firstIndex(of: shown.max() ?? 0) ?? 0]
    }

    /// Whether a block with these words can be read in its room.
    private static func reads(_ words: ArraySlice<ClipsSpoken>, in room: CGFloat, _ font: NSFont) -> Bool {
        let shown = words.prefix(enough), end = words.count > enough ? dots : 0
        return shown.map { width($0, font) + space }.reduce(-space, +) + end + 2 * least <= room
    }

    /// `edges`: the cuts and the ends of the clip. A block never goes over one of them.
    static func joined(_ words: [ClipsSpoken], _ phrases: [Phrase], edges: [Double], scale: ClipWindow, font: NSFont) -> [Phrase] {
        var blocks: [Phrase] = [], start = 0
        func canGoOn(_ index: Int) -> Bool { index + 1 < phrases.count && !edges.contains { phrases[index].from < $0 && $0 <= phrases[index + 1].from } }
        while start < phrases.count {
            var end = start
            func block() -> Phrase { Phrase(words: phrases[start].words.lowerBound..<phrases[end].words.upperBound, from: phrases[start].from) }
            func room() -> CGFloat { (end + 1 < phrases.count ? scale.x(phrases[end + 1].from) - gap : max(scale.width, scale.x(phrases[start].from) + 40)) - scale.x(phrases[start].from) }
            while canGoOn(end), !reads(words[block().words], in: room(), font) { end += 1 }
            // What is left before a cut and says nothing alone goes to the block before it.
            if let last = blocks.last, !reads(words[block().words], in: room(), font), start > 0, canGoOn(start - 1) {
                blocks[blocks.count - 1] = Phrase(words: last.words.lowerBound..<block().words.upperBound, from: last.from)
            } else {
                blocks.append(block())
            }
            start = end + 1
        }
        return blocks
    }

    static func chips(_ words: [ClipsSpoken], _ own: [Phrase], edges: [Double] = [], scale: ClipWindow, row: CGRect) -> [Chip] {
        let font = font(words, own, scale), phrases = joined(words, own, edges: edges, scale: scale, font: font)
        return phrases.enumerated().compactMap { index, phrase -> Chip? in
            let left = scale.x(phrase.from), room = room(phrases, index, scale)
            guard left + room > 0, left < scale.width else { return nil }
            let widths = phrase.words.map { width(words[$0], font) }
            // A word that has just no room with air on both sides gets less air.
            let inset = widths[0] + 2 * Self.inset <= room ? Self.inset : least
            var x = left + inset, boxes: [Box] = []
            for (word, width) in zip(phrase.words, widths) {
                guard x + width + inset <= left + room else { break }
                boxes.append(Box(word: word, frame: CGRect(x: x, y: row.minY, width: width, height: row.height)))
                x += width + space
            }
            func fits() -> Bool { boxes.last.map { $0.frame.maxX + dots + inset <= left + room } ?? false }
            // A line that goes on says so; the last word gives its room for that.
            while boxes.count < phrase.words.count, boxes.count > 1, !fits() { x = boxes.removeLast().frame.minX }
            let goesOn = boxes.count < phrase.words.count && fits()
            let used = boxes.isEmpty ? 24 : x - space - left + inset + (goesOn ? dots : 0)
            return Chip(phrase: phrase, frame: CGRect(x: left, y: row.minY, width: min(room, used), height: row.height), font: font, boxes: boxes, goesOn: goesOn)
        }
    }
}
