// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/DraftCommands.swift at 2027-01-02T02:58:53+01:00 at commit hash 67987bd0001b972292c53a1e01119d1a3ecb638b
import Foundation

// What a draft of a mail, an event or a reminder still needs. A card and a key read it, so it stands beside the draft.

/// An address of a mail. Only a plain one is taken: a name in front, a line break or a sign of a header is refused.
public enum MailAddress {
    static let pattern = #"[A-Za-z0-9._+'-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+"#

    public static func isPlain(_ text: String) -> Bool {
        guard text.utf8.count <= 254, let range = text.range(of: pattern, options: .regularExpression) else { return false }
        return range == text.startIndex..<text.endIndex && !text.hasPrefix("-")
    }

    /// The addresses of a field. Empty text is an empty list. Nil when any part is not a plain address.
    public static func list(_ text: String) -> [String]? {
        guard !text.unicodeScalars.contains(where: CharacterSet.controlCharacters.union(.newlines).contains) else { return nil }
        let parts = text.split { $0 == "," || $0 == ";" }.map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        return parts.allSatisfy(isPlain) ? parts : nil
    }

    /// "Lena Ortizlena@example.com": a window without a space before the address. Its first letters are the name beside it.
    /// `before` is what stands in front of it, and `names` who is meant.
    public static func parted(_ address: String, after before: String, names: [String] = []) -> String {
        guard address.first?.isUppercase == true else { return address }
        for name in names where name.count > 2 && address.hasPrefix(name) && address.dropFirst(name.count).first?.isLowercase == true {
            return String(address.dropFirst(name.count))
        }
        let own = address.prefix { $0 != "@" }
        for word in before.split(whereSeparator: { !$0.isLetter }).suffix(3) where word.count > 2 && word.first?.isUppercase == true {
            if let place = own.range(of: word.lowercased()), own.distance(from: own.startIndex, to: place.lowerBound) > 2, own[..<place.lowerBound].allSatisfy(\.isLetter) {
                return String(address[place.lowerBound...])
            }
        }
        return address
    }

    /// The addresses that stand in a text, in their order.
    public static func found(in text: String) -> [String] {
        var found: [String] = []
        var rest = text[...]
        while let range = rest.range(of: pattern, options: .regularExpression) {
            let address = String(rest[range])
            if !found.contains(where: { $0.caseInsensitiveCompare(address) == .orderedSame }) { found.append(address) }
            rest = rest[range.upperBound...]
        }
        return found
    }
}
extension Draft {
    /// The addresses of the field. Nil when the field holds anything else, such as a line break or a second header.
    public var recipients: [String]? { MailAddress.list(to) }

    /// What the card says about each address of the field that was read from a source.
    public var readWarnings: [String] {
        (recipients ?? []).compactMap { address in
            readFrom[address.lowercased()].map { String(localized: "\(address) was not typed by you. \($0)") }
        }
    }

    /// Why it cannot be opened yet, in a sentence for the person.
    public var problem: String? {
        switch kind {
        case .mail:
            recipients == nil ? String(localized: "An address is not right. Give one, or several with commas between them.") : nil
        case .event:
            start == nil ? String(localized: "An event needs a time.") : nil
        case .reminder:
            Draft.oneLine(subject).isEmpty ? String(localized: "A reminder needs a name.") : nil
        }
    }
}
