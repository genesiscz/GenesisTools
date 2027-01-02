// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatFind.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatFindTypes.swift
//
//  How the finder and the views name a piece of a chat. A part of the file of the app.
//

import Foundation

/// One question or answer, as the finder and the views both name it.
nonisolated public struct ChatFindKey: Hashable {
    public let message: UUID
    public let isQuestion: Bool

    public init(message: UUID, isQuestion: Bool) {
        self.message = message
        self.isQuestion = isQuestion
    }
}

/// One drawn piece of a message: a paragraph, a list item, a block of code, a cell of a table.
nonisolated public struct ChatFindAnchor: Hashable {
    public let key: ChatFindKey
    public let segment: Int

    public init(key: ChatFindKey, segment: Int) {
        self.key = key
        self.segment = segment
    }
}

nonisolated public struct ChatFindMessage: Equatable {
    public let key: ChatFindKey
    public let segments: [String]

    public init(key: ChatFindKey, segments: [String]) {
        self.key = key
        self.segments = segments
    }
}

nonisolated public struct ChatFindHit: Equatable {
    public let anchor: ChatFindAnchor
    /// Which of the finds inside its piece.
    public let occurrence: Int

    public init(anchor: ChatFindAnchor, occurrence: Int) {
        self.anchor = anchor
        self.occurrence = occurrence
    }
}
