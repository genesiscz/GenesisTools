// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatFindMark.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatFindMark.swift
//
//  The words that the find bar looks for in one text.
//

import Foundation

/// What a message lights.
nonisolated public struct ChatFindMark: Equatable {
    public let key: ChatFindKey
    public let words: String
    /// The hit that the person stands on, when it is in this message.
    public var current: ChatFindHit?

    public init(key: ChatFindKey, words: String, current: ChatFindHit? = nil) {
        self.key = key
        self.words = words
        self.current = current
    }

    public func current(in segment: Int) -> Int? {
        current?.anchor.segment == segment ? current?.occurrence : nil
    }
}
