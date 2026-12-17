import Foundation

/// Line-based two-way diff and three-way (diff3) merge for the markdown
/// editors. Pure Swift on a hand-written Myers diff (`edits(from:to:)`),
/// no dependency, no shell. `/usr/bin/diff3 -m` is the oracle in the tests.
///
/// The merge follows "A formal investigation of diff3" (Khanna, Kunal,
/// Pierce): align the base with each side, walk the three in lockstep, emit
/// stable runs where all three agree, and resolve each unstable run by whichever
/// side changed. Both sides changed differently = conflict.
enum TextMerge {
    // MARK: - Lines

    /// Splits keeping the information whether the text ended with a newline,
    /// so a merge never adds or drops the trailing newline by accident.
    struct Lines: Equatable {
        var lines: [Substring]
        var trailingNewline: Bool

        init(_ text: String) {
            var parts = text.split(separator: "\n", omittingEmptySubsequences: false)
            trailingNewline = text.hasSuffix("\n")
            if trailingNewline { parts.removeLast() }
            if text.isEmpty { parts = [] }
            lines = parts
        }

        static func join(_ lines: [Substring], trailingNewline: Bool) -> String {
            let body = lines.joined(separator: "\n")
            return trailingNewline && !lines.isEmpty ? body + "\n" : body
        }
    }

    // MARK: - Two-way diff (for the compare view)

    enum DiffLine: Equatable {
        case equal(Substring)
        case removed(Substring)
        case inserted(Substring)
    }

    /// Old on the left, new on the right, in one interleaved stream: removals
    /// come before the insertions that replace them.
    static func diff(old: String, new: String) -> [DiffLine] {
        compare(old: old, new: new).lines
    }

    /// `diff`, and how many lines of the new text stand in pieces that were too large to compare line by line
    /// (`EditScript.coarseInserted`; 0 for every change the search could finish).
    static func compare(old: String, new: String) -> (lines: [DiffLine], coarseLines: Int) {
        let a = Lines(old).lines
        let b = Lines(new).lines
        let script = editScript(from: a, to: b)
        let removed = script.removed, inserted = script.inserted
        var out: [DiffLine] = []
        var i = 0, j = 0
        while i < a.count || j < b.count {
            if i < a.count, removed.contains(i) {
                out.append(.removed(a[i])); i += 1
            } else if j < b.count, inserted.contains(j) {
                out.append(.inserted(b[j])); j += 1
            } else {
                out.append(.equal(a[i])); i += 1; j += 1
            }
        }
        return (out, script.coarseInserted)
    }

    // MARK: - Three-way merge

    enum Region: Equatable {
        /// Lines all three sides agree on, or a change from exactly one side.
        case clean([Substring])
        /// Both sides changed the same base lines differently.
        case conflict(base: [Substring], ours: [Substring], theirs: [Substring])
    }

    struct Result: Equatable {
        var regions: [Region]
        var conflictCount: Int { regions.reduce(0) { $0 + ($1.isConflict ? 1 : 0) } }
        var isClean: Bool { conflictCount == 0 }

        /// The merged text. Conflicts are written with git-style markers,
        /// labelled so the reader knows which side is which.
        func text(trailingNewline: Bool, oursLabel: String = "mine", theirsLabel: String = "on disk") -> String {
            var lines: [Substring] = []
            for region in regions {
                switch region {
                case .clean(let l):
                    lines += l
                case .conflict(_, let o, let t):
                    lines.append(Substring("<<<<<<< \(oursLabel)"))
                    lines += o
                    lines.append(Substring("======="))
                    lines += t
                    lines.append(Substring(">>>>>>> \(theirsLabel)"))
                }
            }
            return Lines.join(lines, trailingNewline: trailingNewline)
        }
    }

