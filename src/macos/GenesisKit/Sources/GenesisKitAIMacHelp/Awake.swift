import Foundation
import GenesisKitAIBorder
import GenesisKitAIEngine
import IOKit.pwr_mgt

/// The one assertion that keeps a Mac awake.
public protocol AwakeHolding: Sendable {
    /// Nil: macOS refused. `seconds` nil: until it is released. With a time macOS releases it by itself.
    func hold(seconds: TimeInterval?, reason: String) -> UInt32?
    func release(_ held: UInt32)
}

/// Keeps the Mac, and not its display, from sleeping. It ends with the app at the latest.
public struct PowerAwake: AwakeHolding {
    public init() {}

    public func hold(seconds: TimeInterval?, reason: String) -> UInt32? {
        var id = IOPMAssertionID(0)
        let made = IOPMAssertionCreateWithDescription(
            kIOPMAssertPreventUserIdleSystemSleep as CFString, reason as CFString, nil, nil, nil,
            seconds ?? 0, kIOPMAssertionTimeoutActionRelease as CFString, &id)
        return made == kIOReturnSuccess ? id : nil
    }

    public func release(_ held: UInt32) { IOPMAssertionRelease(held) }
}

/// At most one assertion. A second one replaces the first, and only its own Undo ends it.
final class AwakeKeeper: @unchecked Sendable {
    private let lock = NSLock()
    private let holder: any AwakeHolding
    private var current: (held: UInt32, turn: Int)?
    private var turns = 0

    init(_ holder: any AwakeHolding) { self.holder = holder }

    /// The number of this one, for its Undo. Nil: macOS refused, and what was held stays.
    func start(seconds: TimeInterval?, reason: String) -> Int? {
        lock.withLock {
            guard let held = holder.hold(seconds: seconds, reason: reason) else { return nil }
            if let current { holder.release(current.held) }
            turns += 1
            current = (held, turns)
            return turns
        }
    }

    func stop(_ turn: Int) {
        lock.withLock {
            guard let current, current.turn == turn else { return }
            holder.release(current.held)
            self.current = nil
        }
    }
}

struct AwakeCommand: ChatCommand {
    static let id = "machelp.awake"
    let words: MacHelpWords
    let keeper: AwakeKeeper

    var about: CommandAbout {
        CommandAbout(id: Self.id, preset: MacHelp.preset, title: words.awakeTitle, words: words.awakeWords,
                     model: "Keep this Mac awake.", symbol: "cup.and.saucer", takes: .words)
    }

    func targets(for subject: CommandSubject, app: String?) async -> [CommandTarget] { [] }
    func stepTitle(app: String?, isDone: Bool) -> String? { words.awakeStep }
    func repeats(_ value: String) -> Bool { false }

    /// Nil minutes: until the person ends it.
    static func action(minutes: Int?) -> CommandAction { .own("awake \(minutes ?? 0)") }

    func run(_ value: String) async -> CommandOutcome? {
        let parts = value.split(separator: " ")
        guard parts.count == 2, let number = Int(parts[1]) else { return .failed(words.awakeFailed) }
        if parts[0] == "stop" {
            keeper.stop(number)
            return .done(undo: nil)
        }
        let seconds = number > 0 ? TimeInterval(number * 60) : nil
        guard let turn = keeper.start(seconds: seconds, reason: words.awakeReason) else { return .failed(words.awakeFailed) }
        return .done(undo: .own("stop \(turn)"))
    }
}

struct AwakeAnswer: HelpAnswer {
    let help: MacHelp
    var commandID: String { AwakeCommand.id }

    struct Asked {
        var minutes: Int?
        var isUntilStopped = false
    }

    func asked(_ plain: String) -> Asked? {
        let request = /(?:keep (?:the |my |this )?(?:mac|macbook|computer) (?:awake|from (?:sleeping|going to sleep))|(?:dont|do not) let (?:the |my |this )?(?:mac|macbook|computer) (?:sleep|go to sleep))(.*)/
        guard let found = plain.wholeMatch(of: request) else { return nil }
        let rest = String(found.output.1).trimmingCharacters(in: .whitespaces)
        if rest.isEmpty { return Asked() }
        if rest.wholeMatch(of: /until i (?:stop|end|turn)(?: it)?(?: off)?/) != nil { return Asked(isUntilStopped: true) }
        let time = /(?:for )?(?:the next )?(?:half an hour|an hour|one hour|\d{1,4}(?:[.,]\d)? ?(?:hours?|h|minutes?|mins?)(?: (?:and )?\d{1,4} ?(?:minutes?|mins?))?)/
        guard rest.wholeMatch(of: time) != nil, let minutes = CommandWords.minutes(rest), minutes > 0 else { return nil }
        return Asked(minutes: minutes)
    }

    func reply(_ asked: Asked) async -> CodedReply {
        let words = help.words
        if let minutes = asked.minutes {
            let time = length(minutes)
            return .help(words.awakeOffer(words.awakeFor(time)),
                         card: [target(words.awakeFor(time), minutes)])
        }
        if asked.isUntilStopped {
            return .help(words.awakeOffer(words.awakeUntilStopped), card: [target(words.awakeUntilStopped, nil)])
        }
        let choices = [target(length(60), 60), target(length(120), 120), target(words.awakeUntilIStop, nil)]
        return .help(words.awakeAsk, card: choices, isChoice: true)
    }

    private func target(_ title: String, _ minutes: Int?) -> CommandTarget {
        CommandTarget(title: title, detail: help.words.awakeTitle + ": " + title, action: AwakeCommand.action(minutes: minutes))
    }

    private func length(_ minutes: Int) -> String {
        Duration.seconds(minutes * 60).formatted(.units(allowed: [.hours, .minutes], width: .wide))
    }
}
