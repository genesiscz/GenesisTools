// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatCommandSteps.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
//
//  ChatCommandSteps.swift
//
//  The steps of commands say what became of each thing. It is read from the card every time, so a press, a no or an
//  Undo shows without the step being written again.
//

import Foundation
import GenesisKitAIBorder

nonisolated enum ChatCommandSteps {
    /// With `copying` the steps go to the pasteboard, which other devices can read, so what a line wrote stays out:
    /// only an action whose plug-in says so takes its output along. `own` gives the words of the plug-ins.
    /// With `underCard` the card of the step is on the screen below it, so the step does not say once more what the
    /// card says about a thing that was done.
    static func shown(_ steps: [ChatStep], orders: [ChatOrder], copying: Bool = false, underCard: Bool = false,
                      own words: (CommandAction) -> ChatOrderWords.Own?) -> [ChatStep] {
        steps.map { step in
            guard var command = step.command, let order = orders.first(where: { $0.id == command.order }) else { return step }
            let places = command.place.map { [$0] } ?? Array(order.targets.indices)
            let its = places.filter(order.targets.indices.contains).map { order.targets[$0] }
            guard let target = its.first(where: { if case .done = $0.state { true } else { false } })
                    ?? its.first(where: { $0.state != .offered }) ?? its.first else { return step }
            var step = step
            // The card says what happens, so the step is its title until the person opens it.
            step.startsClosed = true
            let own = words(target.action)
            if case .done = target.state, underCard { command.result = "" } else { command.result = word(target, own: own) }
            command.symbol = order.symbol
            step.state = switch target.state {
            case .running: .working
            case .failed: .failed
            default: .done
            }
            let what = switch target.state {
            case .done, .undone: command.done
            default: command.offered
            }
            // The thing itself, so that the lines of several commands can be told apart.
            step.title = command.place == nil ? what : "\(what): \(target.title)"
            // The step shows the whole of what the line or the helper gave.
            var gave = target.said.map { String($0.text.prefix(4_000)) }
            if copying, gave != nil, case .own = target.action, own?.copiesOutput != true {
                gave = String(localized: "(output not copied)")
            }
            step.result = [said(target, own: own), gave].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n\n")
            step.seconds = target.took
            step.command = command
            return step
        }
    }

    /// "Opened", "Not installed", "Waits for you" or "Not done".
    static func word(_ target: CommandTarget, own: ChatOrderWords.Own? = nil) -> String {
        switch target.state {
        case .offered: String(localized: "Waits for you")
        case .running: String(localized: "Running")
        case .done: ChatOrderWords.past(target.action, own: own)
        case .undone: String(localized: "Undone")
        case .refused: String(localized: "Not done")
        case .failed(let why): isMissing(why) ? String(localized: "Not installed") : String(localized: "Not done")
        }
    }

    /// The same sentence that the doer says, without a name.
    private static func isMissing(_ why: String) -> Bool {
        why.hasSuffix(String(localized: "\("") is not installed on this Mac."))
    }

    /// When it ran and how it ended, in a sentence.
    private static func said(_ target: CommandTarget, own: ChatOrderWords.Own?) -> String {
        switch target.state {
        case .done(let at, let grant, _):
            String(localized: "\(ChatOrderWords.receipt(target.action, at: at, own: own)). \(ChatOrderWords.grant(grant)).")
        case .failed(let why): why
        case .offered: String(localized: "It waits for you on the card.")
        case .running: ""
        case .undone: String(localized: "It was undone.")
        case .refused: String(localized: "You said no.")
        }
    }
}
