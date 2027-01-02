// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantEngineParts/SentenceCheck.swift at 2027-01-02T02:26:41+01:00 at commit hash 0eaa98749ee6f69eaee15f3711364e171d9a076f
import GenesisKitAIBorder
import Foundation
import NaturalLanguage
import os

/// Whether the sources that a sentence names can carry it. This cannot prove that a sentence is true. It does
/// catch a number, an amount, a date or a name that they do not hold, and marks the words that none of them holds.
/// Left open: a changed negation, a true number in a wrong relation, and a true number of another named source.
///
/// Each word is in a source, plain (a closed list in Czech and English), asked or new.
public enum SentenceCheck {
    public struct Result: Sendable, Equatable {
        /// Characters of the sentence that no source holds.
        public var newWords: [Range<Int>]
        /// The sentence is in another language than the sources, so only its names and numbers were checked.
        public var isTranslated: Bool
        /// Its date is the day that a source carries only as its time, and no text of the sources names that day: "The
        /// train leaves on Wednesday" from a ticket that was seen on Wednesday. It may be true, but nothing says so.
        public var takesTheDayOfASource = false
    }

    /// What sources hold. Reading it costs far more than checking a sentence against it, so it is read once for all
    /// sentences: an answer of 60 sentences over 24 sources would otherwise read the same 96,000 characters 60 times.
    public struct Record: Sendable {
        fileprivate var facts: String
        /// With the days and times of the sources.
        fileprivate var values: Values
        /// The days that the text itself names.
        fileprivate var named: Set<Day>
        /// The numbers with which the text names a day: "19 November", "the 19th", "Thu 19".
        fileprivate var namedDays: Set<String>
        /// Every form of every word, and the first five letters of each.
        fileprivate var carried: Set<String>
        fileprivate var beginnings: Set<String>
        fileprivate var language: NLLanguage?

        public init(_ items: [SourceItem], calendar: Calendar = .autoupdatingCurrent) {
            facts = SentenceCheck.facts(items)
            let written = Values(facts)
            named = written.dates
            namedDays = written.days.union(written.numbers).union(written.dates.map { String($0.day) })
            values = SentenceCheck.adding(items, to: written, calendar: calendar)
            let known = SentenceCheck.words(facts).flatMap { [$0.text] + SentenceCheck.parts($0.text) }.map(SentenceCheck.fold)
            carried = Set(known.flatMap(SentenceCheck.forms))
            beginnings = Set(known.filter { $0.count >= 5 }.map { String($0.prefix(5)) })
            language = SentenceCheck.language(facts)
        }

        /// Several sources together. Nil for none.
        public static func joined(_ records: [Record]) -> Record? {
            guard var all = records.first else { return nil }
            guard records.count > 1 else { return all }
            for one in records.dropFirst() {
                all.facts += "\n" + one.facts
                all.values.add(one.values)
                all.named.formUnion(one.named)
                all.namedDays.formUnion(one.namedDays)
                all.carried.formUnion(one.carried)
                all.beginnings.formUnion(one.beginnings)
            }
            all.language = SentenceCheck.language(all.facts)
            return all
        }
    }

    /// Nil when the sentence must not be shown.
    /// `tellsOfWork`: the sentence says what the person did, and not what a source says. The words of `workWords` then
    /// only say that something was there, so they are no new words.
    public static func check(_ sentence: String, items: [SourceItem], question: String,
                             calendar: Calendar = .autoupdatingCurrent, tellsOfWork: Bool = false,
                             workWords: Set<String> = workWords) -> Result? {
        items.isEmpty ? nil : check(sentence, record: Record(items, calendar: calendar), question: question,
                                     tellsOfWork: tellsOfWork, workWords: workWords)
    }

