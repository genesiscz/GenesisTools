// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/AssistantWords.swift at 2027-01-02T02:58:53+01:00 at commit hash 67987bd0001b972292c53a1e01119d1a3ecb638b
//
//  AssistantWords.swift
//
//  The words of the assistant that are another in each app.
//

import Foundation
import GenesisKitAIBorder

/// The words about what an app keeps. Only these differ from app to app. An app starts from `standard`.
nonisolated public struct AssistantWords: Sendable {
    /// Under a source, such as "Notes, 10:42".
    public var sourceLabel: @Sendable (ChatSource) -> String
    public var sourcesCount: @Sendable (Int) -> String
    /// The chip of a source that the person attached: its time and its place.
    public var sourceChip: @Sendable (Date, String?) -> String
    /// What was sent for an answer. Nil when nothing was. Whether the text stayed on this Mac is another question, because a
    /// program on this Mac can send it on: the line under the answer decides that by the destination.
    public var sentLine: @Sendable (ChatSent?, ChatDestination) -> String?
    public var emptyTitle: String
    public var emptyWords: String
    /// What a press on a source without a title does.
    public var openSource = String(localized: "Show this source")
    /// What typing does in the list of Command-K. An app with other kinds says them.
    public var paletteHint = String(localized: "Search actions, times, chats, projects and calls")
    /// The link under a step that shows the sources that the step does not show yet.
    public var moreSources: @Sendable (Int) -> String = { String(localized: "Show \($0) more sources") }
    /// The message of the question whether a chat is deleted.
    public var chatGoes: @Sendable (String) -> String = { String(localized: "“\($0)” goes away.") }
    /// Under an answer that a model did not get all of: what was left out.
    public var leftOut: @Sendable ([String]) -> String = { String(localized: "Left out for this model: \($0.joined(separator: ", "))") }
    /// The head of the sources when the answer has no number, as the answers of a small model. Nil: "Sources".
    public var sourcesWithoutNumbers: String?
    /// The link beside it, which opens where that can be changed. Nil: the app has no such place, and no link stands.
    public var leftOutChange: String? = String(localized: "Change")
    /// Under a pointer on the link beside it.
    public var leftOutHelp = String(localized: "Open the list of what is left out")
    /// Beside an answer while it is compared with its sources.
    public var checking = String(localized: "Checking the sentences against the sources…")
    /// Under a pointer on a sentence that its sources do not carry.
    public var notFound = String(localized: "Not found in the sources. Check it.")
    /// Under an answer that has such sentences.
    public var dottedNotFound = String(localized: "Underlined: not found in the sources. Check it.")
    /// Before the first words of an answer, while nothing else says what happens.
    public var lookingThrough = String(localized: "Looking through your things")
    /// Under the list of the commands.
    public var commandsPromise = String(localized: "The chat does only what you ask for.")
    /// On the box of a row of a card, while it is ticked and while it is not.
    public var leaveOut = String(localized: "Leave this one out")
    public var takeToo = String(localized: "Take this one too")
    /// Under a thing on a card: when it was read, and where.
    public var seen: @Sendable (_ day: String, _ place: String?) -> String = { day, place in
        place.map { String(localized: "From \($0), \(day)") } ?? String(localized: "From \(day)")
    }
    /// Under the card of a note, when a source behind the answer was deleted meanwhile.
    public var sourceGone = String(localized: "A source behind this answer was deleted, so it is not kept.")
    /// In the empty field.
    public var fieldHint = String(localized: "Ask anything")
    public var attachHelp = String(localized: "Attach something to the question")
    /// The button under a question that cannot be asked, which opens the page for models.
    public var openModels = String(localized: "Open Settings")
    /// The question that is ready for attached files.
    public var seenBefore = String(localized: "Did I See This Before?")
    /// Who gets what for the next question, in full.
    public var whoGets: @Sendable (ChatDestination) -> String = { destination in
        switch destination.place {
        case .thisMac: String(localized: "Your question stays on this Mac. \(destination.model) writes the answer.")
        case .program(let name): String(localized: "Your question and what was found for it go to \(name), a program on this Mac.")
        case .internet(let name): String(localized: "Your question and what was found for it go over the internet to \(name).")
        }
    }
    /// The head of the small bar.
    public var barTitle = String(localized: "Ask")
    /// In the small bar, when the window in front is not read.
    public var windowNotRecorded = String(localized: "This window is not recorded.")
    /// The message of the question whether every chat is deleted.
    public var everyChatGoes = String(localized: "Every chat goes away.")
    /// On the card of a helper that the app itself offers, and the line about the size of what goes to it.
    public var appOffersHelper = String(localized: "The app offers it: the model on this Mac could not answer.")
    public var goesAlong: @Sendable (Int, String) -> String = { String(localized: "What goes along: \($0) sources, \($1)") }

    /// Nil for a thing without a date, such as a note: `distantPast` has a time of the day too.
    private static func clock(_ date: Date) -> String? {
        date == .distantPast ? nil : date.formatted(date: .omitted, time: .shortened)
    }

    public static let standard = AssistantWords(
        sourceLabel: { [$0.item.place, clock($0.item.time)].compactMap(\.self).joined(separator: ", ") },
        sourcesCount: { $0 == 1 ? String(localized: "1 source") : String(localized: "\($0) sources") },
        sourceChip: { [$1, $0 == .distantPast ? nil : $0.formatted(date: .abbreviated, time: .shortened)].compactMap(\.self).joined(separator: ", ") },
        sentLine: { sent, destination in
            sent.map { sent in
                // The count is of sources and of what went with the question. With none of both, the question alone went,
                // and "Zero kB" would say that nothing did.
                sent.bytes == 0 && sent.sources == 0
                    ? String(localized: "Only your question went to \(destination.model)")
                    : String(localized: "\(sent.bytes.formatted(.byteCount(style: .file))) sent to \(destination.model)")
            }
        },
        emptyTitle: String(localized: "Ask about your things"),
        emptyWords: String(localized: "Every answer shows what it was made from."))
}
