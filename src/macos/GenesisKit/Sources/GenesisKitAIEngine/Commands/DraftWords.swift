// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/DraftWords.swift at 2027-01-02T02:56:57+01:00 at commit hash 45d6f8b1210f89907a29fdd771a34c03596e70bb
import Foundation
import GenesisKitAIBorder

/// A request for a draft, read by code from the words of the person in English or Czech. A question about the past,
/// such as "did I mail alice?", is never one.
public enum DraftWords {
    private static let politeness = #"^\s*(?:(?:please|pls|can you|could you|would you|hey|ok|okay|prosím|prosim|můžeš|muzes)[\s,]+)*"#
    private static let tone = #"(?:(?:new|short|quick|brief|polite|friendly|nice|formal|thank[\s-]you|follow[\s-]?up)\s+){0,3}"#
    private static let mail = #"(?:(?:draft|write|compose|send|prepare)\s+(?:me\s+)?(?:an?\s+)?"# + tone + #"(?:e-?mail|mail)\b|(?:e-?mail|mail)\s+(?=[^\s]+@)|(?:napiš|napis|pošli|posli|připrav|priprav)\s+(?:mi\s+)?(?:e-?mail|mail)\b)"#
    private static let reply = #"(?:(?:draft|write|compose|send|prepare)\s+(?:me\s+)?(?:an?\s+)?"# + tone
        + #"(?:reply|answer|response)(?=\s+to\s)|reply(?=\s+to\s)|(?:napiš|napis|připrav|priprav)\s+(?:mi\s+)?(?:odpověď|odpoved)\b)"#
    private static let replies: Set<String> = ["reply", "answer", "response", "odpověď", "odpoved"]
    private static let reminder = #"(?:remind\s+me\s+(?=to\b|at\b|on\b|in\b|tomorrow\b|tonight\b|today\b)|(?:create|add|set|make)\s+(?:me\s+)?(?:an?\s+)?reminder\b|(?:připomeň|pripomen)\s+mi\s+(?!co\b|kde\b|jak\b|kdo\b|kdy\b))"#
    private static let event = #"(?:(?:create|add|schedule|make|put)\s+(?:me\s+)?(?:an?\s+)?(?:new\s+)?(?:calendar\s+)?(?<noun>event|meeting|appointment|call)\b|(?:naplánuj|naplanuj|přidej|pridej|vytvoř|vytvor)\s+(?:mi\s+)?(?<czech>událost|udalost|schůzku|schuzku)\b)"#

    public static func kind(of text: String) -> Draft.Kind? { lead(text)?.kind }

    private static func lead(_ text: String) -> (kind: Draft.Kind, noun: String, rest: String)? {
        guard text.count <= 2_000 else { return nil }
        let skipped = text.range(of: politeness, options: [.regularExpression, .caseInsensitive])?.upperBound ?? text.startIndex
        let from = String(text[skipped...])
        for (pattern, kind) in [(mail, Draft.Kind.mail), (reply, .mail), (reminder, .reminder), (event, .event)] {
            guard let range = from.range(of: "^" + pattern, options: [.regularExpression, .caseInsensitive]) else { continue }
            let noun = (from[range].split(whereSeparator: \.isWhitespace).last.map { String($0) } ?? "").lowercased()
            let rest = String(from[range.upperBound...])
            if pattern == reply, !isToAPerson(rest) { return nil }
            return (kind, noun, rest)
        }
        return nil
    }

    /// "Write a reply to Jonah" is a mail. One to a pull request, to a question or in Slack is none.
    private static func isToAPerson(_ rest: String) -> Bool {
        let words = rest.split(whereSeparator: \.isWhitespace).map(String.init)
        guard let first = words.first(where: { !["to", "the"].contains($0.lowercased()) }) else { return false }
        let elsewhere: Set<String> = ["slack", "teams", "whatsapp", "telegram", "signal", "discord", "messenger", "github", "gitlab", "linkedin"]
        let things: Set<String> = ["pr", "mr", "issue", "ticket", "question", "review", "comment"]
        func plain(_ word: String) -> String { word.lowercased().trimmingCharacters(in: .punctuationCharacters) }
        return (first.first?.isUppercase == true || first.contains("@")) && !things.contains(plain(first))
            && !words.contains { elsewhere.contains(plain($0)) }
    }