    public static func check(_ sentence: String, record: Record, question: String, tellsOfWork: Bool = false,
                             workWords: Set<String> = workWords) -> Result? {
        let translated = isTranslated(sentence, from: record)
        let said = Values(sentence, decimals: record.values.numbers)
        guard holds(record.values, said) else { return nil }
        let carried = record.carried
        let ofQuestion = Set(words(question).map { fold($0.text) }.flatMap(forms))
        // A word of the question in small letters is no name when it starts a sentence.
        let plainInQuestion = Set(words(question).filter { $0.text.first?.isUppercase != true }.map { fold($0.text) })

        var new: [Range<Int>] = []
        var content = 0
        var fromRecord = false
        for (position, word) in words(sentence).enumerated() {
            let folded = fold(word.text)
            if plain.contains(folded) || monthNumbers[folded] != nil || weekdayNumbers[folded] != nil
                || currencies[folded] != nil || word.text.count < 2 || tellsOfWork && workWords.contains(folded) { continue }
            let isName = word.text.first?.isUppercase == true && !(position == 0 && (translated || plainInQuestion.contains(folded)))
            let isRecorded = !forms(folded).isDisjoint(with: carried)
                || !isName && folded.count >= 5 && record.beginnings.contains(String(folded.prefix(5)))
            if isName, !isRecorded { return nil }
            content += 1
            if isRecorded {
                fromRecord = true
            } else if forms(folded).isDisjoint(with: ofQuestion) {
                new.append(word.range)
            }
        }
        // Something of the sentence has to come from the sources themselves.
        let checkedValue = !said.numbers.isEmpty || !said.amounts.isEmpty || !said.dates.isEmpty || !said.times.isEmpty
        guard fromRecord || checkedValue else { return nil }
        guard translated || new.count * 3 <= content else { return nil }
        var result = Result(newWords: translated ? [] : new, isTranslated: translated)
        // "Friday 25" says no month, and may be the day of a source all the same.
        if !said.dates.isSubset(of: record.named) || !said.days.isSubset(of: record.namedDays),
           !speaksToThePerson(sentence) {
            result.takesTheDayOfASource = true
            result.newWords += words(sentence).filter {
                monthNumbers[fold($0.text)] != nil || weekdayNumbers[fold($0.text)] != nil
            }.map(\.range)
        }
        return result
    }

    /// "You opened the ticket on Wednesday" is about the time of the source.
    private static func speaksToThePerson(_ sentence: String) -> Bool {
        words(sentence).contains { ["you", "jsi", "jste", "ses", "sis"].contains(fold($0.text)) }
    }

    /// For a heading of a day: a few words that name an activity, not a claim. Nil when it holds a number or a
    /// name that its items and `texts` (their text) do not hold. Else the words that they do not hold.
    public static func heading(_ text: String, items: [SourceItem], texts: [String] = [],
                               calendar: Calendar = .autoupdatingCurrent) -> [Range<Int>]? {
        let facts = ([facts(items)] + texts).joined(separator: "\n")
        let recorded = values(of: facts, items, calendar: calendar)
        guard holds(recorded, Values(text, decimals: recorded.numbers)) else { return nil }
        let known = words(facts).map { fold($0.text) }
        let carried = Set(known.flatMap(forms))
        let named = namesFound(in: text)
        var new: [Range<Int>] = []
        for (position, word) in words(text).enumerated() {
            let folded = fold(word.text)
            if plain.contains(folded) || monthNumbers[folded] != nil || weekdayNumbers[folded] != nil
                || currencies[folded] != nil || word.text.count < 2 { continue }
            // The first word has a capital whatever it is. It is a name when it looks like one.
            let isName = position == 0
                ? word.text.dropFirst().contains(where: \.isUppercase) || named.contains(folded)
                : word.text.first?.isUppercase == true
            let isRecorded = !forms(folded).isDisjoint(with: carried)
                || !isName && folded.count >= 5 && known.contains { $0.hasPrefix(folded.prefix(5)) }
            if isRecorded { continue }
            if isName { return nil }
            new.append(word.range)
        }
        return new
    }

