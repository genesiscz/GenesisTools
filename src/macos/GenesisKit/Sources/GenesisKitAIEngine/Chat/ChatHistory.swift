// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/ChatHistory.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import GenesisKitAIBorder
import Foundation

/// The earlier questions and answers that a request holds: text only, the oldest dropped first.
public enum ChatHistory {
    public struct Turn: Sendable, Equatable {
        public internal(set) var question: String
        public internal(set) var answer: String
        public internal(set) var used: [UsedSource]
        /// The stored answer has words that go to no model outside this Mac. The door reads it.
        var staysHere = false
        /// Of the stored answer.
        public internal(set) var id: UUID?

        /// The source that the answer names first.
        var lead: SourceRef? {
            guard let number = answer.firstMatch(of: /\[(\d+)\]/).flatMap({ Int($0.output.1) }) else { return nil }
            return used.first { $0.number == number }?.source
        }
    }

    /// An answer whose sources are not all in `shown` is gone, hidden or out of reach: it and its question are
    /// left out.
    static func turns(_ messages: [ChatMessage], shown: Set<SourceRef>, staysHere: (ChatMessage) -> Bool = { $0.staysHere },
                      keeping: (ChatMessage) -> Bool = { _ in true }) -> [Turn] {
        var turns: [Turn] = []
        var question: String?
        for message in messages {
            if message.role == .person {
                question = message.text
            } else if let asked = question {
                question = nil
                guard message.state == .complete || message.state == .stopped, !message.text.isEmpty,
                      message.used.allSatisfy({ shown.contains($0.source) }), keeping(message) else { continue }
                turns.append(Turn(question: asked, answer: message.text, used: message.used,
                                  staysHere: staysHere(message), id: message.id))
            }
        }
        return turns
    }

    /// Characters of history that fit beside the instructions, the material of this turn and the answer, at 3
    /// characters a token.
    static func room(contextTokens: Int, material: Int, lookups: Int) -> Int {
        max(0, (contextTokens - 1_200) * 3 - material - lookups)
    }

    /// The newest turns that fit, at most `most`.
    static func trimmed(_ turns: [Turn], to room: Int, most: Int) -> [Turn] {
        var kept: [Turn] = []
        var used = 0
        for turn in turns.reversed() where kept.count < most {
            used += turn.question.count + turn.answer.count
            if used > room { break }
            kept.append(turn)
        }
        return kept.reversed()
    }
}
