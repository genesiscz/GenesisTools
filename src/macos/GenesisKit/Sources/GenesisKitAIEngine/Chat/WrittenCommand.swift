// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/WrittenCommand.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import GenesisKitAIBorder

/// A command whose answer is written by code of the chat, such as a time sheet. It reads the rules of the person itself:
/// when it is switched off, a time sheet can still stand in the answer, and only the saving is refused.
public protocol WrittenCommand: PlainCommand {
    func answer(_ intent: CommandWords, _ doing: ChatEngine.Doing, in engine: isolated ChatEngine) async throws
}
