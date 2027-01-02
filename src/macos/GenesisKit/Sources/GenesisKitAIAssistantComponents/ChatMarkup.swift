// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatMarkup.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatMarkup.swift
//
//  The little Markdown that an answer may use: paragraphs, headings, lists, quotes, tables, rules, bold, italic and
//  code. Everything else is shown as it is written, so text from outside cannot become a link, a picture or HTML. The only
//  links are our own source numbers.
//

import SwiftUI

/// A piece of one line. `offset` counts characters in the whole answer, so that the check of the sentences
/// can be laid over what is drawn.
nonisolated public struct ChatSpan: Equatable {
    public var text: String
    public var offset: Int
    public var isBold = false
    public var isItalic = false
    public var isCode = false
    /// The source that the text `[3]` stands for.
    public var citation: Int?

    public init(text: String, offset: Int, isBold: Bool = false, isItalic: Bool = false, isCode: Bool = false,
                citation: Int? = nil) {
        self.text = text
        self.offset = offset
        self.isBold = isBold
        self.isItalic = isItalic
        self.isCode = isCode
        self.citation = citation
    }
}

nonisolated public enum ChatColumnAlignment: Equatable {
    case leading, center, trailing
}

nonisolated public struct ChatTable: Equatable {
    public var header: [[ChatSpan]]
    public var rows: [[[ChatSpan]]]
    public var alignments: [ChatColumnAlignment]

    public init(header: [[ChatSpan]], rows: [[[ChatSpan]]], alignments: [ChatColumnAlignment]) {
        self.header = header
        self.rows = rows
        self.alignments = alignments
    }
}

nonisolated public enum ChatBlock: Equatable {
    case paragraph([ChatSpan])
    case heading([ChatSpan])
    /// `level` is 0 at the left edge and grows with the nesting.
    case item(marker: String, level: Int, [ChatSpan])
    case code(language: String?, [ChatSpan])
    case table(ChatTable)
    case quote([ChatSpan])
    case rule
}

