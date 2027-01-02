// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatWords.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatWords.swift
//
//  The words of the chat that need no window. A part of the file of the app.
//

import Foundation
import GenesisKitAIBorder

public nonisolated enum ChatWords {
    /// The time alone, or with its day when that is not today. The year stands only with a day that is long ago.
    public static func when(_ time: Date, now: Date = Date()) -> String {
        let clock = time.formatted(date: .omitted, time: .shortened)
        let calendar = Calendar.current
        guard !calendar.isDate(time, inSameDayAs: now) else { return clock }
        guard !isYesterday(time, now: now) else { return String(localized: "Yesterday, \(clock)") }
        // Short, for a card and a chip. In the region of the person the short month can be a number.
        let day = Date.FormatStyle(locale: Locale(identifier: "en_GB")).day().month(.abbreviated)
        let isNear = calendar.isDate(time, equalTo: now, toGranularity: .year) || now.timeIntervalSince(time) < 180 * 86_400
        return "\(time.formatted(isNear ? day : day.year())), \(clock)"
    }

    /// In the list of chats, where the heading names today and yesterday.
    static func inList(_ time: Date, now: Date = Date()) -> String {
        isYesterday(time, now: now) ? time.formatted(date: .omitted, time: .shortened) : when(time, now: now)
    }

    private static func isYesterday(_ time: Date, now: Date) -> Bool {
        let calendar = Calendar.current
        return calendar.date(byAdding: .day, value: -1, to: now).map { calendar.isDate(time, inSameDayAs: $0) } ?? false
    }

    /// "0.4 s", then "1 min 5 s".
    /// The chip of an added file.
    package static func fileChip(_ file: AttachedFile) -> String {
        file.isCut ? String(localized: "\(file.name) (cut)") : file.name
    }

    static func duration(_ seconds: TimeInterval) -> String {
        let seconds = max(0, seconds)
        guard seconds < 59.95 else {
            let whole = Int(seconds.rounded())
            return String(localized: "\(whole / 60) min \(whole % 60) s")
        }
        let value = seconds.formatted(.number.precision(.fractionLength(1)))
        return String(localized: "\(value) s")
    }

    /// The same for VoiceOver, in full words.
    static func spokenDuration(_ seconds: TimeInterval) -> String {
        Duration.seconds(max(0, seconds)).formatted(.units(
            allowed: [.minutes, .seconds], width: .wide, fractionalPart: .show(length: 1)))
    }

    // MARK: - Steps

    static func symbol(_ kind: ChatStep.Kind, catalog: CommandCatalog = CommandCatalog([]), carried: String? = nil) -> String {
        switch kind {
        case .plan: "scope"
        case .thinking: "brain"
        case .check: "checkmark.shield"
        case .notes: "brain"
        case .command(let id): carried ?? catalog.command(id)?.about.symbol ?? "bolt"
        case .lookup(let tool):
            switch tool {
            case "search": "magnifyingglass"
            case "day": "calendar"
            case "around": "clock"
            case "text": "doc.text"
            case "starred": "star"
            default: "magnifyingglass"
            }
        }
    }

    /// What happens now: the step that runs, or before the first words what the engine says. Nil while the answer
    /// is written, and when it is done.

    /// Only a lookup finds sources. A lookup that found none says so.
    static func foundWords(_ step: ChatStep) -> String? {
        guard case .lookup = step.kind, step.state == .done else { return nil }
        guard step.looked else { return nil }
        return step.found.isEmpty ? String(localized: "none found") : String(localized: "\(step.found.count) found")
    }

    /// At the right of a step: "4 found · 0.4 s".
    static func stepMeta(_ step: ChatStep) -> String {
        [step.command.map(\.result).flatMap { $0.isEmpty ? nil : $0 } ?? foundWords(step),
         step.state == .working ? nil : step.seconds.map(duration)]
            .compactMap { $0 }.joined(separator: " · ")
    }

    /// The step as one sentence, for VoiceOver.
    static func stepSentence(_ step: ChatStep) -> String {
        var parts = [step.title]
        if let result = step.command?.result, !result.isEmpty { parts.append(result) }
        else if let found = foundWords(step) { parts.append(found) }
        switch step.state {
        case .working: parts.append(String(localized: "running"))
        case .failed: parts.append(String(localized: "failed"))
        case .done: break
        }
        if step.state != .working, let seconds = step.seconds { parts.append(spokenDuration(seconds)) }
        return parts.joined(separator: ", ")
    }

    // MARK: - The line under an answer, and what leaves the chat

    /// What the model's service counted. Nil when it counted nothing. An unknown value is left out, never shown as 0.
    static func usageLine(_ usage: ChatUsage?) -> String? {
        guard let usage else { return nil }
        var parts: [String] = []
        if usage.inputTokens > 0 || usage.outputTokens > 0 {
            parts.append(String(localized: "\(usage.inputTokens) tokens in, \(usage.outputTokens) out"))
        }
        if let cost = usage.cost, cost > 0 {
            let dollars = (Double(cost) / 1_000_000).formatted(.currency(code: "USD").precision(.fractionLength(2...4)))
            parts.append(String(localized: "about \(dollars)"))
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    static var noModel: String { String(localized: "no model") }

    /// The line under an answer that code wrote. It says "Nothing left this Mac" only when nothing was counted as sent
    /// and no command of the answer can have sent something.
    static func codeLine(_ plugin: String, sent: ChatSent? = nil, orders: [ChatOrder] = [],
                         catalog: CommandCatalog = CommandCatalog([]), isDone: Bool = false,
                         words: AssistantWords = .standard) -> String {
        var parts = [plugin, noModel]
        if let sent {
            if let to = sent.to, let line = words.sentLine(sent, ChatDestination(place: .program(to), model: to)) {
                parts.append(line)
            }
        } else if isDone, !orders.contains(where: { canHaveSent($0, catalog: catalog) }) {
            parts.append(String(localized: "Nothing left this Mac"))
        }
        return parts.joined(separator: " · ")
    }

    /// A command that ran, also one that failed half way, and that may have taken words with it: a hand-over, a target
    /// that was handed on, a helper that is not of this Mac, and an action of the app's own whose command may send.
    /// Such a command never has "Always".
    private static func canHaveSent(_ order: ChatOrder, catalog: CommandCatalog) -> Bool {
        order.targets.contains { target in
            switch target.state {
            case .offered, .refused: return false
            case .running, .done, .undone, .failed: break
            }
            if order.command == HandoverCard.command || target.handing != nil { return true }
            if HelperAsk(action: target.action) != nil { return target.warning != nil }
            guard case .own = target.action else { return false }
            return catalog.command(order.command)?.about.ceiling != .always
        }
    }

    /// The one quiet line under an answer. "Nothing left this Mac" is said only when the place is known to be this Mac.
    static func footerLine(model: String?, seconds: TimeInterval?, usage: ChatUsage?, sent: ChatSent?,
                           destination: ChatDestination?, isDone: Bool,
                           words: AssistantWords = .standard) -> String? {
        var parts = [model, seconds.map(duration), usageLine(usage)].compactMap { $0 }
        if let destination {
            // The model of this Mac got nothing sent to it. What an earlier try sent names who got it.
            var to = destination
            if let other = sent?.to { to.model = other }
            let counted = sent?.to == nil && destination.place == .thisMac ? nil : sent
            if let line = words.sentLine(counted, to) {
                parts.append(line)
            } else if isDone, place(destination) != .internet {
                parts.append(String(localized: "Nothing left this Mac"))
            }
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// A program on this Mac is its own place: the app cannot see whether it sends the text on.
    enum Place { case thisMac, program, internet }

    /// Where a turn runs, as two words can say it.
    static func place(_ destination: ChatDestination) -> Place {
        switch destination.place {
        case .thisMac: .thisMac
        case .program: .program
        case .internet: .internet
        }
    }

    static func placeWords(_ place: Place) -> String {
        switch place {
        case .thisMac: String(localized: "on this Mac")
        case .program: String(localized: "through a program")
        case .internet: String(localized: "over the internet")
        }
    }

    /// What happens now: the step that runs, or before the first words what the engine says. Nil while the answer
    /// is written, and when it is done.
    package static func activity(of reply: ChatReply, words: AssistantWords) -> String? {
        guard reply.state == .working else { return nil }
        // A card that waits for the person stops everything else, also in the middle of a step and of the text.
        if reply.orders.contains(where: \.holdsTheAnswer), let activity = reply.activity { return activity }
        if let running = reply.work.steps.last(where: { $0.state == .working }) { return reply.activity ?? running.title }
        guard reply.text.isEmpty else { return nil }
        return reply.activity ?? words.lookingThrough
    }

    /// The address of a source, when a browser can open it.
    static func pageURL(_ source: ChatSource) -> URL? {
        guard let url = source.item.address,
              ["http", "https"].contains(url.scheme?.lowercased()), url.host() != nil else { return nil }
        return url
    }

    /// An answer with everything that was done for it, as Markdown for the pasteboard.
    static func markdown(question: String?, answer: String, sources: [ChatSource], work: ChatWork?) -> String {
        var lines: [String] = []
        if let question { lines += ["## \(question)", ""] }
        if let work, !work.steps.isEmpty {
            lines += ["### " + String(localized: "Steps"), ""]
            for (index, step) in work.steps.enumerated() {
                let meta = stepMeta(step)
                lines.append("\(index + 1). \(step.title)" + (meta.isEmpty ? "" : " (\(meta))"))
                for argument in step.arguments { lines.append("    - \(argument.name): \(argument.value)") }
                if !step.result.isEmpty {
                    // A fence longer than any in the text, so that the text cannot close it.
                    var fence = "```"
                    while step.result.contains(fence) { fence += "`" }
                    lines.append("    \(fence)")
                    lines += step.result.components(separatedBy: "\n").map { "    \($0)" }
                    lines.append("    \(fence)")
                }
            }
            lines.append("")
        }
        if !answer.isEmpty { lines += ["### " + String(localized: "Answer"), "", answer, ""] }
        if !sources.isEmpty {
            lines += ["### " + String(localized: "Sources"), ""]
            for source in sources {
                let time = DayText.whole(source.item.time)
                let label = [time, source.item.place, source.item.title, source.item.address?.absoluteString].compactMap { $0 }
                lines.append("- [\(source.number)] " + label.joined(separator: " · "))
            }
        }
        return lines.joined(separator: "\n")
    }

    /// Days from the newest to the oldest, each with its chats in the order given.
    static func byDay(_ chats: [ChatSummary], calendar: Calendar = .current) -> [(day: Date, chats: [ChatSummary])] {
        var groups: [(day: Date, chats: [ChatSummary])] = []
        for chat in chats {
            let day = calendar.startOfDay(for: chat.updated)
            if groups.last?.day == day { groups[groups.count - 1].chats.append(chat) } else { groups.append((day, [chat])) }
        }
        return groups
    }

    package static func export(title: String, entries: [ChatEntry]) -> String {
        var lines = [title, ""]
        for entry in entries {
            let who = entry.message.role == .person ? String(localized: "You") : String(localized: "Answer")
            let when = DayText.whole(entry.message.created)
            lines.append("\(who), \(when)")
            lines.append(entry.message.text)
            for source in entry.sources {
                let time = DayText.whole(source.item.time)
                lines.append("  [\(source.number)] \(time) \(source.item.place ?? "") \(source.item.title ?? "")")
            }
            lines.append("")
        }
        return lines.joined(separator: "\n")
    }
}
