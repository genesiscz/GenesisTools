import Foundation
import GenesisKitAIBorder

// Two small readings that the engine needs of values of the border.

// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/ChatNarrow.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
extension ChatNarrow {
    /// Of several attachments, the later one of a kind holds.
    public static func of(_ attachments: [ChatAttachment]) -> ChatNarrow {
        var narrow = ChatNarrow()
        for case .narrow(let next) in attachments {
            narrow.time = next.time ?? narrow.time
            narrow.place = next.place ?? narrow.place
            narrow.group = next.group ?? narrow.group
            narrow.kind = next.kind ?? narrow.kind
        }
        return narrow
    }
}

// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/ChatProvider.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
extension Receiver {
    /// Whether the provider that `about` describes names itself and nobody else. One of this Mac that sends outside all the
    /// same is taken only under its own id: then the access, the budget and the log are those of the real receiver.
    func isOf(_ about: ProviderAbout) -> Bool {
        switch (self, about.place) {
        case (.thisMac, .thisMac): true
        case (.program(let one), .programOnThisMac), (.program(let one), .thisMac), (.service(let one), _): one.provider == about.id
        default: false
        }
    }
}
