// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/WordRules.swift at 2027-01-02T02:58:53+01:00 at commit hash 67987bd0001b972292c53a1e01119d1a3ecb638b
//
//  WordRules.swift
//
//  How typed words become a query of a full-text index. The index of an app and its store of notes share these rules.
//

import Foundation

public enum WordRules {
    public struct Word: Equatable, Sendable {
        /// Without quotes.
        public let text: String
        public let isPhrase: Bool
        /// False only for a phrase whose closing quote is not typed yet.
        public let isClosed: Bool

        public init(_ text: String, isPhrase: Bool = false, isClosed: Bool = true) {
            self.text = text
            self.isPhrase = isPhrase
            self.isClosed = isClosed
        }
    }

    /// Words that a question is made of and that name nothing, without their accents.
    public static let questionWords: Set<String> = Set("""
        a about after all am an and any are as at be been before being but by can could did do does doing done for from \
        had has have how i if in into is it its last latest look looked looking may me mine much my of on or \
        our out over please read reading saw say said see seen show tell than that the their them then there these \
        they thing things this those to up us was watch watched we were what when where which who whom why will with \
        work worked working would you your find found search visit visited open opened write wrote written \
        aby ale ani asi az bych by byl byla byli bylo byt ci co coz cim cemu dnes do ho i jak jaka jake jaky je jeho \
        jeji jejich jsem jsi jsme jsou jste k kam kde kdo kdy kolik ktera ktere ktery kteri kvuli ma mam me mi mne \
        mnou muj moje mu na nad nam nas ne nebo neco nej nez o od okolo pak po pod podle pro proc pred pri s se si \
        ta tak take tam te ten tento tim to toho tom tomu tu ty u uz v ve vsak vse vsechno z za ze zda \
        delal delala delali videl videla videli hledal hledala koukal koukala cetl cetla psal psala napsal ukaz \
        najdi rekl rekni stalo stal stala
        """.split(whereSeparator: \.isWhitespace).map(String.init))