    /// To whom a mail goes, as typed, and whether it answers one. Nil when no mail was asked for.
    public static func mail(in text: String) -> (name: String, isReply: Bool)? {
        guard let (kind, noun, rest) = lead(text), kind == .mail else { return nil }
        return (split(rest, without: MailAddress.found(in: text)).name, replies.contains(noun))
    }

    /// The fields that the words hold. The time is read later, with a clock.
    public static func read(_ text: String) -> Draft? {
        guard let (kind, noun, rest) = lead(text) else { return nil }
        var draft = Draft(kind: kind)
        switch kind {
        case .mail: readMail(rest, of: text, into: &draft)
        case .reminder:
            draft.subject = clean(cut(rest, #"^\s*(?:to|that|about|for|:)\b"#))
        case .event:
            let named = clean(cut(rest, #"^\s*(?:called|named|for|about|:)"#))
            let isMet = ["meeting", "appointment", "call", "schůzku", "schuzku"].contains(noun)
            if named.isEmpty { draft.subject = noun.capitalizedFirst }
            else if isMet, named.lowercased().hasPrefix("with ") || named.lowercased().hasPrefix("s ") {
                draft.subject = noun.capitalizedFirst + " " + named
            } else {
                draft.subject = named
            }
        }
        return draft
    }

    private static func readMail(_ rest: String, of text: String, into draft: inout Draft) {
        let addresses = MailAddress.found(in: text)
        draft.to = addresses.joined(separator: ", ")
        let (name, tail) = split(rest, without: addresses)
        if addresses.isEmpty, !name.isEmpty {
            draft.notes.append(String(localized: "No address of \(name) was typed. Put it in the first field."))
        }
        guard var tail else { return }
        if let range = tail.range(of: #"^\s*(?:about|regarding|re:|ohledně|ohledne|o)\s+"#, options: [.regularExpression, .caseInsensitive]) {
            tail.removeSubrange(range)
            let end = tail.range(of: #":\s|\s(?:saying|that says|and say)\s"#, options: [.regularExpression, .caseInsensitive])
            // "About the beta feedback" is the subject "Beta feedback".
            draft.subject = cut(clean(String(tail[..<(end?.lowerBound ?? tail.endIndex)])), #"^the\s+"#).capitalizedFirst
            tail = end.map { String(tail[$0.lowerBound...]) } ?? ""
        }
        // "That I will send the photos on Monday" is what to write. "That explains the quiet hours" says only what it is about.
        if let range = tail.range(of: #"^\s*that\s+(?=(?:i|we|you|he|she|it|they|there|this|the|my|our|your)\b|i['’])"#, options: [.regularExpression, .caseInsensitive]) {
            let said = String(tail[range.upperBound...]).trimmingCharacters(in: .whitespaces).capitalizedFirst
            draft.body = greeting(name) + "\n\n" + said + (said.last?.isPunctuation == true ? "" : ".")
        } else if tail.range(of: #"^\s*that\s+(?!says\b)"#, options: [.regularExpression, .caseInsensitive]) == nil {
            draft.body = cut(tail, #"^\s*(?::|saying|that says|and say|že|ze)\s*"#).trimmingCharacters(in: .whitespaces)
        }
    }

    /// "Hi Jonah," for a name as it was typed, and "Hello," for a company, a role or an address.
    public static func greeting(_ name: String) -> String {
        let parts = name.split(separator: " ").map(String.init)
        let companies: Set<String> = ["print", "co", "inc", "ltd", "gmbh", "market", "makers", "library", "bank", "team", "support", "studio", "shop", "group", "rail"]
        guard (1...2).contains(parts.count), parts.allSatisfy({ $0.first?.isUppercase == true && $0.allSatisfy { $0.isLetter || "-'’".contains($0) } }),
              !parts.contains(where: { companies.contains($0.lowercased()) }) else { return "Hello," }
        return "Hi \(parts[0]),"
    }

    /// Whether most of a sentence stands word for word in the text of the windows. There it is mostly what somebody else wrote.
    private static func isTaken(_ sentence: String, from material: [String]) -> Bool {
        let words = LookWords.folded(sentence)
        guard words.count > 3 else { return false }
        var longest = 0
        for start in material.indices where words.contains(material[start]) {
            for (place, word) in words.enumerated() where word == material[start] {
                var length = 1
                while place + length < words.count, start + length < material.count, words[place + length] == material[start + length] { length += 1 }
                longest = max(longest, length)
            }
        }
        return Double(longest) >= Double(words.count) * 0.7
    }

    /// Whether enough of a sentence comes from the windows. "The data shows no change" and "let's keep moving forward" are
    /// made up. Thanks need no proof.
    private static func isBased(_ sentence: String, on material: Set<String>) -> Bool {
        let words = LookWords.folded(sentence)
        if ["thank", "thanks"].contains(words.first ?? "") { return true }
        let telling = words.filter { $0.count > 3 && !WordRules.questionWords.contains($0) && !LookWords.plain.contains($0) }.map { WordRules.beginning(of: $0) }
        return telling.count { material.contains($0) } * 3 >= max(telling.count, 1)
    }

    /// What a model wrote, as the sentences of a mail: no greeting, no subject, no gap to fill, no name at the end, nothing
    /// about how it knows it, and no sentence of somebody else. `isOld`: the sources are of another day, so their "today" is not
    /// that of the mail. Empty when too little is left.
    public static func sentences(of raw: String, beside found: String, isOld: Bool = false) -> String {
        let material = LookWords.folded(found)
        let stems = Set(material.map { WordRules.beginning(of: $0) })
        var lines = raw.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty && !$0.contains(#/\[[^\]]+\]/#) && !$0.contains(#/^(?:subject|to|from):/#.ignoresCase()) }
        if let first = lines.first, let match = first.firstMatch(of: #/^(?:(?:hi|hello|hey|dear)\b[^,!.]{0,40}|\p{Lu}[\p{L}-]{1,20}(?:\s\p{Lu}[\p{L}-]{1,20})?)[,!]\s*/#.ignoresCase()) {
            let rest = String(first[match.range.upperBound...])
            lines[0] = rest.capitalizedFirst
        }
        if let end = lines.lastIndex(where: { $0.contains(#/^(?:best|kind|warm|many|thanks|cheers|regards|sincerely|yours|all the best|see you)[^.!?]{0,20},?$/#.ignoresCase()) }), end > 0 {
            lines = Array(lines[..<end])
        }
        var kept: [String] = []
        for line in lines {
            var sentences: [String] = []
            line.enumerateSubstrings(in: line.startIndex..., options: .bySentences) { sentence, _, _, _ in if let sentence { sentences.append(sentence) } }
            let right = sentences.filter { !$0.contains(#/\bI(?:['’]ve|\s+have|\s+also|\s+just|\s+can)*\s+(?:saw|see|seen|notice|noticed|found|read|looked|reviewed|know|kept)\b|\b(?:the|my|your|these) notes\b|\bthe screen\b/#.ignoresCase()) && !isTaken($0, from: material) && isBased($0, on: stems)
                && !(isOld && $0.contains(#/\b(?:today|tonight|tomorrow|yesterday|this (?:morning|afternoon|evening))\b/#.ignoresCase())) }
            let text = right.joined().trimmingCharacters(in: .whitespaces)
            if text.contains(where: \.isLetter) { kept.append(text) }
        }
        // A long dash between words is how a model writes, and seldom how a person does.
        let text = kept.joined(separator: "\n\n").replacing(#/(?<before>\p{L})(?:\s*—\s*|\s+–\s+)(?=\p{L})/#) { $0.output.before + ", " }.capitalizedFirst
        return text.split(whereSeparator: \.isWhitespace).count < 5 ? "" : text
    }

    /// The name that a mail goes to, and what is said after it. Nil when nothing is.
    private static func split(_ rest: String, without addresses: [String]) -> (name: String, tail: String?) {
        var left = rest
        for address in addresses { left = left.replacingOccurrences(of: address, with: "") }
        left = cut(left, #"^\s*(?:(?:to|for|pro)\b)?(?:[\s,;]*(?:and\b)?)*"#)
        let marks = #"(?:^|\s)(?:about|regarding|re:|saying|that|and say|ohledně|ohledne)\s|:\s|\s(?:o|že|ze)\s"#
        let first = left.range(of: marks, options: [.regularExpression, .caseInsensitive])
        // "To Jonah's mail" goes to Jonah.
        let name = clean(String(left[..<(first?.lowerBound ?? left.endIndex)]))
            .replacingOccurrences(of: #"['’]s?(?:\s+(?:last\s+)?(?:e-?mail|mail|message|question))?$"#, with: "", options: [.regularExpression, .caseInsensitive])
        return (name, first.map { String(left[$0.lowerBound...]) })
    }

    private static func cut(_ text: String, _ pattern: String) -> String {
        guard let range = text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) else { return text }
        return String(text[range.upperBound...])
    }

    private static func clean(_ text: String) -> String {
        text.trimmingCharacters(in: CharacterSet(charactersIn: " ,.;:!?\"“”"))
    }

    // MARK: - The time

    private static let weekdays: [String: Int] = [
        "sunday": 1, "monday": 2, "tuesday": 3, "wednesday": 4, "thursday": 5, "friday": 6, "saturday": 7,
        "neděli": 1, "pondělí": 2, "úterý": 3, "středu": 4, "čtvrtek": 5, "pátek": 6, "sobotu": 7,
    ]

    /// When the words mean, counted from `now`, and the pieces of them that say it. Nil when they name no time.
    public static func time(in text: String, now: Date, calendar: Calendar) -> (date: Date, said: [String])? {
        var said: [String] = []
        func match(_ pattern: String) -> [String]? {
            guard let found = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive)
                .firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) else { return nil }
            said.append((text as NSString).substring(with: found.range))
            return (0..<found.numberOfRanges).map {
                found.range(at: $0).location == NSNotFound ? "" : (text as NSString).substring(with: found.range(at: $0))
            }
        }
        if let found = match(#"\b(?:in|za)\s+(\d{1,3})\s+(minutes?|mins?|minut\w*|hours?|hrs?|hodin\w*|days?|dny|dní|dni)\b"#),
           let amount = Int(found[1]) {
            let unit = found[2].lowercased()
            let component: Calendar.Component = unit.hasPrefix("m") ? .minute : unit.hasPrefix("h") ? .hour : .day
            return calendar.date(byAdding: component, value: amount, to: now).map { ($0, said) }
        }
        var day: Date?
        let today = calendar.startOfDay(for: now)
        if let found = match(#"(?<![\p{L}])(?:on\s+|next\s+|this\s+|v\s+|ve\s+)?(today|tonight|tomorrow|dnes|zítra|zitra|monday|tuesday|wednesday|thursday|friday|saturday|sunday|neděli|pondělí|úterý|středu|čtvrtek|pátek|sobotu)(?![\p{L}])"#) {
            let name = found[1].lowercased()
            if let weekday = weekdays[name] {
                let days = (weekday - calendar.component(.weekday, from: now) + 7) % 7
                day = calendar.date(byAdding: .day, value: days == 0 ? 7 : days, to: today)
            } else {
                day = ["tomorrow", "zítra", "zitra"].contains(name) ? calendar.date(byAdding: .day, value: 1, to: today) : today
            }
        }
        var clock: (hour: Int, minute: Int)?
        if let found = match(#"(?<![\p{L}])(?:at|@|v|ve|by)\s+(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?(?![\p{L}\d])"#)
            ?? match(#"(?<![\d])(\d{1,2}):(\d{2})\s*(am|pm)?(?![\p{L}\d])"#) {
            var hour = Int(found[1]) ?? 99
            let half = found[3].lowercased()
            if half == "pm", hour < 12 { hour += 12 } else if half == "am", hour == 12 { hour = 0 }
            // "At 3" is in the afternoon.
            else if half.isEmpty, (1...6).contains(hour) { hour += 12 }
            let minute = Int(found[2]) ?? 0
            if hour < 24, minute < 60 { clock = (hour, minute) }
        } else if match(#"(?<![\p{L}])(?:at\s+)?noon(?![\p{L}])"#) != nil {
            clock = (12, 0)
        }
        guard day != nil || clock != nil else { return nil }
        let start = day ?? today
        guard var date = calendar.date(bySettingHour: clock?.hour ?? 9, minute: clock?.minute ?? 0, second: 0, of: start)
        else { return nil }
        if day == nil, date <= now { date = calendar.date(byAdding: .day, value: 1, to: date) ?? date }
        return (date, said)
    }

    /// The words of the time taken out of a field.
    public static func without(_ said: [String], in text: String) -> String {
        var text = text
        for piece in said { text = text.replacingOccurrences(of: piece, with: "", options: .caseInsensitive) }
        text = text.replacingOccurrences(of: #"\s{2,}"#, with: " ", options: .regularExpression)
        text = text.replacingOccurrences(of: #"\s+(?:on|at|by|v|ve)\s*$"#, with: "", options: [.regularExpression, .caseInsensitive])
        return clean(text)
    }
}

private extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}

extension DateFormatter {
    /// A format that a model or code reads back, the same in every language of the Mac.
    public static func fixed(_ format: String, _ calendar: Calendar) -> DateFormatter {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = format
        return formatter
    }
}