    /// The words that the system's tagger takes for a person, a place or an organisation.
    private static func namesFound(in text: String) -> Set<String> {
        let tagger = NLTagger(tagSchemes: [.nameType])
        tagger.string = text
        var found = Set<String>()
        tagger.enumerateTags(in: text.startIndex..<text.endIndex, unit: .word, scheme: .nameType,
                             options: [.omitWhitespace, .omitPunctuation]) { tag, range in
            if tag == .personalName || tag == .placeName || tag == .organizationName {
                found.insert(fold(String(text[range])))
            }
            return true
        }
        return found
    }

    // MARK: - What the sources hold

    /// The names under which a source with a duration keeps its start and its end, in seconds since 2001, and the
    /// address as the app has it: a URL can spell it in another way.
    public static let startFact = "start", endFact = "end", addressFact = "address"

    private static func facts(_ items: [SourceItem]) -> String {
        items.map { item in
            [item.place, item.title, value(of: addressFact, in: item) ?? item.address?.absoluteString,
             item.text.isEmpty ? nil : item.text].compactMap { $0 }.joined(separator: "\n")
        }
        .joined(separator: "\n")
    }

    private static func value(of name: String, in item: SourceItem) -> String? {
        item.facts.first { $0.name == name }?.value
    }

    /// When it was there, and when it began and ended.
    private static func times(of item: SourceItem) -> [Date] {
        [item.time] + [startFact, endFact].compactMap { value(of: $0, in: item).flatMap(Double.init) }
            .map(Date.init(timeIntervalSinceReferenceDate:))
    }

    /// The day and the time of a source stand beside it, so they may be said. Its numbers are not amounts.
    private static func values(of facts: String, _ items: [SourceItem], calendar: Calendar) -> Values {
        adding(items, to: Values(facts), calendar: calendar)
    }

    private static func adding(_ items: [SourceItem], to written: Values, calendar: Calendar) -> Values {
        var recorded = written
        for item in items {
            for date in times(of: item) {
                let parts = calendar.dateComponents([.year, .month, .day, .weekday, .hour, .minute], from: date)
                recorded.dates.insert(Day(parts.day ?? 0, parts.month ?? 0))
                recorded.months.insert(parts.month ?? 0)
                recorded.weekdays.insert(((parts.weekday ?? 1) + 5) % 7)
                recorded.times.insert("\(parts.hour ?? 0):\(String(format: "%02d", parts.minute ?? 0))")
                recorded.numbers.insert(String(parts.year ?? 0))
            }
        }
        return recorded
    }

    private static func holds(_ recorded: Values, _ said: Values) -> Bool {
        said.times.isSubset(of: recorded.times)
            && said.dates.isSubset(of: recorded.dates)
            && said.months.isSubset(of: recorded.months.union(recorded.dates.map(\.month)))
            && said.weekdays.isSubset(of: recorded.weekdays)
            && said.amounts.isSubset(of: recorded.amounts)
            && said.numbers.allSatisfy { number in
                // "The 19th" of "19 November", and not "soup with 8" of a note from 8 November.
                recorded.numbers.contains(number) || said.days.contains(number) && recorded.dates.contains { String($0.day) == number }
                    // A phone number without the code of its country.
                    || number.count >= 9 && recorded.numbers.contains { $0.hasSuffix(number) }
            }
    }

    // MARK: - Words

    private static func fold(_ word: String) -> String { WordRules.fold(word) }

    private static func words(_ text: String) -> [(text: String, range: Range<Int>)] {
        var found: [(String, Range<Int>)] = []
        var word = "", start = 0, position = 0
        for character in text {
            if character.isLetter {
                if word.isEmpty { start = position }
                word.append(character)
            } else if !word.isEmpty {
                found.append((word, start..<position))
                word = ""
            }
            position += 1
        }
        if !word.isEmpty { found.append((word, start..<position)) }
        return found
    }

