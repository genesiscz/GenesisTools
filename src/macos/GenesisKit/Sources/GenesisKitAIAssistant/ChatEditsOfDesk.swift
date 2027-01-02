// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatEditsOfDesk.swift at 2027-01-02T03:57:04+01:00 at commit hash 2eeb1d458093db3b4aad15eebb51e6770034df35
//
//  ChatEditsOfDesk.swift
//
//  What the list and the head of a chat ask before a chat is renamed, deleted or exported.
//

import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// The questions of a rename and a delete, answered by the desk, and the word about an export that failed.
struct ChatEditsOfDesk: ViewModifier {
    let desk: AssistantDesk
    @Binding var renaming: ChatSummary?
    @Binding var deleting: ChatSummary?
    @State private var exportFailed = false
    private static let failed = Notification.Name("chat.exportFailed")

    func body(content: Content) -> some View {
        content
            .modifier(ChatEdits(renaming: $renaming, deleting: $deleting,
                                rename: { chat, name in Task { await desk.rename(chat.id, to: name) } },
                                delete: { chat in Task { await desk.delete(chat.id) } }))
            .alert(String(localized: "The chat could not be saved."), isPresented: $exportFailed) {
                Button(String(localized: "OK"), role: .cancel) {}
            }
            .onReceive(NotificationCenter.default.publisher(for: Self.failed, object: desk)) { _ in
                exportFailed = true
            }
    }

    static func export(_ chat: ChatSummary, of desk: AssistantDesk) {
        Task {
            let text = await desk.export(chat)
            let panel = NSSavePanel()
            panel.allowedContentTypes = [.plainText]
            panel.nameFieldStringValue = String(localized: "Chat.txt")
            guard panel.runModal() == .OK, let url = panel.url else { return }
            do { try text.write(to: url, atomically: true, encoding: .utf8) } catch {
                NotificationCenter.default.post(name: failed, object: desk)
            }
        }
    }
}