    public static func fold(_ word: String) -> String {
        word.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: Locale(identifier: "en_US_POSIX"))
    }

    /// A word without its likely ending, so that the other endings of Czech and English words match it as a beginning.
    public static func beginning(of word: String) -> String {
        guard word.allSatisfy(\.isLetter) else { return word }
        // "watering" and "water", "testing" and "tests".
        if word.count >= 7, word.hasSuffix("ing") { return String(word.dropLast(3)) }
        return String(word.dropLast(word.count >= 7 ? 2 : word.count >= 5 ? 1 : 0))
    }

    /// Every word, quoted so that no character is query syntax; all of them have to match. The last word is still
    /// being typed, so it also matches as a beginning, except when that would match nearly everything: a single
    /// letter, or a word that ends in a sign, where "c++" would find every word that starts with c.
    /// Nil when nothing can be searched for.
    public static func exact(_ words: [Word]) -> String? {
        let words = searchable(words)
        guard let last = words.last, let end = last.text.last else { return nil }
        let isBeginning = !(last.isPhrase && last.isClosed) && last.text.count > 1 && (end.isLetter || end.isNumber)
        return words.map { quoted($0.text) }.joined(separator: " ") + (isBeginning ? "*" : "")
    }

    /// The second reading: question words are left out, every word of two or more characters is a beginning, and
    /// long words lose their last one or two letters. A quoted phrase stays as typed. Nil when it says nothing new.
    public static func loose(_ words: [Word]) -> String? {
        let forms = named(words).map(looseForm)
        guard !forms.isEmpty else { return nil }
        let expression = forms.joined(separator: " ")
        return expression == exact(words) ? nil : expression
    }

    /// The same words with those that the index does not know replaced by the terms one letter away, all of them
    /// required. Nil when no word could be replaced. `hasTerm` says whether a term starts with the text, and
    /// `terms` gives the terms that start with a letter and have one of these lengths.
    public static func corrected(_ words: [Word], hasTerm: (String) throws -> Bool,
                                 terms: (Character, ClosedRange<Int>) throws -> [String]) rethrows -> String? {
        var changed = false
        var groups: [String] = []
        for word in named(words) {
            let alternatives = try alternatives(of: word, hasTerm: hasTerm, terms: terms)
            if alternatives.isEmpty {
                groups.append(looseForm(word))
            } else {
                changed = true
                groups.append(group(alternatives))
            }
        }
        return changed ? groups.joined(separator: " AND ") : nil
    }

    /// Any of the words, for a search that wants the best over all sources rather than all of the words.
    public static func anyOf(_ words: [Word], hasTerm: (String) throws -> Bool,
                             terms: (Character, ClosedRange<Int>) throws -> [String]) rethrows -> String? {
        var forms: [String] = []
        for word in named(words) {
            let alternatives = try alternatives(of: word, hasTerm: hasTerm, terms: terms)
            forms.append(alternatives.isEmpty ? looseForm(word) : group(alternatives))
        }
        return forms.isEmpty ? nil : forms.joined(separator: " OR ")
    }

    /// Text that a person reads as one word and the index splits: numbers written in groups ("4 200" as 4200, a phone
    /// number) and words broken by a hyphen at the end of a line. It is indexed beside the text and never shown.
    public static func joined(_ text: String) -> String {
        var found: [String] = []
        var seen = Set<String>()
        func add(_ value: String) {
            if seen.insert(value).inserted { found.append(value) }
        }
        let all = NSRange(text.startIndex..., in: text)
        // Most sources have neither, and the patterns cost more than these two looks on a long page.
        let hasNumber = text.utf8.contains { (0x30...0x39).contains($0) }
        let hasHyphen = text.utf8.contains(0x2D)
        for match in hasNumber ? groupedNumber.matches(in: text, range: all) : [] {
            guard let range = Range(match.range, in: text), let body = Range(match.range(at: 2), in: text) else { continue }
            let groups = text[body].split { !$0.isNumber }.map(String.init)
            let decimals = Range(match.range(at: 3), in: text).map { String(text[$0]) } ?? ""
            add(groups.joined() + decimals)
            // A phone number is also found without the code of its country.
            if text[range].hasPrefix("+"), groups.count > 3 { add(groups.dropFirst().joined()) }
        }
        for match in hasHyphen ? brokenWord.matches(in: text, range: all) : [] {
            guard let first = Range(match.range(at: 1), in: text), let second = Range(match.range(at: 2), in: text)
            else { continue }
            add(String(text[first]) + text[second])
        }
        return found.joined(separator: " ")
    }

    /// Thousands: one to three digits, then groups of exactly three, then maybe decimals.
    private static let groupedNumber = try! NSRegularExpression(
        pattern: #"(?<!\d)(\+)?(\d{1,3}(?:[ \x{00a0}\x{202f}.,-]\d{3}(?!\d))+)([.,]\d{1,2}(?!\d))?"#)
    private static let brokenWord = try! NSRegularExpression(
        pattern: #"(\p{L}{2,})-[ \t]*\r?\n[ \t]*(\p{Ll}+)"#)

    /// Edit distance one: a letter added, left out, changed, or two neighbours swapped.
    public static func isOneEdit(_ first: String, _ second: String) -> Bool {
        let a = Array(first), b = Array(second)
        guard a != b, abs(a.count - b.count) <= 1 else { return false }
        var start = 0
        while start < a.count, start < b.count, a[start] == b[start] { start += 1 }
        if a.count == b.count {
            if a[(start + 1)...] == b[(start + 1)...] { return true }
            return start + 1 < a.count && a[start] == b[start + 1] && a[start + 1] == b[start]
                && a[(start + 2)...] == b[(start + 2)...]
        }
        let longer = a.count > b.count ? a : b, shorter = a.count > b.count ? b : a
        return longer[(start + 1)...] == shorter[start...]
    }

    // MARK: - Pieces

    private static func searchable(_ words: [Word]) -> [Word] {
        words.filter { $0.text.unicodeScalars.contains(where: CharacterSet.alphanumerics.contains) }
    }

    /// The words that name something. All of them when the text is question words only.
    private static func named(_ words: [Word]) -> [Word] {
        let words = searchable(words)
        let rest = words.filter { $0.isPhrase || !questionWords.contains(fold(trimmed($0.text))) }
        return rest.isEmpty ? words : rest
    }

    private static func trimmed(_ word: String) -> String {
        word.trimmingCharacters(in: CharacterSet(charactersIn: ".,;:?!()"))
    }

    private static func looseForm(_ word: Word) -> String {
        if word.isPhrase { return quoted(word.text) }
        let text = trimmed(word.text)
        guard text.count > 1, let end = text.last, end.isLetter || end.isNumber else { return quoted(word.text) }
        return quoted(beginning(of: text)) + "*"
    }

    /// Terms one letter away from a word that no term starts with. Numbers and short words are never guessed.
    private static func alternatives(of word: Word, hasTerm: (String) throws -> Bool,
                                     terms: (Character, ClosedRange<Int>) throws -> [String]) rethrows -> [String] {
        let text = fold(trimmed(word.text))
        guard !word.isPhrase, text.count >= 4, text.allSatisfy(\.isLetter),
              try !hasTerm(beginning(of: text)) else { return [] }
        let lengths = (text.count - 1)...(text.count + 1)
        var found: [String] = []
        // The first letter may be the wrong one only when it was swapped with the second.
        for letter in Set(text.prefix(2)) {
            found += try terms(letter, lengths).filter { isOneEdit(text, $0) }
        }
        return Array(found.sorted().prefix(8))
    }

    private static func group(_ alternatives: [String]) -> String {
        "(" + alternatives.map { quoted($0) + "*" }.joined(separator: " OR ") + ")"
    }

    private static func quoted(_ word: String) -> String {
        "\"" + word.replacingOccurrences(of: "\"", with: "\"\"") + "\""
    }
}

/// What stands in the place of a text that an app hid, such as a secret in a path. A command never takes such a value.
public enum RemovedMark {
    public static let text = "[removed]"
}
