// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatFindLineOfChat.swift at 2027-01-02T03:57:04+01:00 at commit hash 2eeb1d458093db3b4aad15eebb51e6770034df35
//
//  ChatFindLineOfChat.swift
//
//  The find bar, filled from the open chat.
//

import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import SwiftUI

/// Keeps the finds in step with what the chat shows. It watches the live answer, so the list does not have to.
struct ChatFindLine: View {
    @Environment(\.assistantLook) private var look
    @ObservedObject var session: AssistantChat
    @ObservedObject var live: LiveAnswer
    @ObservedObject var find: ChatFindModel

    var body: some View {
        if find.isOpen {
            ChatFindBar(words: Binding(get: { find.words }, set: { find.search($0) }), position: find.position,
                        hasHits: !find.hits.isEmpty, focusRequest: find.focusRequest,
                        move: { $0 < 0 ? find.back() : find.next() }, close: { find.close() })
                // Who has found it goes on with the next question.
                .onDisappear { session.focus() }
                .onChange(of: ChatFind.messages(session.entries, live: live.reply), initial: true) { _, messages in
                    find.read(messages)
                }
            Divider().overlay(look.colors.glassBorder)
        }
    }
}
