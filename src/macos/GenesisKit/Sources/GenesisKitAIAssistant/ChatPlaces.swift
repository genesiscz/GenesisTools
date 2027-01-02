// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatPlaces.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  ChatPlaces.swift
//
//  What the lists of the chat offer that the chat does not hold itself, and how it is opened. The app gives it.
//

import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import Foundation

public nonisolated struct ChatCall: Equatable, Sendable {
    public var id: UUID
    public var title: String
    public var start: Date
    public var end: Date

    public init(id: UUID, title: String, start: Date, end: Date) {
        self.id = id
        self.title = title
        self.start = start
        self.end = end
    }
}

/// The time that the typed words name, and how the list says it. Nil: they name none.
public typealias ChatTimeReading = @Sendable (_ query: String, _ now: Date, _ calendar: Calendar) -> (start: Date, label: String)?

public struct ChatPlaces {
    public var projects: () async -> [String] = { [] }
    public var apps: () async -> [String] = { [] }
    /// The newest first.
    public var calls: () async -> [ChatCall] = { [] }
    public var openTime: (Date) -> Void = { _ in }
    public var openCall: (UUID) -> Void = { _ in }
    /// Shows the page Saved with what holds these words.
    public var openSaved: (String) -> Void = { _ in }
    /// Shows the card "What the chat remembers".
    public var openNotes: () -> Void = {}
    public var readTime: ChatTimeReading = { _, _, _ in nil }

    public init(projects: @escaping () async -> [String] = { [] }, apps: @escaping () async -> [String] = { [] },
                calls: @escaping () async -> [ChatCall] = { [] }, openTime: @escaping (Date) -> Void = { _ in },
                openCall: @escaping (UUID) -> Void = { _ in }, openSaved: @escaping (String) -> Void = { _ in },
                openNotes: @escaping () -> Void = {}, readTime: @escaping ChatTimeReading = { _, _, _ in nil }) {
        self.projects = projects
        self.apps = apps
        self.calls = calls
        self.openTime = openTime
        self.openCall = openCall
        self.openSaved = openSaved
        self.openNotes = openNotes
        self.readTime = readTime
    }
}
