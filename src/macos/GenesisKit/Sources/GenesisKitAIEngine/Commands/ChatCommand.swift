// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/ChatCommand.swift at 2027-01-02T02:56:57+01:00 at commit hash 45d6f8b1210f89907a29fdd771a34c03596e70bb
import GenesisKitAIBorder
import Foundation

/// What a chat needs to do things. Without one it only reads.
public struct CommandDesk: Sendable {
    /// Every command that this chat can do.
    public var catalog: CommandCatalog
    /// Read for every question, so that a change counts at once. The engine never writes them: only a press of the person
    /// changes what is allowed.
    public var rules: @Sendable () -> CommandRules
    public var runner: any CommandRunner
    /// Looks once in a while whether the programs of some commands are there. It runs before a command is chosen.
    public var prepare: @Sendable () async -> Void

    public init(catalog: CommandCatalog, rules: @escaping @Sendable () -> CommandRules, runner: any CommandRunner,
                prepare: @escaping @Sendable () async -> Void = {}) {
        self.catalog = catalog
        self.rules = rules
        self.runner = runner
        self.prepare = prepare
    }
}
