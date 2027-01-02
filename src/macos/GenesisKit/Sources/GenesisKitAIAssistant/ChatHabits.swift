// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatHabits.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  ChatHabits.swift
//
//  The same question on three different days: one line under the answer offers to make a routine of it. Code counts
//  the questions of saved chats, and no model is asked.
//

import GenesisKitAIBorder
import CryptoKit
import Foundation

/// The offer under one answer.
public nonisolated struct ChatHabit: Equatable, Sendable {
    public let answer: UUID
    public let question: String
    public let days: Int
    /// The hour at which it was asked now, in minutes after midnight.
    public let minutes: Int

    public init(answer: UUID, question: String, days: Int, minutes: Int) {
        self.answer = answer
        self.question = question
        self.days = days
        self.minutes = minutes
    }
}

@MainActor public struct ChatHabits {
    public static let enough = 3
    public static let window: TimeInterval = 30 * 86_400

    public var store: any ChatStoring
    public var defaults: UserDefaults
    public var keys: AssistantKeys
    public var now: () -> Date = Date.init
    public var calendar: Calendar = .autoupdatingCurrent
    /// Whether a routine asks this question already, in the same words.
    public var isRoutine: (_ asked: String) -> Bool
    /// Makes the routine and shows it.
    public var start: (_ question: String, _ minutes: Int) -> Void

    public init(store: any ChatStoring, defaults: UserDefaults, keys: AssistantKeys, now: @escaping () -> Date = Date.init,
                calendar: Calendar = .autoupdatingCurrent, isRoutine: @escaping (_ asked: String) -> Bool,
                start: @escaping (_ question: String, _ minutes: Int) -> Void) {
        self.store = store
        self.defaults = defaults
        self.keys = keys
        self.now = now
        self.calendar = calendar
        self.isRoutine = isRoutine
        self.start = start
    }

    /// Nil when there is nothing to offer. The caller calls `offered` when the line is shown.
    public func offer(_ question: String, under answer: UUID) async -> ChatHabit? {
        let asked = Self.normal(question)
        let at = now()
        guard !asked.isEmpty, mayOffer(asked),
              let found = try? await store.questions(since: at.addingTimeInterval(-Self.window)) else { return nil }
        let days = await Self.days(asking: asked, in: found, calendar: calendar)
        // The answer to another chat may have offered something meanwhile.
        guard days >= Self.enough, mayOffer(asked) else { return nil }
        return ChatHabit(answer: answer, question: question, days: days,
                         minutes: calendar.component(.hour, from: at) * 60)
    }

    public func offered() { defaults.set(now(), forKey: keys.offered) }

    public func dismiss(_ question: String) {
        var dismissed = defaults.stringArray(forKey: keys.notNow) ?? []
        dismissed.append(Self.digest(Self.normal(question)))
        defaults.set(dismissed, forKey: keys.notNow)
    }

    /// One offer in a day, never one that was turned down, and none for a question that has its routine.
    private func mayOffer(_ asked: String) -> Bool {
        if let last = defaults.object(forKey: keys.offered) as? Date, calendar.isDate(last, inSameDayAs: now()) {
            return false
        }
        if defaults.stringArray(forKey: keys.notNow)?.contains(Self.digest(asked)) == true { return false }
        return !isRoutine(asked)
    }

    /// Case, spaces and the marks at the end do not make another question.
    public nonisolated static func normal(_ question: String) -> String {
        var words = question.precomposedStringWithCanonicalMapping.lowercased()
            .split(whereSeparator: \.isWhitespace).joined(separator: " ")
        while let last = words.last, "?!.… ".contains(last) { words.removeLast() }
        return words
    }

    public nonisolated static func digest(_ normal: String) -> String {
        SHA256.hash(data: Data(normal.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    @concurrent private nonisolated static func days(asking asked: String, in questions: [ChatQuestion],
                                                     calendar: Calendar) async -> Int {
        Set(questions.filter { normal($0.text) == asked }.map { calendar.startOfDay(for: $0.time) }).count
    }
}

