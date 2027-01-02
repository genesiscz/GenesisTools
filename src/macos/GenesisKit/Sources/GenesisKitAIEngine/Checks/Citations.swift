// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantEngineParts/Citations.swift at 2027-01-02T02:26:41+01:00 at commit hash 0eaa98749ee6f69eaee15f3711364e171d9a076f
import GenesisKitAIBorder
import Foundation

/// The numbers of sources in the text of an answer, and which sentences cannot be carried by their sources.
public enum Citations {
    nonisolated(unsafe) private static let pattern = /\[\s*(\d{1,3}(?:\s*,\s*\d{1,3})*)\s*\]/

    public static func numbers(in text: String) -> [Int] {
        text.matches(of: pattern).flatMap { match in
            match.output.1.split(separator: ",").compactMap { Int($0.trimmingCharacters(in: .whitespaces)) }
        }
    }

    /// Without the numbers that name no source of this chat.
    public static func keeping(_ known: Set<Int>, in text: String) -> String {
        var result = text
        for match in text.matches(of: pattern).reversed() {
            let numbers = numbers(in: String(match.output.0))
            let good = numbers.filter(known.contains)
            guard good.count < numbers.count else { continue }
            var range = match.range
            if good.isEmpty {
                if range.lowerBound > text.startIndex, text[text.index(before: range.lowerBound)] == " " {
                    range = text.index(before: range.lowerBound)..<range.upperBound
                }
                result.replaceSubrange(range, with: "")
            } else {
                result.replaceSubrange(range, with: "[" + good.map(String.init).joined(separator: ", ") + "]")
            }
        }
        return result
    }

    /// A small model takes the wrong number now and then. When the source behind a number has nothing of the sentence
    /// in its title, its place and its group, and exactly one other has the most of it, that one is meant.
    public static func corrected(_ text: String, sources: [Int: SourceItem]) -> String {
        func words(_ text: String) -> Set<String> {
            Set(text.split { !$0.isLetter && !$0.isNumber }.map { WordRules.fold(String($0)) }.filter { $0.count > 2 })
        }
        let names = sources.mapValues { words([$0.title, $0.place, $0.group].compactMap { $0 }.joined(separator: " ")) }
        return text.split(separator: "\n", omittingEmptySubsequences: false).map { line -> String in
            guard !line.hasPrefix("|") else { return String(line) }
            var result = String(line)
            for sentence in Sentences.split(String(line)) {
                let cited = numbers(in: sentence)
                guard !cited.isEmpty else { continue }
                var bare = sentence
                bare.replace(pattern, with: "")
                let said = words(bare)
                guard cited.allSatisfy({ (names[$0] ?? []).isDisjoint(with: said) }) else { continue }
                let scored = names.map { (number: $0.key, score: $0.value.intersection(said).count) }.sorted { $0.score > $1.score }
                guard let best = scored.first, best.score > 0, scored.count == 1 || scored[1].score < best.score else { continue }
                var fixed = sentence
                fixed.replace(pattern, with: "[\(best.number)]")
                result = result.replacingOccurrences(of: sentence, with: fixed)
            }
            return result
        }.joined(separator: "\n")
    }

    /// Character ranges of the sentences that claim something their sources do not hold. A sentence that cites
    /// is checked against what it cites, another one that names a number or a name against all of them.
    public static func unverified(_ text: String, sources: [Int: SourceItem], totals: [SourceItem], question: String,
                                  calendar: Calendar) -> [Range<Int>] {
        var marked: [Range<Int>] = []
        var cursor = text.startIndex
        let asked = Set(question.split { !$0.isLetter && !$0.isNumber }.map { WordRules.fold(String($0)) })
        // Each source is read once, and so is each group of sources that sentences name together.
        var records: [Int: SentenceCheck.Record] = [:], groups: [[Int]: SentenceCheck.Record] = [:]
        let ofTotals = totals.isEmpty ? nil : SentenceCheck.Record(totals, calendar: calendar)
        func record(_ numbers: [Int]) -> SentenceCheck.Record? {
            if let known = groups[numbers] { return known }
            let each = numbers.map { number in
                if let known = records[number] { return known }
                let made = SentenceCheck.Record([sources[number]].compactMap { $0 }, calendar: calendar)
                records[number] = made
                return made
            }
            let made = SentenceCheck.Record.joined(each + [ofTotals].compactMap { $0 })
            groups[numbers] = made
            return made
        }
        // The cells of a table are no sentences.
        for line in text.split(whereSeparator: \.isNewline) where !line.hasPrefix("|") {
            for sentence in Sentences.split(String(line)) {
                guard let range = text.range(of: sentence, range: cursor..<text.endIndex) else { continue }
                cursor = range.upperBound
                let cited = numbers(in: sentence)
                var bare = sentence
                bare.replace(pattern, with: "")
                let names = bare.split { !$0.isLetter }.dropFirst().filter { $0.count > 1 && $0.first?.isUppercase == true }
                guard !cited.isEmpty || bare.contains(where: \.isNumber)
                        || names.contains(where: { !asked.contains(WordRules.fold(String($0))) }) else { continue }
                if Task.isCancelled { return marked }
                let held = Set(cited.isEmpty ? Array(sources.keys) : cited.filter { sources[$0] != nil }).sorted()
                let result = record(held).flatMap { SentenceCheck.check(bare, record: $0, question: question) }
                if result?.takesTheDayOfASource ?? true {
                    let start = text.distance(from: text.startIndex, to: range.lowerBound)
                    marked.append(start..<start + sentence.count)
                }
            }
        }
        return marked
    }
}