    /// `base` is what both sides started from (the text as last loaded or
    /// saved), `ours` the editor buffer, `theirs` the file on disk now.
    static func merge(base: String, ours: String, theirs: String) -> Result {
        let b = Lines(base).lines, o = Lines(ours).lines, t = Lines(theirs).lines
        let mo = matching(base: b, other: o)
        let mt = matching(base: b, other: t)

        var regions: [Region] = []
        var stable: [Substring] = []
        var i = 0, j = 0, k = 0
        func flushStable() {
            if !stable.isEmpty { regions.append(.clean(stable)); stable = [] }
        }
        while i < b.count || j < o.count || k < t.count {
            if i < b.count, mo[i] == j, mt[i] == k {
                stable.append(b[i]); i += 1; j += 1; k += 1
                continue
            }
            // Unstable run: up to the next base line matched on both sides.
            var end = i
            while end < b.count, !(mo[end] != nil && mt[end] != nil) { end += 1 }
            let jEnd = end < b.count ? mo[end]! : o.count
            let kEnd = end < b.count ? mt[end]! : t.count
            let bs = Array(b[i..<end]), os = Array(o[j..<jEnd]), ts = Array(t[k..<kEnd])
            flushStable()
            if os == ts {
                regions.append(.clean(os))
            } else if os == bs {
                regions.append(.clean(ts))
            } else if ts == bs {
                regions.append(.clean(os))
            } else {
                regions.append(.conflict(base: bs, ours: os, theirs: ts))
            }
            i = end; j = jEnd; k = kEnd
        }
        flushStable()
        return Result(regions: regions.mergedClean())
    }

    /// What `editScript` found. `coarseRemoved` and `coarseInserted` count the lines of the pieces it did not
    /// compare line by line: such a piece is in the script as "every old line removed, every new line inserted".
    struct EditScript: Equatable {
        var removed = Set<Int>()
        var inserted = Set<Int>()
        var coarseRemoved = 0
        var coarseInserted = 0
        /// The steps the searches took together (`workLimit`): one per diagonal of each round, and one per line an
        /// anchor scan read.
        var work = 0

        var isCoarse: Bool { coarseRemoved + coarseInserted > 0 }
    }

    /// The first search, over the whole texts, gives up at this many edits. Its trace holds the square of that
    /// number of integers (4 MB here), and below it the result is the textbook shortest script.
    static let directEditLimit = 1024
    /// The last search of a piece that has no line to split at gives up at this many edits (67 MB of trace at
    /// most, about 0.1 s). A piece past it is marked whole, and the caller can say so (`EditScript.isCoarse`).
    static let pieceEditLimit = 4096
    /// All searches of one comparison stop together at this many steps (`EditScript.work`), about two searches that
    /// reach `pieceEditLimit`. Each limit above bounds one search, not their number: a change whose every split
    /// shows only the next anchor ran one failed first search per piece (201 searches, 105 million steps for 1,112
    /// against 912 lines), on the main thread of a merge. What is left when they run out is marked whole.
    static let workLimit = pieceEditLimit * pieceEditLimit

    /// The old indexes an edit script from `a` to `b` removes and the new indexes it inserts (`editScript`).
    static func edits<T: Hashable>(from a: [T], to b: [T]) -> (removed: Set<Int>, inserted: Set<Int>) {
        let script = editScript(from: a, to: b)
        return (script.removed, script.inserted)
    }

    /// An edit script from `a` to `b`. Up to `directEditLimit` edits it is the shortest one (`shortest`). A larger
    /// change is split at the lines that occur exactly once in both texts (patience diff's anchors), and each piece
    /// between two anchors is searched by itself, so a note with 1,900 new lines in three places keeps exact hunks
    /// (2026-12-07: the gutter marked a 12,000-line note as one change at 1,024 changed lines). Only a piece with
    /// no such line and `pieceEditLimit` edits or more is replaced whole, and so is every piece left once the searches
    /// together reach `workLimit`.
    static func editScript<T: Hashable>(from a: [T], to b: [T]) -> EditScript {
        var script = EditScript()
        if shortest(a, 0..<a.count, b, 0..<b.count, limit: directEditLimit, into: &script) { return script }
        split(a, 0..<a.count, b, 0..<b.count, searched: true, into: &script)
        return script
    }