    /// "WaterSchedule" of a file is also the water and the schedule. Nothing for a word without a capital inside.
    private static func parts(_ word: String) -> [String] {
        var parts: [String] = [""]
        var last: Character?
        for character in word {
            if character.isUppercase, last?.isLowercase == true { parts.append("") }
            parts[parts.count - 1].append(character)
            last = character
        }
        return parts.count > 1 ? parts.filter { $0.count >= 3 } : []
    }

    /// Case endings of Czech and the plural of English, without accents.
    private static let endings = [
        "a", "u", "y", "e", "i", "o", "s", "ho", "mu", "em", "om", "ou", "ovi", "ovy", "ech", "um", "ami", "eho", "emu",
        "ym", "ych", "ymi", "ove", "ova", "iho", "imu",
    ]

    /// The word, and the word without each ending it could have. Two words are one when they share a form.
    private static func forms(_ word: String) -> Set<String> {
        Set([word] + endings.filter { word.hasSuffix($0) && word.count - $0.count >= 3 }
            .map { String(word.dropLast($0.count)) })
    }

    private static func language(_ text: String) -> NLLanguage? {
        let recognizer = NLLanguageRecognizer()
        recognizer.processString(text)
        guard let found = recognizer.dominantLanguage,
              recognizer.languageHypotheses(withMaximum: 1)[found] ?? 0 >= 0.9 else { return nil }
        return found
    }

    private static func isTranslated(_ sentence: String, from record: Record) -> Bool {
        guard let recorded = record.language, let said = language(sentence) else { return false }
        return said != recorded
    }

    /// The patterns are few and fixed, and making one costs more than using it on a sentence.
    private static let expressions = OSAllocatedUnfairLock(uncheckedState: [String: NSRegularExpression]())

    private static func expression(_ pattern: String) -> NSRegularExpression? {
        expressions.withLockUnchecked { made in
            if let one = made[pattern] { return one }
            let one = try? NSRegularExpression(pattern: pattern)
            made[pattern] = one
            return one
        }
    }

    /// Words that carry no claim of their own.
    private static let plain: Set<String> = Set("""
    a an and any are as at be been being but by can could did do does doing done for from had has have he her his i \
    if in into is it its may me my no not of on or our she so some than that the their them then there these they \
    this those to too up us was we were what when where which who whose will with would you your yours about after \
    again all also because before both each few more most other out over own same under until while said say says \
    shows shown showed states stated writes wrote according yes already only just still now here today yesterday \
    thousand thousands million total am pm \
    aby ale ani az byl byla byli bylo byt co ho jak jako je jeho jeji jejich jen jeste jsem jsi jsme jsou jste k kde \
    kdo kdy ktera ktere ktery ma mam na nad ne nebo nez o od po pod podle pro proto pred pri s se si ta tak take ten \
    tento toho tom tu u uz v ve vsak z za ze rika uvadi pise ano pouze celkem dnes vcera \
    prisel prisla prislo came arrived month week day year mesic mesice tyden den rok st nd rd th
    """.split(whereSeparator: \.isWhitespace).map(String.init))

    /// Words that say of a source only that it was there. None says that something was made, sent or decided.
    public static let workWords: Set<String> = Set("""
    use used uses using open opened opening view viewed viewing look looked looking read reading review reviewed \
    reviewing work worked working file files page pages website site window windows app application code document \
    include included includes including contain contained contains containing detail details detailing information \
    related regarding such like various several
    """.split(whereSeparator: \.isWhitespace).map(String.init))

    // MARK: - Numbers, amounts, dates and times

    fileprivate struct Day: Hashable {
        let day: Int, month: Int
        init(_ day: Int, _ month: Int) { (self.day, self.month) = (day, month) }
    }

    fileprivate struct Amount: Hashable { let value: String, currency: String }

