// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatProposing.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  ChatProposing.swift
//
//  "Remember this?" under an answer. Nothing is a note before the person says yes.
//

import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import SwiftUI

extension AssistantChat {
    /// After an answer: code reads the words of the question, else takes what the model offered, and it waits for a yes.
    public func propose(after reply: ChatReply, readsQuestion: Bool) async {
        guard let notes = desk.setup.notes, desk.setup.proposes(), reply.state == .complete, reply.remembered == nil,
              !desk.privateChats.contains(id), !isPrivate else { return }
        // What waits is stored with the words of the person, and this chat is not to be stored.
        if let shelf = desk.setup.store as? ChatShelf, await shelf.holds(id) { return }
        guard await notes.offer(readsQuestion ? reply.question : "", reply.offered, reply.id, id) else { return }
        await desk.readProposals()
    }

    /// The press on "Remember".
    public func keep(_ offer: ChatOffer) async {
        guard let notes = desk.setup.notes else { return }
        do {
            let leftOut = try await notes.accept(offer, offer.text, offer.group, offer.staysHere)
            desk.setup.announce(leftOut ? String(localized: "Remembered. A key, a password or a card number was left out.")
                : String(localized: "Remembered."))
        } catch {
            desk.setup.announce(String(localized: "It could not be stored."))
        }
        await desk.readProposals()
    }

    /// Opens the card of "Remember…" with the words. Nothing is stored yet.
    public func change(_ offer: ChatOffer) {
        guard canRemember else { return }
        factDraft = ChatFactDraft(answer: offer.answer ?? UUID(uuidString: offer.id.name) ?? UUID(), text: offer.text, project: offer.group ?? "",
                                  isLocal: offer.staysHere, used: [], offer: offer)
    }

    public func refuse(_ offer: ChatOffer) async {
        guard let notes = desk.setup.notes else { return }
        do {
            try await notes.refuse(offer)
        } catch {
            desk.setup.announce(String(localized: "It could not be stored."))
        }
        await desk.readProposals()
    }
}

/// The offer under the answer whose question said something lasting.
public struct ChatProposalUnder: ViewModifier {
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
            if session.canRemember, let proposal = session.proposals[answer] {
                ProposalLine(text: proposal.text, old: proposal.old,
                             remember: { Task { await session.keep(proposal) } },
                             change: { session.change(proposal) },
                             refuse: { Task { await session.refuse(proposal) } })
            }
        }
    }
}