    /// One piece of a change too large for the first search: its equal ends are cut off, then it is searched
    /// (unless `searched` says the same lines already failed), split at its own anchors, searched with the larger
    /// limit, and at last replaced whole.
    private static func split<T: Hashable>(
        _ a: [T], _ aRange: Range<Int>, _ b: [T], _ bRange: Range<Int>, searched: Bool, into script: inout EditScript
    ) {
        var aLow = aRange.lowerBound, aHigh = aRange.upperBound
        var bLow = bRange.lowerBound, bHigh = bRange.upperBound
        while aLow < aHigh, bLow < bHigh, a[aLow] == b[bLow] {
            aLow += 1
            bLow += 1
        }
        while aLow < aHigh, bLow < bHigh, a[aHigh - 1] == b[bHigh - 1] {
            aHigh -= 1
            bHigh -= 1
        }
        if aLow == aHigh || bLow == bHigh {
            script.removed.formUnion(aLow..<aHigh)
            script.inserted.formUnion(bLow..<bHigh)
            return
        }
        // Cutting equal ends off leaves the number of edits as it was, so a piece that failed is not searched again.
        if !searched, shortest(a, aLow..<aHigh, b, bLow..<bHigh, limit: directEditLimit, into: &script) { return }
        guard script.work < workLimit else {
            replaceWhole(aLow..<aHigh, bLow..<bHigh, in: &script)
            return
        }
        script.work += (aHigh - aLow) + (bHigh - bLow)
        let splits = anchors(a, aLow..<aHigh, b, bLow..<bHigh)
        if !splits.isEmpty {
            var aNext = aLow, bNext = bLow
            for anchor in splits {
                split(a, aNext..<anchor.old, b, bNext..<anchor.new, searched: false, into: &script)
                aNext = anchor.old + 1
                bNext = anchor.new + 1
            }
            split(a, aNext..<aHigh, b, bNext..<bHigh, searched: false, into: &script)
            return
        }
        if shortest(a, aLow..<aHigh, b, bLow..<bHigh, limit: pieceEditLimit, into: &script) { return }
        replaceWhole(aLow..<aHigh, bLow..<bHigh, in: &script)
    }

    /// A piece not compared line by line: every old line removed, every new line inserted, and counted as such.
    private static func replaceWhole(_ aRange: Range<Int>, _ bRange: Range<Int>, in script: inout EditScript) {
        script.removed.formUnion(aRange)
        script.inserted.formUnion(bRange)
        script.coarseRemoved += aRange.count
        script.coarseInserted += bRange.count
    }

    /// The lines that occur exactly once in each range and are equal, as the longest run that keeps their order
    /// on both sides (patience sorting): the places a large change can be split at without a search.
    private static func anchors<T: Hashable>(
        _ a: [T], _ aRange: Range<Int>, _ b: [T], _ bRange: Range<Int>
    ) -> [(old: Int, new: Int)] {
        // The index of a line that occurs once, -1 for a line that occurs more often.
        var onceInOld = [T: Int](minimumCapacity: aRange.count)
        for index in aRange { onceInOld[a[index]] = onceInOld[a[index]] == nil ? index : -1 }
        var onceInNew = [T: Int](minimumCapacity: bRange.count)
        for index in bRange { onceInNew[b[index]] = onceInNew[b[index]] == nil ? index : -1 }
        var pairs: [(old: Int, new: Int)] = []
        for index in aRange where onceInOld[a[index]] == index {
            if let new = onceInNew[a[index]], new >= 0 { pairs.append((index, new)) }
        }
        // tails[length - 1] is the pair that ends the run of that length with the smallest new index.
        var tails: [Int] = []
        var previous = [Int](repeating: -1, count: pairs.count)
        for (index, pair) in pairs.enumerated() {
            var low = 0, high = tails.count
            while low < high {
                let middle = (low + high) / 2
                if pairs[tails[middle]].new < pair.new { low = middle + 1 } else { high = middle }
            }
            if low > 0 { previous[index] = tails[low - 1] }
            if low == tails.count { tails.append(index) } else { tails[low] = index }
        }
        var run: [(old: Int, new: Int)] = []
        var index = tails.last ?? -1
        while index >= 0 {
            run.append(pairs[index])
            index = previous[index]
        }
        return run.reversed()
    }