    private static let monthNumbers: [String: Int] = {
        let names = [
            "january jan leden ledna lednu", "february feb unor unora unoru", "march brezen brezna breznu",
            "april apr duben dubna dubnu", "kveten kvetna kvetnu", "june jun cerven cervna cervnu",
            "july jul cervenec cervence cervenci", "august aug srpen srpna srpnu", "september sep sept zari",
            "october oct rijen rijna rijnu", "november nov listopad listopadu",
            "december dec prosinec prosince prosinci",
        ]
        var numbers = ["may": 5]
        for (index, forms) in names.enumerated() {
            for form in forms.split(separator: " ") { numbers[String(form)] = index + 1 }
        }
        return numbers
    }()

    private static let weekdayNumbers: [String: Int] = {
        let names = [
            "monday pondeli pondelka", "tuesday utery uterka", "wednesday streda stredu stredy",
            "thursday ctvrtek ctvrtka ctvrtku", "friday patek patku", "saturday sobota sobotu soboty",
            "sunday nedele nedeli",
        ]
        var numbers: [String: Int] = [:]
        for (index, forms) in names.enumerated() {
            for form in forms.split(separator: " ") { numbers[String(form)] = index }
        }
        return numbers
    }()

    private static let currencies: [String: String] = [
        "kc": "czk", "czk": "czk", "koruna": "czk", "koruny": "czk", "korun": "czk", "crown": "czk", "crowns": "czk",
        "czech": "czk", "eur": "eur", "euro": "eur", "euros": "eur", "€": "eur", "usd": "usd", "$": "usd",
        "dollar": "usd", "dollars": "usd", "gbp": "gbp", "£": "gbp",
    ]

