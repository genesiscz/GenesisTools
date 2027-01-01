import GenesisKit
import SwiftUI

/// What the section of the keys reads and does. Each editor makes one for the chosen thing; `now` is read in small views of
/// their own, so that a playing movie does not draw the page again.
@MainActor
public struct KeyHand {
    /// The keys as they are now, nil without any.
    public let track: MotionTrack?
    /// The time that the playhead stands at, held inside the thing's own time.
    public let now: () -> Int64
    /// A time as this window writes it: "0:03.2".
    public let clock: (Int64) -> String
    /// A key here, or away with the one that stands here.
    public let toggle: () -> Void
    public let go: (Int64) -> Void
    public let ease: (Int, MotionEase) -> Void
    /// Takes all keys away. It stays as it is now.
    public let clear: () -> Void

    public init(track: MotionTrack?, now: @escaping () -> Int64, clock: @escaping (Int64) -> String, toggle: @escaping () -> Void, go: @escaping (Int64) -> Void,
                ease: @escaping (Int, MotionEase) -> Void, clear: @escaping () -> Void) {
        (self.track, self.now, self.clock) = (track, now, clock)
        (self.toggle, self.go, self.ease, self.clear) = (toggle, go, ease, clear)
    }
}

/// "Keys over time" on the page of a tool: a key here, the ones beside it, and how this one is reached.
public struct KeySection: View {
    let hand: KeyHand
    let words: String

    /// `words`: what the keys of this kind change, "its place, size, opacity and turn".
    public init(_ hand: KeyHand, changes words: String) { (self.hand, self.words) = (hand, words) }

    public var body: some View {
        let _ = RenderProbe.hit("kit.keySection")
        let count = hand.track?.keys.count ?? 0
        ToolSection("Keys over time") {
            if let track = hand.track, !track.isByHand {
                InspectorNote("It follows the picture, with \(count) places that were measured. A new place ends that.")
                Button("Let it stand still") { hand.clear() }.buttonStyle(EditorKeyStyle(height: 27)).instantTooltip("It stays where it is now").accessibilityIdentifier("editing.keys.clear")
            } else {
                KeyHere(hand: hand)
                InspectorNote(count == 0 ? "Set a key, go on in time, and change \(words). It moves from one key to the next."
                    : count == 1 ? "Go on in time and change \(words). That makes the second key." : "Every change of \(words) is a key where the playhead stands.")
            }
        } trailing: {
            if count > 1, hand.track?.isByHand == true {
                HStack(spacing: 8) {
                    Text(verbatim: Plural.count(count, "key"))
                    IconButton(systemName: "xmark", tooltip: "Take all keys away. It stays as it is now", size: 10, action: hand.clear).accessibilityIdentifier("editing.keys.clear")
                }
            }
        }
    }
}

/// The playhead is read here and not above.
private struct KeyHere: View {
    let hand: KeyHand

    var body: some View {
        let _ = RenderProbe.hit("kit.keyHere")
        let us = hand.now(), at = hand.track?.index(at: us), before = hand.track?.before(us), after = hand.track?.after(us)
        HStack(spacing: 7) {
            if hand.track != nil {
                step("chevron.left", "The key before", before)
            }
            Button(action: hand.toggle) {
                HStack(spacing: 7) {
                    KeyMark.path(at: CGPoint(x: 6, y: 6), radius: 5).stroke(lineWidth: at == nil ? 1.6 : 0).background { if at != nil { KeyMark.path(at: CGPoint(x: 6, y: 6), radius: 5.5).fill() } }.frame(width: 12, height: 12)
                    Text(verbatim: at == nil ? "Key here" : "Key at \(hand.clock(us))").monospacedDigit().lineLimit(1)
                }
            }
            .buttonStyle(EditorKeyStyle(at == nil ? .plain : .main, height: 34, fills: true))
            .instantTooltip(at == nil ? "It is like this at \(hand.clock(us))" : "Take this key away")
            .accessibilityLabel(at == nil ? "Key here" : "Take the key at \(hand.clock(us)) away")
            .accessibilityIdentifier("editing.keys.here")
            if hand.track != nil { step("chevron.right", "The next key", after) }
        }
        // The first key is reached from nowhere.
        if let at, at > 0, let key = hand.track?.keys[at] {
            ToolLine("Comes to it") {
                GenSegmentedTabs("How it comes to this key", items: [.init(MotionEase.smooth, "Softly"), .init(.linear, "Evenly"), .init(.cut, "At once")],
                                 selection: Binding(get: { key.ease ?? .linear }, set: { hand.ease(at, $0) }), minSegmentWidth: 54, identifier: "editing.keys.ease")
            }
        }
    }

    private func step(_ symbol: String, _ words: String, _ key: MotionKey?) -> some View {
        Button { if let key { hand.go(key.atUs) } } label: { Image(systemName: symbol) }.buttonStyle(EditorKeyStyle(height: 34)).disabled(key == nil)
            .instantTooltip(key.map { "\(words), \(hand.clock($0.atUs))" } ?? "No key there").accessibilityLabel(words)
    }
}
