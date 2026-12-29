import CoreGraphics
import GenesisKitEditing

// A click on the picture of the clip. The texts have hands of this window and the rest has handles of the desk, and both lie
// over each other: one place says which of them a click takes.
extension ClipsWindowModel {
    /// The elements of the person under a point of the picture (0...1), the top one first.
    func things(at point: CGPoint) -> [ItemRef] {
        let second = player.second
        let all = desk?.things(at: point) ?? items.reversed().filter { item in
            guard item.kind == "text", item.holds(second), let box = item.box(at: second) else { return false }
            return HandleArea(CGRect(x: box.x, y: box.y, width: box.width, height: box.height)).contains(point)
        }.map(\.ref)
        // What an effect made has a frame of its own, and what is new is not in the list yet.
        return all.compactMap { ref in item(ref.id).flatMap { $0.by.who == .effect ? nil : self.ref(of: $0) } }
    }

    /// Takes what lies under a click, and with a second click at the same place the thing below it. `on`: the hand that was
    /// clicked, which reaches a little over its thing. False: nothing is there.
    @discardableResult
    func click(at point: CGPoint, in size: CGSize, on hand: ItemRef? = nil) -> Bool {
        var hits = things(at: point)
        if let hand, !hits.contains(hand) { hits.insert(hand, at: 0) }
        let now = chosenText.map(ref(of:)) ?? chosen
        guard let next = clicks.pick(hits, at: CGPoint(x: point.x * size.width, y: point.y * size.height), chosen: now), let place = hits.firstIndex(of: next) else { return false }
        if next != now { if let item = item(next.id), item.kind == "text" { choose(text: item) } else { choose(next) } }
        passed = (over: Set(hits[..<place].map(\.id)), to: next.id)
        return true
    }

    /// The hand of a text lies over a thing that a second click took.
    func lets(through item: ClipsItem) -> Bool { passed.map { $0.to == element?.id && $0.over.contains(item.id) } ?? false }
}
