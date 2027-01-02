// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/AssistantChat+Habits.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  AssistantChat+Habits.swift
//
//  The offer of a routine under an answer, in the open chat.
//

import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import SwiftUI

extension AssistantChat {
    /// After an answer is complete. A private chat is never counted and never gets the line.
    public func lookForHabit(_ reply: ChatReply) async {
        // A thing that was only to be remembered is no question.
        guard let habits = desk.setup.habits, !isPrivate, reply.state == .complete, reply.remembered == nil,
              !desk.setup.isToRemember(reply.question) else { return }
        guard let found = await habits.offer(reply.question, under: reply.id), desk.open === self else { return }
        habits.offered()
        habit = found
    }

    public func runHabit() {
        guard let habits = desk.setup.habits, let taken = habit else { return }
        habit = nil
        habits.start(taken.question, taken.minutes)
    }

    public func dismissHabit() {
        guard let habits = desk.setup.habits, let taken = habit else { return }
        habit = nil
        habits.dismiss(taken.question)
    }
}

/// Puts the line under the answer that it belongs to.
public struct ChatHabitUnder: ViewModifier {
    @Environment(\.assistantLook) private var look
    @ObservedObject public var session: AssistantChat
    public let answer: UUID

    public init(session: AssistantChat, answer: UUID) {
        self.session = session
        self.answer = answer
    }

    public func body(content: Content) -> some View {
        VStack(alignment: .leading, spacing: look.sizes.sm) {
            content
            if let habit = session.habit, habit.answer == answer {
                ChatHabitLine(days: habit.days, minutes: habit.minutes, run: { session.runHabit() }, notNow: { session.dismissHabit() })
            }
        }
    }
}
