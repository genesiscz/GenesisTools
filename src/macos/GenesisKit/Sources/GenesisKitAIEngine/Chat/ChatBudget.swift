// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/ChatBudget.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import GenesisKitAIBorder

/// How much a turn of ours may look up. A small window, as of Apple's model, gets little.
extension ChatBudget {
    static func of(contextTokens: Int) -> ChatBudget {
        contextTokens <= 8_192
            ? ChatBudget(calls: 2, items: 4, excerpt: 450, characters: 4_800, turns: 3)
            : ChatBudget(calls: 8, items: 8, excerpt: 600, characters: 60_000, turns: 40)
    }

    /// Once more after the window overflowed.
    var halved: ChatBudget {
        ChatBudget(calls: calls, items: max(1, items / 2), excerpt: excerpt, characters: characters / 2, turns: turns / 2)
    }
}