nonisolated public enum ChatMarkup {
    public static let linkScheme = "assistant-cite"
    private static let deepestLevel = 3

    public static func blocks(_ text: String, sources: Set<Int>) -> [ChatBlock] {
        let characters = Array(text)
        var lines: [Range<Int>] = []
        var start = 0
        for (index, character) in characters.enumerated() where character.isNewline {
            lines.append(start..<index)
            start = index + 1
        }
        lines.append(start..<characters.count)

        var blocks: [ChatBlock] = []
        var paragraph: [ChatSpan] = []
        var quote: [ChatSpan] = []
        var code: (language: String?, spans: [ChatSpan])?
        /// The indents of the open levels of a list.
        var indents: [Int] = []
        var afterItem = false
        func flush() {
            if !paragraph.isEmpty { blocks.append(.paragraph(paragraph)) }
            if !quote.isEmpty { blocks.append(.quote(quote)) }
            paragraph = []
            quote = []
        }
        func endList() {
            indents = []
            afterItem = false
        }
        var next = 0
        while next < lines.count {
            let line = lines[next]
            next += 1
            let content = String(characters[line])
            let trimmed = content.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") {
                if let open = code {
                    blocks.append(.code(language: open.language, open.spans))
                    code = nil
                } else {
                    flush()
                    endList()
                    let language = trimmed.drop { $0 == "`" }.split(separator: " ").first.map(String.init)
                    code = (language, [])
                }
                continue
            }
            if code != nil {
                if !(code?.spans.isEmpty ?? true) { code?.spans.append(ChatSpan(text: "\n", offset: line.lowerBound - 1)) }
                code?.spans.append(ChatSpan(text: content, offset: line.lowerBound, isCode: true))
                continue
            }
            if trimmed.isEmpty {
                flush()
                afterItem = false
                continue
            }
            var from = line.lowerBound
            var indent = 0
            while from < line.upperBound, characters[from].isWhitespace {
                indent += characters[from] == "\t" ? 4 : 1
                from += 1
            }
            let body = from..<line.upperBound
            if isRule(trimmed) {
                flush()
                endList()
                blocks.append(.rule)
            } else if trimmed.contains("|"), next < lines.count,
                      let marks = delimiter(characters, lines[next]) {
                flush()
                endList()
                next += 1
                var rows: [Range<Int>] = []
                while next < lines.count, String(characters[lines[next]]).contains("|") {
                    rows.append(lines[next])
                    next += 1
                }
                blocks.append(.table(table(characters, header: line, marks: marks, rows: rows, sources)))
            } else if characters[from] == ">" {
                if !paragraph.isEmpty { flush() }
                endList()
                var start = from + 1
                if start < line.upperBound, characters[start] == " " { start += 1 }
                if !quote.isEmpty { quote.append(ChatSpan(text: "\n", offset: line.lowerBound - 1)) }
                quote += spans(characters, start..<line.upperBound, sources)
            } else if let heading = prefix(characters, body, matching: { $0 == "#" }) {
                flush()
                endList()
                blocks.append(.heading(spans(characters, heading..<line.upperBound, sources)))
            } else if let item = listItem(characters, body) {
                flush()
                while let last = indents.last, indent < last { indents.removeLast() }
                if indents.last.map({ indent > $0 }) ?? true { indents.append(indent) }
                blocks.append(.item(marker: item.marker, level: min(indents.count - 1, deepestLevel),
                                    spans(characters, item.start..<line.upperBound, sources)))
                afterItem = true
            } else if afterItem, indent >= 2, case .item(let marker, let level, let first)? = blocks.last {
                // The second line of an entry of a list.
                blocks[blocks.count - 1] = .item(marker: marker, level: level,
                    first + [ChatSpan(text: "\n", offset: line.lowerBound - 1)] + spans(characters, body, sources))
            } else {
                if !quote.isEmpty { flush() }
                endList()
                if !paragraph.isEmpty { paragraph.append(ChatSpan(text: "\n", offset: line.lowerBound - 1)) }
                paragraph += spans(characters, line, sources)
            }
        }
        // While an answer grows, the closing fence is not there yet.
        if let open = code { blocks.append(.code(language: open.language, open.spans)) }
        flush()
        return blocks
    }

    /// Three or more of `-`, `*` or `_` and nothing else.
    private static func isRule(_ line: String) -> Bool {
        let marks = line.filter { !$0.isWhitespace }
        guard marks.count >= 3, let first = marks.first, "-*_".contains(first) else { return false }
        return marks.allSatisfy { $0 == first }
    }

    // MARK: - Tables

    /// The cells of one line, without the pipes at both ends. A pipe inside code does not split.
    private static func cells(_ characters: [Character], _ line: Range<Int>) -> [Range<Int>] {
        var parts: [Range<Int>] = []
        var start = line.lowerBound
        var inCode = false
        for index in line {
            if characters[index] == "`" { inCode.toggle() }
            if characters[index] == "|", !inCode, index == line.lowerBound || characters[index - 1] != "\\" {
                parts.append(start..<index)
                start = index + 1
            }
        }
        parts.append(start..<line.upperBound)
        parts = parts.map { part in
            var lower = part.lowerBound, upper = part.upperBound
            while lower < upper, characters[lower].isWhitespace { lower += 1 }
            while upper > lower, characters[upper - 1].isWhitespace { upper -= 1 }
            return lower..<upper
        }
        if parts.first?.isEmpty == true { parts.removeFirst() }
        if parts.last?.isEmpty == true { parts.removeLast() }
        return parts
    }

    /// The alignment marks of a line such as `|---|--:|`. Nil when the line is not one.
    private static func delimiter(_ characters: [Character], _ line: Range<Int>) -> [ChatColumnAlignment?]? {
        guard characters[line].contains("|"), characters[line].contains("-") else { return nil }
        let marks: [ChatColumnAlignment?] = cells(characters, line).compactMap { cell in
            var inside = characters[cell]
            let left = inside.first == ":", right = inside.last == ":"
            if left { inside = inside.dropFirst() }
            if right { inside = inside.dropLast() }
            guard !inside.isEmpty, inside.allSatisfy({ $0 == "-" }) else { return nil }
            return .some(right ? (left ? .center : .trailing) : (left ? .leading : nil))
        }
        return marks.isEmpty || marks.count != cells(characters, line).count ? nil : marks
    }

    private static func table(_ characters: [Character], header: Range<Int>, marks: [ChatColumnAlignment?],
                              rows: [Range<Int>], _ sources: Set<Int>) -> ChatTable {
        let head = cells(characters, header)
        let width = max(head.count, marks.count)
        func filled(_ cells: [Range<Int>]) -> [[ChatSpan]] {
            (0..<width).map { $0 < cells.count ? spans(characters, cells[$0], sources) : [] }
        }
        let body = rows.map { filled(cells(characters, $0)) }
        let alignments = (0..<width).map { column -> ChatColumnAlignment in
            if column < marks.count, let given = marks[column] { return given }
            let values = body.map { $0[column].map(\.text).joined() }.filter { !$0.isEmpty }
            return !values.isEmpty && values.allSatisfy(isNumber) ? .trailing : .leading
        }
        return ChatTable(header: filled(head), rows: body, alignments: alignments)
    }

    /// A number, also with a sign, a currency or a unit: "4,200", "- 12 %", "90 Kč", "$0.01".
    private static func isNumber(_ text: String) -> Bool {
        var rest = text.replacingOccurrences(of: #"\[[0-9, ]+\]"#, with: "", options: .regularExpression)
        for unit in ["Kč", "CZK", "EUR", "USD", "KB", "MB", "GB", "min", "s", "h"] {
            if rest.hasSuffix(unit) { rest = String(rest.dropLast(unit.count)) }
        }
        return rest.contains(where: \.isNumber)
            && rest.allSatisfy { $0.isNumber || $0.isWhitespace || "+-−.,:%$€£".contains($0) }
    }

    // MARK: - Lines

    /// Where the text begins after a run of the given character and a space.
    private static func prefix(_ characters: [Character], _ range: Range<Int>,
                               matching: (Character) -> Bool) -> Int? {
        var index = range.lowerBound
        while index < range.upperBound, matching(characters[index]) { index += 1 }
        guard index > range.lowerBound, index < range.upperBound, characters[index] == " " else { return nil }
        return index + 1
    }

    private static func listItem(_ characters: [Character], _ range: Range<Int>) -> (marker: String, start: Int)? {
        guard !range.isEmpty else { return nil }
        let first = characters[range.lowerBound]
        if "-*•+".contains(first), range.count > 1, characters[range.lowerBound + 1] == " " {
            return ("•", range.lowerBound + 2)
        }
        var index = range.lowerBound
        while index < range.upperBound, characters[index].isASCII, characters[index].isNumber { index += 1 }
        guard index > range.lowerBound, index + 1 < range.upperBound, characters[index] == ".",
              characters[index + 1] == " " else { return nil }
        return (String(characters[range.lowerBound...index]), index + 2)
    }

    private static func spans(_ characters: [Character], _ range: Range<Int>, _ sources: Set<Int>) -> [ChatSpan] {
        var spans: [ChatSpan] = []
        var bold = false
        /// Where the open italic text ends.
        var italicEnd: Int?
        var plain = range.lowerBound
        var index = range.lowerBound
        func take(_ end: Int) {
            if end > plain {
                spans.append(ChatSpan(text: String(characters[plain..<end]), offset: plain, isBold: bold,
                                      isItalic: italicEnd != nil))
            }
        }
        func find(_ wanted: String, from: Int) -> Int? {
            let wanted = Array(wanted)
            guard from + wanted.count <= range.upperBound else { return nil }
            return (from...(range.upperBound - wanted.count)).first { characters[$0..<($0 + wanted.count)].elementsEqual(wanted) }
        }
        while index < range.upperBound {
            let character = characters[index]
            if index == italicEnd {
                take(index)
                italicEnd = nil
                index += 1
                plain = index
            } else if character == "*", index + 1 < range.upperBound, characters[index + 1] == "*",
                      bold || find("**", from: index + 2) != nil {
                take(index)
                bold.toggle()
                index += 2
                plain = index
            } else if italicEnd == nil, character == "*" || character == "_",
                      let close = italicClose(characters, at: index, in: range) {
                take(index)
                italicEnd = close
                index += 1
                plain = index
            } else if character == "`", let close = find("`", from: index + 1), close > index + 1 {
                take(index)
                spans.append(ChatSpan(text: String(characters[(index + 1)..<close]), offset: index + 1,
                                      isBold: bold, isItalic: italicEnd != nil, isCode: true))
                index = close + 1
                plain = index
            } else if character == "[", let close = find("]", from: index + 1),
                      let numbers = numbers(characters[(index + 1)..<close]), numbers.allSatisfy(sources.contains) {
                take(index)
                for number in numbers {
                    spans.append(ChatSpan(text: "[\(number)]", offset: index, isBold: bold, citation: number))
                }
                index = close + 1
                plain = index
            } else {
                index += 1
            }
        }
        take(range.upperBound)
        return spans
    }

    /// The closing mark of an italic run that opens at `open`. A mark inside a word opens nothing, so that
    /// `file_name_2` and `2 * 3` stay as they are.
    private static func italicClose(_ characters: [Character], at open: Int, in range: Range<Int>) -> Int? {
        let mark = characters[open]
        func isWord(_ index: Int) -> Bool {
            range.contains(index) && (characters[index].isLetter || characters[index].isNumber)
        }
        guard !isWord(open - 1), open + 1 < range.upperBound, !characters[open + 1].isWhitespace,
              characters[open + 1] != mark, open == range.lowerBound || characters[open - 1] != mark else { return nil }
        return ((open + 2)..<max(open + 2, range.upperBound)).first { index in
            characters[index] == mark && !characters[index - 1].isWhitespace && characters[index - 1] != mark
                && !isWord(index + 1) && !(range.contains(index + 1) && characters[index + 1] == mark)
        }
    }

    /// "3" or "1, 2".
    private static func numbers(_ inside: ArraySlice<Character>) -> [Int]? {
        let parts = String(inside).split(separator: ",", omittingEmptySubsequences: false)
        let numbers = parts.compactMap { Int($0.trimmingCharacters(in: .whitespaces)) }
        return numbers.isEmpty || numbers.count != parts.count ? nil : numbers
    }

    // MARK: - What is drawn

    /// The text to draw. A sentence that failed the check has a dotted amber line under it.
    public static func attributed(_ spans: [ChatSpan], unverified: [Range<Int>], look: AssistantLook) -> AttributedString {
        var result = AttributedString()
        for span in spans {
            var piece = ""
            var flagged = false
            func flush() {
                guard !piece.isEmpty else { return }
                var part = AttributedString(piece)
                var intent: InlinePresentationIntent = []
                if span.isBold { intent.insert(.stronglyEmphasized) }
                if span.isItalic { intent.insert(.emphasized) }
                if !intent.isEmpty { part.inlinePresentationIntent = intent }
                if span.isCode {
                    part.font = .system(size: 12.5, design: .monospaced)
                    part.backgroundColor = look.colors.surfaceElevated
                }
                if let citation = span.citation {
                    part.link = URL(string: "\(linkScheme)://\(citation)")
                    part.foregroundColor = look.colors.accent
                    part.font = .system(size: 11, weight: .semibold, design: .monospaced)
                }
                if flagged { part.underlineStyle = Text.LineStyle(pattern: .dot, color: look.colors.accent.opacity(0.6)) }
                result += part
                piece = ""
            }
            for (position, character) in span.text.enumerated() {
                // A source number stands for the whole "[1, 2]" of the answer.
                let at = span.citation == nil ? span.offset + position : span.offset
                let isFlagged = unverified.contains { $0.contains(at) }
                if isFlagged != flagged { flush() }
                flagged = isFlagged
                piece.append(character)
            }
            flush()
        }
        return result
    }

    /// Whether a part of these spans failed the check.
    public static func isFlagged(_ spans: [ChatSpan], unverified: [Range<Int>]) -> Bool {
        spans.contains { span in
            unverified.contains { $0.overlaps(span.offset..<(span.offset + max(1, span.text.count))) }
        }
    }

    /// The number in one of our own links.
    public static func citation(in url: URL) -> Int? {
        url.scheme == linkScheme ? url.host.flatMap(Int.init) : nil
    }
}
