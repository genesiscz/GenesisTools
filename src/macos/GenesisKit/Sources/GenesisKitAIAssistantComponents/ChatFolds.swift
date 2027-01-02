// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatFolds.swift at 2027-01-02T01:04:36+01:00 at commit hash 07b62469e74d5081749d5ae5179b488246cf2efe
//
//  ChatFolds.swift
//
//  What is open and what is closed in a chat.
//

import Observation

/// What a person opened or closed by hand. It is held by the list, so a click stays when the growing answer becomes a
/// stored one, and when a lazy row is built again.
@MainActor
@Observable
public final class ChatFolds {
    private var choices: [String: Bool] = [:]

    public init() {}

    public func chosen(_ key: String) -> Bool? { choices[key] }
    public func isOpen(_ key: String) -> Bool { choices[key] ?? false }
    public func set(_ key: String, _ open: Bool) { choices[key] = open }
}
