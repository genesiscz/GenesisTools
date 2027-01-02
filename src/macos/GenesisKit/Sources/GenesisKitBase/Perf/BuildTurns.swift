//
//  BuildTurns.swift
//
//  A page that SwiftUI builds whole holds the main thread for as long as all of it takes: 359 ms for the captions of a clip,
//  half of it for sections under the edge that nobody sees yet. A key, a click and the next frame wait meanwhile. Here the
//  parts of a page come one after the other, each in a pass of the run loop of its own, and what a person looks at first
//  comes first. The sum stays about the same; the longest pass is what a person feels.
//

import SwiftUI

/// The parts that wait to be built. One of them goes in each pass of the run loop.
@MainActor
public final class BuildTurns {
    public static let shared = BuildTurns()

    private var waiting: [(place: Int, build: @MainActor () -> Void)] = []
    private var isDue = false
    /// The pass before has sent its frame by then, and no eye sees it.
    private static let rest = 0.002

    init() {}

    /// Nothing waits. A page that was just laid out is whole when this stays so after another pass; for a picture and a test.
    public var isDone: Bool { waiting.isEmpty }

    /// Runs `build` in a later pass. The lowest `place` goes first, and of the same place the one that came first.
    public func wait(_ place: Int, _ build: @escaping @MainActor () -> Void) {
        waiting.append((place, build))
        plan()
    }

    private func plan() {
        guard !isDue, !waiting.isEmpty else { return }
        isDue = true
        // A timer of the run loop and not the main queue: a panel or a menu that was opened from a task runs a loop inside a job
        // of that queue, and the queue gives nothing out until the job ends. The page would stay half built behind it.
        let timer = Timer(timeInterval: Self.rest, repeats: false) { [self] _ in MainActor.assumeIsolated { next() } }
        RunLoop.main.add(timer, forMode: .common)
    }

    private func next() {
        isDue = false
        guard let index = waiting.indices.min(by: { (waiting[$0].place, $0) < (waiting[$1].place, $1) }) else { return }
        waiting.remove(at: index).build()
        plan()
    }
}

/// A part of a window that changes with `id`, one pass after the rest of the window did. Until then the one of before stands
/// there, so that nothing blinks, and it is never the wrong one for longer than a frame or two.
public struct SwapsInTurn<ID: Hashable, Content: View>: View {
    private let id: ID
    private let place: Int
    private let isAtOnce: Bool
    private let turns: BuildTurns
    private let content: Content
    @State private var shown: ID
    @State private var before = Before()

    /// The last content of the `id` that is shown. A class, because a body writes it.
    @MainActor private final class Before {
        var content: Content?
        var wanted: ID?
    }

    /// - place: which part goes first when several wait.
    /// - isAtOnce: the one of before must not stand any longer, as when it belongs to another clip.
    public init(_ id: ID, place: Int, isAtOnce: Bool = false, turns: BuildTurns = .shared, @ViewBuilder content: () -> Content) {
        (self.id, self.place, self.isAtOnce, self.turns) = (id, place, isAtOnce, turns)
        self.content = content()
        _shown = State(initialValue: id)
    }

    public var body: some View {
        let isNow = shown == id || isAtOnce, stands = note(isNow)
        // A stack and no group: the id is on one view, whatever the content is.
        ZStack { isNow ? content : stands ?? content }
            .id(isNow ? id : shown)
            .onChange(of: id) { _, next in
                if isAtOnce { return shown = next }
                turns.wait(place) { if let wanted = before.wanted { shown = wanted } }
            }
    }

    private func note(_ isNow: Bool) -> Content? {
        before.wanted = id
        if isNow { before.content = content }
        return before.content
    }
}

/// A part that is built one pass after the rest of its page. `waiting` has its place until then: a ground in the same colour.
public struct BuiltInTurn<Waiting: View, Content: View>: View {
    private let place: Int
    private let turns: BuildTurns
    private let waiting: Waiting
    private let content: Content
    @State private var isBuilt = false

    public init(place: Int, turns: BuildTurns = .shared, @ViewBuilder content: () -> Content, @ViewBuilder waiting: () -> Waiting) {
        (self.place, self.turns) = (place, turns)
        (self.waiting, self.content) = (waiting(), content())
    }

    public var body: some View {
        ZStack {
            if isBuilt { content } else { waiting.onAppear { turns.wait(place) { isBuilt = true } } }
        }
    }
}

/// The parts of a long page: the first ones at once, the others under them pass by pass, several small ones in one. A part
/// that comes later, because something was chosen, is there at once. Before macOS 15 the whole page comes at once.
public struct PartsInTurns<Content: View>: View {
    private let place: Int
    private let turns: BuildTurns
    private let content: Content
    @State private var built: Int
    @State private var pace = Pace()

    /// How many parts fit into one pass, by what the last pass cost.
    @MainActor private final class Pace {
        var count = 1
        var began: CFAbsoluteTime?

        func measure() {
            guard let began else { return }
            let took = (CFAbsoluteTimeGetCurrent() - began) * 1000
            count = took < 6 ? min(8, count * 2) : took > 14 ? max(1, count / 2) : count
        }
    }

    public init(atOnce: Int, place: Int, turns: BuildTurns = .shared, @ViewBuilder content: () -> Content) {
        (self.place, self.turns) = (place, turns)
        self.content = content()
        _built = State(initialValue: atOnce)
    }

    public var body: some View {
        if #available(macOS 15, *) {
            Group(subviews: content) { parts in
                ForEach(parts.prefix(built)) { $0 }
                if built < parts.count {
                    // The id is the outermost one: another count is another mark, and only a new mark appears.
                    Color.clear.frame(height: 0).accessibilityHidden(true).onAppear { wait(all: parts.count) }.id(built)
                }
            }
        } else { content }
    }

    private func wait(all: Int) {
        pace.measure()
        turns.wait(place) {
            pace.began = CFAbsoluteTimeGetCurrent()
            built = built + pace.count >= all ? .max : built + pace.count
        }
    }
}
