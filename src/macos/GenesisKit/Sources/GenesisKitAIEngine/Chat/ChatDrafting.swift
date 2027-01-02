// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/ChatDrafting.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import GenesisKitAIBorder
import Foundation

/// The fields of a draft. A model proposes the words. Code reads the time and takes only addresses that exist: what the
/// person typed, or what stands on a source that the model was given, and then the card says so.
extension ChatEngine {
    /// The address of a person that was chosen with "@" goes into the field of a mail or an event. Code does it after
    /// the model wrote what it wrote, so no address is ever sent to one.
    func addressed(_ draft: Draft, _ attachments: [ChatAttachment]) -> Draft {
        let contacts = attachments.compactMap(setup.contact).filter { $0.address != nil }
        guard draft.kind != .reminder, !contacts.isEmpty else { return draft }
        var draft = draft
        var parts = draft.to.split { $0 == "," || $0 == ";" }.map { $0.trimmingCharacters(in: .whitespaces) }
        if parts.isEmpty {
            // "Write a mail to Priya": the words hold no address, so each person that was chosen is meant.
            parts = contacts.compactMap(\.address)
        } else {
            parts = parts.map { part in
                let wanted = WordRules.fold(part)
                return contacts.first {
                    let name = WordRules.fold($0.name)
                    return name == wanted || name.split(separator: " ").first.map(String.init) == wanted
                }?.address ?? part
            }
        }
        var seen = Set<String>()
        draft.to = parts.filter { seen.insert($0.lowercased()).inserted }.joined(separator: ", ")
        if MailAddress.list(draft.to) != nil {
            // "No address was found" is not true any more.
            draft.notes.removeAll { $0.hasPrefix(String(localized: "No address of ")) }
        }
        return draft
    }

    /// What the card of a draft says: a time that the app chose, when none was named.
    func timed(_ draft: Draft, question: String, proposed: Date? = nil) -> Draft {
        var draft = draft
        guard draft.kind != .mail else { return draft }
        if let found = DraftWords.time(in: question, now: setup.now(), calendar: setup.calendar) {
            draft.start = found.date
            draft.subject = DraftWords.without(found.said, in: draft.subject)
        } else if let proposed {
            draft.start = proposed
            draft.notes.append(String(localized: "The model chose this time. Check it."))
        } else if draft.kind == .event {
            let hour = setup.calendar.dateInterval(of: .hour, for: setup.now())
            draft.start = hour?.end
            draft.notes.append(String(localized: "No time was named, so this is the next hour. Change it."))
        }
        return draft
    }

    /// Nil when the field of the addresses is not one, such as a line break with a second header.
    func draft(_ call: ToolCall, kind: Draft.Kind, _ doing: Doing) async -> (draft: Draft, source: SourceRef?, number: Int?)? {
        func field(_ name: String, most: Int) -> String {
            let text = call.arguments[name]?.stringValue ?? ""
            let kept = text.replacingOccurrences(of: "\r\n", with: "\n").unicodeScalars.filter {
                $0 == "\n" || $0 == "\t" || !CharacterSet.controlCharacters.contains($0)
            }
            return String(String.UnicodeScalarView(kept).prefix(most))
        }
        var draft = Draft(kind: kind, subject: Draft.oneLine(field("subject", most: 300)), body: field("body", most: 5_000),
                          place: Draft.oneLine(field("place", most: 200)))
        let to = call.arguments["to"]?.stringValue ?? ""
        guard !to.unicodeScalars.contains(where: CharacterSet.controlCharacters.union(.newlines).contains),
              to.range(of: #"(?i)\b(?:to|cc|bcc|subject|body):|[?&]"#, options: .regularExpression) == nil else { return nil }
        var source: SourceRef?
        var number: Int?
        if kind == .mail, !to.isEmpty {
            let typed = ([doing.asking.question] + doing.asking.before.filter { $0.role == .person }.map(\.text))
                .flatMap(MailAddress.found).map { $0.lowercased() }
            var taken: [String] = []
            var left: [String] = []
            for address in MailAddress.found(in: to) {
                if typed.contains(address.lowercased()) {
                    taken.append(address)
                } else if let read = await reading?.seen(self, address, doing) {
                    taken.append(address)
                    draft.readFrom[address.lowercased()] = read.words
                    source = source ?? read.source
                    number = number ?? read.number
                } else {
                    left.append(address)
                }
            }
            draft.to = taken.joined(separator: ", ")
            if !left.isEmpty {
                draft.notes.append(sentences.leftOutAddresses(left.joined(separator: ", ")))
            } else if taken.isEmpty {
                draft.notes.append(String(localized: "No address of \(Draft.oneLine(String(to.prefix(80)))) was found. Put it in the first field."))
            }
        }
        if let length = call.arguments["minutes"].flatMap({ $0.intValue ?? $0.stringValue.flatMap(Int.init) }),
           (1...1_440).contains(length) {
            draft.minutes = length
        }
        let at = call.arguments["at"]?.stringValue ?? ""
        let proposed = ["yyyy-MM-dd'T'HH:mm", "yyyy-MM-dd HH:mm"].lazy
            .compactMap { DateFormatter.fixed($0, self.setup.calendar).date(from: at) }.first
        return (timed(draft, question: doing.asking.question, proposed: proposed), source, number)
    }
}
