import AppKit
import Observation
import SwiftUI

/// The clip that a person holds. Only the lifted card reads where it is, so a drag draws one card again and not the page; the
/// page reads `to`, which changes when the others have to move aside.
@MainActor
@Observable
final class TrainHand {
    struct Carried: Equatable {
        let id: String
        let from: Int
        let size: CGSize
        /// Where the finger holds the card, 0...1 of it. The card hangs from there.
        let grip: UnitPoint
    }

    /// A drag starts after so many points, so a click with a hand that shakes stays a click.
    static let least: CGFloat = 4
    /// Another place must be nearer by this much before the others move, so nothing flickers on a border.
    static let slack: CGFloat = 10
    /// The page scrolls when the card is this near to its upper or lower edge.
    static let edge: CGFloat = 56
    /// How far a card leans while it rests in the hand, and how far a fast hand can lean it.
    static let rest = 4.0
    static let mostLean = 11.0

    private(set) var carried: Carried?
    /// The place that the clip gets when it is let go now.
    private(set) var to = 0
    /// The middle of the lifted card.
    private(set) var at = CGPoint.zero
    private(set) var lean = 0.0
    /// It is on its way into its hole.
    private(set) var isLanding = false

    /// It was cancelled while the finger was down. The rest of that drag moves nothing.
    @ObservationIgnored var isLetGo = false
    @ObservationIgnored private var places: [CGRect] = []
    @ObservationIgnored private var turn = 0
    @ObservationIgnored private var speed: CGFloat = 0
    @ObservationIgnored private var sway = 0.0
    @ObservationIgnored private var lastMove = 0.0
    /// False under "Reduce motion": the card follows the hand and does not lean.
    @ObservationIgnored var leans = true
    /// How it goes into its hole; nil when nothing may move.
    @ObservationIgnored var landing: Animation? = ClipsMotion.land

    var isCarrying: Bool { carried != nil && !isLanding }

    func lift(_ id: String, from index: Int, frame: CGRect, at finger: CGPoint, places: [CGRect]) {
        turn += 1
        isLanding = false
        (self.places, to, speed, sway) = (places, index, 0, 0)
        lean = leans ? Self.rest : 0
        at = CGPoint(x: frame.midX, y: frame.midY)
        carried = Carried(id: id, from: index, size: frame.size, grip: UnitPoint(x: (finger.x - frame.minX) / max(1, frame.width), y: (finger.y - frame.minY) / max(1, frame.height)))
    }

    /// The finger is here now, in the points of the train.
    func move(to finger: CGPoint, speed: CGFloat = 0, now: Double = ProcessInfo.processInfo.systemUptime) {
        guard let carried, !isLanding else { return }
        StepPace.step("clips.train.drag")
        at = CGPoint(x: finger.x + (0.5 - carried.grip.x) * carried.size.width, y: finger.y + (0.5 - carried.grip.y) * carried.size.height)
        (self.speed, lastMove) = (speed, now)
        look()
    }

    /// The page scrolled under the hand.
    func scrolled(by way: CGFloat) {
        guard isCarrying, way != 0 else { return }
        at.y += way
        look()
    }

    private func look() {
        let next = Self.place(at, among: places, now: to)
        if next != to { to = next }
    }

    /// The place whose middle is nearest to the card. A row counts more than a column, because a card is wider than high.
    static func place(_ at: CGPoint, among places: [CGRect], now: Int) -> Int {
        func far(_ frame: CGRect) -> CGFloat { hypot(frame.midX - at.x, (frame.midY - at.y) * 1.6) }
        guard let nearest = places.indices.min(by: { far(places[$0]) < far(places[$1]) }) else { return now }
        guard places.indices.contains(now), nearest != now else { return nearest }
        return far(places[nearest]) + slack < far(places[now]) ? nearest : now
    }

    /// One picture of the screen later: the card swings after the hand like something that hangs from it, and comes to rest.
    func swing(_ seconds: Double, now: Double = ProcessInfo.processInfo.systemUptime) {
        guard isCarrying, leans else { return }
        let step = min(seconds, 1.0 / 30), moves = now - lastMove < 0.06
        let wish = Self.rest + Double(max(-1, min(1, (moves ? speed : 0) / 1400))) * (Self.mostLean - Self.rest)
        // A spring that settles in about a quarter of a second and goes a little over.
        sway += ((wish - lean) * 260 - sway * 22) * step
        let next = lean + sway * step
        if abs(next - lean) > 0.002 { lean = next }
    }