    /// The shortest edit script between two ranges by Myers' greedy forward search (1986), written into `script`.
    /// False, with only `script.work` changed, when it needs `limit` edits or more, or when its rounds would take the
    /// comparison past `workLimit`: the retained trace holds the square of the edit count, so the limit bounds both
    /// memory and search time. Where several scripts are equally short,
    /// the textbook rule picks one; it keeps the blank line after a changed paragraph matched, so "one paragraph
    /// changed, the next one removed" stays two hunks and the rendered diff can pair the changed paragraph word by
    /// word. Not the standard library's `difference(from:)`: its pick among equally short scripts is unspecified,
    /// and it changed with the Xcode 27.2 toolchain to merge both paragraphs into one changed hunk.
    private static func shortest<T: Equatable>(
        _ a: [T], _ aRange: Range<Int>, _ b: [T], _ bRange: Range<Int>, limit: Int, into script: inout EditScript
    ) -> Bool {
        let n = aRange.count, m = bRange.count
        let aStart = aRange.lowerBound, bStart = bRange.lowerBound
        if n == 0 || m == 0 {
            script.removed.formUnion(aRange)
            script.inserted.formUnion(bRange)
            return true
        }
        let mid = n + m + 1
        var v = [Int](repeating: 0, count: 2 * mid + 1)
        // trace[d] is v[k] for k in -d...d after round d, at index k + d.
        var trace: [[Int32]] = []
        var steps = 0
        defer { script.work += steps }
        search: for d in 0...(n + m) {
            if d >= limit || script.work + steps + d + 1 > workLimit { return false }
            steps += d + 1
            for k in stride(from: -d, through: d, by: 2) {
                var x = k == -d || (k != d && v[mid + k - 1] < v[mid + k + 1]) ? v[mid + k + 1] : v[mid + k - 1] + 1
                var y = x - k
                while x < n, y < m, a[aStart + x] == b[bStart + y] {
                    x += 1
                    y += 1
                }
                v[mid + k] = x
                if x >= n, y >= m {
                    trace.append(v[(mid - d)...(mid + d)].map(Int32.init))
                    break search
                }
            }
            trace.append(v[(mid - d)...(mid + d)].map(Int32.init))
        }
        var x = n, y = m
        for d in stride(from: trace.count - 1, to: 0, by: -1) {
            let k = x - y, prev = trace[d - 1]
            let down = k == -d || (k != d && prev[k - 1 + d - 1] < prev[k + 1 + d - 1])
            let pk = down ? k + 1 : k - 1
            let px = Int(prev[pk + d - 1]), py = px - pk
            if down { script.inserted.insert(bStart + py) } else { script.removed.insert(aStart + px) }
            x = px
            y = py
        }
        return true
    }

    /// base index → other index for every line the two-way diff kept.
    private static func matching(base: [Substring], other: [Substring]) -> [Int?] {
        let (removed, inserted) = edits(from: base, to: other)
        var map = [Int?](repeating: nil, count: base.count)
        var j = 0
        for i in 0..<base.count {
            if removed.contains(i) { continue }
            while j < other.count, inserted.contains(j) { j += 1 }
            map[i] = j
            j += 1
        }
        return map
    }
}

private extension TextMerge.Region {
    var isConflict: Bool {
        if case .conflict = self { return true }
        return false
    }
}

private extension Array where Element == TextMerge.Region {
    /// Adjacent clean regions are one region; only conflicts split the text.
    func mergedClean() -> [TextMerge.Region] {
        var out: [TextMerge.Region] = []
        for r in self {
            if case .clean(let l) = r, case .clean(let prev)? = out.last {
                out[out.count - 1] = .clean(prev + l)
            } else if case .clean(let l) = r, l.isEmpty {
                continue
            } else {
                out.append(r)
            }
        }
        return out
    }
}
