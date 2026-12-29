import Foundation

/// Two lists of the same speech. The clip has measured times and the text of the recording editor those of the transcript, so a
/// second of one can lie on the neighbour in the other. The order is the same, and it is what brings them together.
enum SameWords {
    /// For each word of one list its place in the other. A correction can make one word of several, so a place is a range, and nil
    /// is a word that the other list does not have.
    static func places(of own: [String], in other: [String]) -> [ClosedRange<Int>?] {
        let own = own.map(plain), other = other.map(plain)
        if own.count == other.count { return own.indices.map { $0...$0 } }
        var places = [ClosedRange<Int>?](repeating: nil, count: own.count), at = 0, there = 0
        while at < own.count, there < other.count {
            if own[at] == other[there] {
                places[at] = there...there
                (at, there) = (at + 1, there + 1)
                continue
            }
            let (left, right) = gap(own[at...], other[there...])
            // What stands between two places where both go on the same stands for each other.
            for word in 0..<left where right > 0 {
                let first = there + min(word, right - 1)
                places[at + word] = first...(word == left - 1 ? there + right - 1 : first)
            }
            (at, there) = (at + left, there + right)
        }
        return places
    }

    /// How many words differ on both sides until two in a row are the same again. All of them when they never are.
    private static func gap(_ own: ArraySlice<String>, _ other: ArraySlice<String>) -> (Int, Int) {
        let reach = 24
        for both in 1...reach {
            for left in 0...both {
                let one = own.dropFirst(left).prefix(2), two = other.dropFirst(both - left).prefix(2)
                if let first = one.first, first == two.first, one.count < 2 || two.count < 2 || one.last == two.last { return (left, both - left) }
            }
        }
        return (own.count, other.count)
    }

    private static func plain(_ text: String) -> String {
        text.trimmingCharacters(in: .punctuationCharacters.union(.symbols)).folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
    }
}