    /// The finger is up. `move` hears of a clip that has another place now, before the card goes there.
    func drop(_ move: (_ id: String, _ to: Int) -> Void) {
        isLetGo = false
        StepPace.end("clips.train.drag")
        guard let carried, !isLanding else { return }
        HubMainBusy.measure("clips.train.drop")
        if to != carried.from { move(carried.id, to) }
        land(landing)
    }

    /// Esc: it goes back to where it came from, and the finger that still presses holds nothing.
    func cancel() {
        StepPace.end("clips.train.drag")
        guard let carried, !isLanding else { return }
        (to, isLetGo) = (carried.from, true)
        land(landing)
    }

    /// The card goes into its hole. `animation` is nil when nothing may move.
    func land(_ animation: Animation?) {
        guard let carried, !isLanding else { return }
        let own = turn, hole = places.indices.contains(to) ? places[to] : CGRect(origin: at, size: carried.size)
        guard let animation else { return release(own) }
        withAnimation(animation, completionCriteria: .logicallyComplete) {
            isLanding = true
            lean = 0
            at = CGPoint(x: hole.midX, y: hole.midY)
        } completion: { [weak self] in self?.release(own) }
    }

    private func release(_ own: Int) {
        guard own == turn else { return }
        carried = nil
        isLanding = false
        places = []
    }

    /// For a picture and a test: the card hangs here, as if a hand held it.
    func hold(_ id: String, from index: Int, frame: CGRect, at middle: CGPoint, places: [CGRect]) {
        lift(id, from: index, frame: frame, at: CGPoint(x: frame.midX, y: frame.midY), places: places)
        move(to: middle)
    }
}

/// Stands in the scrolled page and moves it while a card is held near an edge. It has the clock of the screen only while a hand
/// holds something.
struct TrainScroller: NSViewRepresentable {
    let hand: TrainHand
    /// The board reads it, so that this view hears when a hand takes something.
    let isCarrying: Bool

    func makeNSView(context: Context) -> Pull { Pull() }
    func updateNSView(_ view: Pull, context: Context) {
        view.hand = hand
        view.pulls(isCarrying)
    }

    static func dismantleNSView(_ view: Pull, coordinator: ()) { view.pulls(false) }

    final class Pull: NSView {
        var hand: TrainHand?
        private var clock: CADisplayLink?
        private var last = 0.0

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        func pulls(_ now: Bool) {
            guard now != (clock != nil) else { return }
            clock?.invalidate()
            clock = nil
            guard now else { return }
            last = 0
            let link = displayLink(target: self, selector: #selector(tick(_:)))
            link.add(to: .main, forMode: .common)
            clock = link
        }

        @objc private func tick(_ link: CADisplayLink) {
            let seconds = last == 0 ? link.duration : link.timestamp - last
            last = link.timestamp
            step(seconds)
        }

        /// How fast the page goes, in points a second: slow at the border of the zone and faster at the edge.
        static func speed(_ y: CGFloat, height: CGFloat) -> CGFloat {
            let zone = min(TrainHand.edge, height / 4)
            func pull(_ into: CGFloat) -> CGFloat { let share = min(1.4, max(0, into) / zone); return share * share * 640 + share * 90 }
            if y < zone { return -pull(zone - y) }
            if y > height - zone { return pull(y - (height - zone)) }
            return 0
        }

        func step(_ seconds: Double) {
            guard let hand, hand.isCarrying else { return }
            hand.swing(seconds)
            guard let scroll = enclosingScrollView, let page = scroll.documentView else { return }
            let clip = scroll.contentView, seen = clip.bounds.height, most = page.frame.height - seen
            guard most > 1 else { return }
            // The finger counts and not the card: a hand knows where its finger is.
            guard let finger = pretends ?? window?.mouseLocationOutsideOfEventStream else { return }
            let top = clip.bounds.minY, y = clip.convert(finger, from: nil).y - top
            let way = Self.speed(y, height: seen) * CGFloat(min(seconds, 1.0 / 30))
            let next = min(most, max(0, top + way))
            guard abs(next - top) > 0.1 else { return }
            clip.scroll(to: NSPoint(x: clip.bounds.minX, y: next))
            scroll.reflectScrolledClipView(clip)
            hand.scrolled(by: next - top)
        }

        /// A test has no pointer and says where the finger is in the window.
        var pretends: NSPoint?
    }
}
