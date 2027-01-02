// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatTicks.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
//
//  ChatTicks.swift
//
//  The pages that are ticked on the cards that wait. The chat holds them, so Command-Return opens what the card shows.
//

import Foundation
import GenesisKitAIBorder

@MainActor
@Observable
public final class ChatTicks {
    private var chosen: [UUID: Set<Int>] = [:]
    /// The fields of a draft as the person changed them.
    private var drafts: [UUID: Draft] = [:]
    /// The one text that a card of its own lets the person change, as it stands in its field.
    private var texts: [UUID: String] = [:]
    /// The card can tick several of the targets of this order.
    @ObservationIgnored private let takesSeveral: (ChatOrder) -> Bool
    /// The main button and a key may run this order. An order with a card of its own says no: it has more to read.
    @ObservationIgnored private let keyRuns: (ChatOrder) -> Bool

    /// For one card that stands alone, where only its own button runs it. An app names the orders that a key may run, so this
    /// one is not for it.
    convenience init() { self.init(takesSeveral: { _ in false }, keyRuns: { _ in true }) }

    public init(takesSeveral: @escaping (ChatOrder) -> Bool, keyRuns: @escaping (ChatOrder) -> Bool) {
        self.takesSeveral = takesSeveral
        self.keyRuns = keyRuns
    }

    /// The draft of a card with the changes of the person. Nil for every other card.
    public func draft(of order: ChatOrder) -> Draft? {
        guard case .draft(let made)? = order.targets.first?.action else { return nil }
        return drafts[order.id] ?? made
    }

    public func edit(_ draft: Draft, of order: ChatOrder) { drafts[order.id] = draft }

    /// The changed text of an order. Nil: the person changed nothing, and the card shows what was made.
    public func text(of order: ChatOrder) -> String? { texts[order.id] }

    public func edit(text: String?, of order: ChatOrder) { texts[order.id] = text }

    /// Several targets are waiting, and this order can take several at once.
    public func hasBoxes(_ order: ChatOrder) -> Bool {
        takesSeveral(order) && order.targets.count > 1 && order.targets.contains { $0.state == .offered }
    }

    /// The places that the main button acts on. Without boxes that is all that waits, and nothing of a choice.
    public func ticked(_ order: ChatOrder) -> [Int] {
        let waiting = order.targets.indices.filter { order.targets[$0].state == .offered }
        // Nothing is opened with a field that is not right.
        guard keyRuns(order), draft(of: order)?.problem == nil else { return [] }
        guard hasBoxes(order) else { return order.isChoice ? [] : waiting }
        let chosen = chosen[order.id] ?? Self.first(order)
        return waiting.filter(chosen.contains)
    }

    public func toggle(_ place: Int, of order: ChatOrder) {
        guard order.targets.indices.contains(place) else { return }
        chosen[order.id, default: Self.first(order)].formSymmetricDifference([place])
    }

    public func setAll(_ isOn: Bool, of order: ChatOrder) {
        chosen[order.id] = isOn ? Set(order.targets.indices) : []
    }

    /// "Open all" starts with all, except what can sign in or carries a key. A choice starts with none.
    private static func first(_ order: ChatOrder) -> Set<Int> {
        order.isChoice ? [] : Set(order.targets.indices.filter { order.targets[$0].warning == nil })
    }
}
