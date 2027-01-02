// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatProposalOfSession.swift at 2027-01-02T03:57:04+01:00 at commit hash 2eeb1d458093db3b4aad15eebb51e6770034df35
//
//  ChatProposalOfSession.swift
//
//  The card of a proposed note, filled from the open chat.
//

import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import SwiftUI

struct ChatProposalOfSession: View {
    @ObservedObject var session: AssistantChat

    private var note: Binding<MemoryDraft> {
        Binding(get: { session.factDraft?.note ?? MemoryDraft(text: "") },
                // The card can write while it goes away.
                set: { session.factDraft?.note = $0 })
    }

    var body: some View {
        ChatProposalCard(draft: note, old: session.factDraft?.offer?.old,
                         problem: session.factDraft?.problem) { isKept in
            if isKept { Task { await session.keepFact() } } else { session.factDraft = nil }
        }
    }
}
