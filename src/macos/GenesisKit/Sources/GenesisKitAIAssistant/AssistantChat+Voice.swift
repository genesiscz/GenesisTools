// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/Voice/AssistantChat+Voice.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  AssistantChat+Voice.swift
//

import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import Foundation

extension AssistantChat {
    /// What Shift-Command-S reads: the newest finished answer on screen.
    public var lastAnswer: (id: UUID, text: String)? {
        if let reply = live.reply {
            return reply.state == .complete && !reply.text.isEmpty ? (reply.id, reply.text) : nil
        }
        guard let message = entries.last(where: { $0.message.role == .model })?.message,
              message.state == .complete, !message.text.isEmpty else { return nil }
        return (message.id, message.text)
    }

    public func readLastAnswer() {
        if let last = lastAnswer { voice.toggle(last.id, text: last.text) }
    }
}
