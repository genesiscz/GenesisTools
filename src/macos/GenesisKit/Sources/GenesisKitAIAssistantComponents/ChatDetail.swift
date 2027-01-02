// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatDetail.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatDetail.swift
//
//  How much of the work an answer shows. The menu in the head of the chat and the list of messages read the same key,
//  so a choice in one of them is seen by the other.
//

import Foundation
import GenesisKitAIBorder

nonisolated public enum ChatDetail: String, CaseIterable, Identifiable, Sendable {
    /// Every step and the thinking are open.
    case everything
    /// One line for each step, and a click opens one.
    case steps
    /// No steps.
    case answers


    public var id: Self { self }

    public var title: String {
        switch self {
        case .everything: String(localized: "Everything")
        case .steps: String(localized: "Steps")
        case .answers: String(localized: "Answers")
        }
    }

    public var symbol: String {
        switch self {
        case .everything: "list.bullet.rectangle"
        case .steps: "list.bullet"
        case .answers: "text.bubble"
        }
    }

    public var showsSteps: Bool { self != .answers }

    /// A click on a step wins over the setting. A step that failed stays open with its reason.
    public func isOpen(_ step: ChatStep, chosen: Bool?) -> Bool {
        chosen ?? (step.state == .failed || self == .everything && !step.startsClosed)
    }
}