    fileprivate struct Values {
        var numbers: Set<String> = []
        var amounts: Set<Amount> = []
        var dates: Set<Day> = []
        /// Named without a day.
        var months: Set<Int> = []
        var weekdays: Set<Int> = []
        var times: Set<String> = []
        /// Numbers that are written as a day of a month: "the 19th", "Thursday 19", "do 27.".
        var days: Set<String> = []

        /// `decimals` are the numbers of the sources: "version 2.4." is that version, not the second of April.
        init(_ text: String, decimals: Set<String> = []) {
            var rest = WordRules.fold(text)
            /// Takes every match out, so that its digits are not read again as something else.
            func take(_ pattern: String, _ use: ([String]) -> Bool) {
                guard let expression = SentenceCheck.expression(pattern) else { return }
                let all = expression.matches(in: rest, range: NSRange(rest.startIndex..., in: rest))
                for match in all.reversed() {
                    let groups = (0..<match.numberOfRanges).map {
                        Range(match.range(at: $0), in: rest).map { String(rest[$0]) } ?? ""
                    }
                    if use(groups), let range = Range(match.range, in: rest) { rest.replaceSubrange(range, with: " ") }
                }
            }
            func date(_ day: String, _ month: Int) -> Bool {
                guard let day = Int(day), (1...31).contains(day), (1...12).contains(month) else { return false }
                dates.insert(Day(day, month))
                return true
            }
            let month = "(" + SentenceCheck.monthNumbers.keys.sorted { $0.count > $1.count }.joined(separator: "|") + ")\\b"
            take(#"\b(\d{1,2}):(\d{2})(?::\d{2})?\b"#) { times.insert("\(Int($0[1]) ?? 0):\($0[2])"); return true }
            take(#"\b\d{4}-(\d{2})-(\d{2})"#) { date($0[2], Int($0[1]) ?? 0) }
            take(#"\b(\d{1,2})(?:st|nd|rd|th|\.)?\s*(?:of\s+)?"# + month + #"(?:,?\s+(?:19|20)\d\d)?"#) {
                date($0[1], SentenceCheck.monthNumbers[$0[2]] ?? 0)
            }
            take(#"\b"# + month + #"\s+(\d{1,2})(?:st|nd|rd|th)?(?![\d.,]\d)(?!\d)(?:,?\s+(?:19|20)\d\d)?"#) {
                date($0[2], SentenceCheck.monthNumbers[$0[1]] ?? 0)
            }
            take(#"(?<![\d.])(\d{1,2})\.(\s?)(\d{1,2})\.(\s?(?:19|20)\d\d)?(?!\d)"#) {
                if $0[2].isEmpty, $0[4].isEmpty, decimals.contains("\($0[1]).\($0[3])") { return false }
                return date($0[1], Int($0[3]) ?? 0)
            }
            let weekday = SentenceCheck.weekdayNumbers.keys.joined(separator: "|") + "|mon|tue|wed|thu|fri|sat|sun|po|ut|st|ct|pa|so|ne"
            for pattern in [#"\b(\d{1,2})(?:st|nd|rd|th)\b"#, #"\b(?:the|day|"# + weekday + #")\.?,?\s+(\d{1,2})\b"#, #"\b(\d{1,2})\.(?=\s+\p{Ll}|,)"#,
                            // "splatná do 27." at the end of a sentence: only after a word that says a day follows.
                            #"\b(?:do|od|dne)\s+(\d{1,2})\.(?!\d)"#] {
                // "08th" and the number 8 of a date are one day.
                take(pattern) { days.insert(Int($0[1]).map(String.init) ?? $0[1]); return false }
            }
            // Thousands in groups of three, then maybe decimals; else digits with maybe points between them.
            let number = #"(\d{1,3}(?:[ \x{00a0}\x{202f},.]\d{3}(?!\d))+(?:[.,]\d{1,2}(?!\d))?|\d+(?:[.,]\d+)*)"#
            let multiplier = #"(?:[ \x{00a0}]*(thousand|tisic\w*|tis\.|million\w*|milion\w*))?"#
            let currency = #"(kc|czk|koruna|koruny|korun|czech koruna|czech crowns|crowns?|euros?|eur|€|usd|\$|dollars?|gbp|£)(?![a-z])"#
            let pattern = #"(?:(czk|kc|eur|€|usd|\$|gbp|£)[ \x{00a0}]?)?"# + number + multiplier
                + #"(?:,-)?(?:[ \x{00a0}]*"# + currency + ")?"
            take(pattern) { groups in
                var value = Self.value(groups[2])
                if !groups[3].isEmpty, let amount = Decimal(string: value) {
                    value = "\(amount * (groups[3].hasPrefix("t") ? 1_000 : 1_000_000))"
                }
                let named = groups[4].isEmpty ? groups[1] : String(groups[4].split(separator: " ").first ?? "")
                if let currency = SentenceCheck.currencies[named] {
                    amounts.insert(Amount(value: value, currency: currency))
                }
                numbers.insert(value)
                return true
            }
            for word in SentenceCheck.words(text) {
                let folded = WordRules.fold(word.text)
                // "may" and "march" are also verbs: as a month they are written with a capital.
                if let month = SentenceCheck.monthNumbers[folded],
                   !["may", "march"].contains(folded) || word.text.first?.isUppercase == true {
                    if rest.contains(folded) { months.insert(month) }
                }
                if let weekday = SentenceCheck.weekdayNumbers[folded] { weekdays.insert(weekday) }
            }
        }

        mutating func add(_ other: Values) {
            numbers.formUnion(other.numbers)
            amounts.formUnion(other.amounts)
            dates.formUnion(other.dates)
            months.formUnion(other.months)
            weekdays.formUnion(other.weekdays)
            days.formUnion(other.days)
            times.formUnion(other.times)
        }

        /// "4 200", "4,200" and "4.200" are 4200; "2 340,50" is 2340.5.
        private static func value(_ text: String) -> String {
            var text = text.replacingOccurrences(of: #"(?<=\d)[ \x{00a0}\x{202f},.](?=\d{3}(?!\d))"#, with: "",
                                                 options: .regularExpression)
            text = text.replacingOccurrences(of: ",", with: ".")
            if text.filter({ $0 == "." }).count == 1 {
                while text.hasSuffix("0") { text.removeLast() }
                if text.hasSuffix(".") { text.removeLast() }
            }
            while text.hasPrefix("0"), text.count > 1, !text.hasPrefix("0.") { text.removeFirst() }
            return text
        }
    }
}
