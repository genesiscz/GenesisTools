import SwiftUI
import XCTest
@testable import GenesisKitBase

/// A page comes part by part, and nothing of it is missing, twice or older than it says.
@MainActor
final class BuildTurnsTests: XCTestCase {
    /// What was built, in its order.
    @MainActor private final class Built {
        /// The pass of the run loop in which each one came.
        private(set) var passes: [Int] = []
        var pass = 0
        var names: [String] = [] { didSet { passes.append(pass) } }
    }

    // Not private: the macro writes an extension beside it.
    @MainActor @Observable final class Page {
        var id: String
        var isAtOnce = false
        var parts: [Int]
        init(_ id: String = "", parts: [Int] = []) { (self.id, self.parts) = (id, parts) }
    }

    private struct Part: View {
        let name: String
        let built: Built
        var body: some View { Text(name).onAppear { built.names.append(name) } }
    }

    private struct Swap: View {
        let page: Page
        let built: Built
        let turns: BuildTurns
        var body: some View { SwapsInTurn(page.id, place: 0, isAtOnce: page.isAtOnce, turns: turns) { Part(name: page.id, built: built) } }
    }

    private struct Long: View {
        let page: Page
        let built: Built
        let turns: BuildTurns
        var body: some View { VStack(spacing: 0) { PartsInTurns(atOnce: 2, place: 0, turns: turns) { ForEach(page.parts, id: \.self) { Part(name: "\($0)", built: built) } } } }
    }

    private func hosted(_ view: some View) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 400), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: view)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        return window
    }

    private func until(_ ready: () -> Bool) {
        let end = Date(timeIntervalSinceNow: 3)
        while !ready(), Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.005)) }
    }

    func testOnePartGoesInEachPassTheLowestPlaceFirst() {
        let turns = BuildTurns()
        var order: [String] = [], passes: [Int] = [], pass = 0
        let wake = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.afterWaiting.rawValue, true, 0) { _, _ in pass += 1 }
        CFRunLoopAddObserver(CFRunLoopGetMain(), wake, .commonModes)
        defer { CFRunLoopRemoveObserver(CFRunLoopGetMain(), wake, .commonModes) }
        for (place, name) in [(3, "below"), (1, "desk"), (0, "page"), (3, "last")] {
            turns.wait(place) { (order, passes) = (order + [name], passes + [pass]) }
        }
        XCTAssertEqual(order, [], "nothing is built in the pass that asks")
        until { order.count == 4 }
        XCTAssertEqual(order, ["page", "desk", "below", "last"])
        XCTAssertEqual(Set(passes).count, 4, "a key or a click comes between two parts")
    }

    /// A task that opens a panel runs a loop inside a job of the main queue, and that queue gives nothing out meanwhile.
    func testAPartIsBuiltInALoopInsideAJobOfTheMainQueue() {
        let turns = BuildTurns(), asked = expectation(description: "the job")
        var isBuilt = false
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                turns.wait(0) { isBuilt = true }
                RunLoop.main.run(until: Date().addingTimeInterval(0.3))
                XCTAssertTrue(isBuilt)
                asked.fulfill()
            }
        }
        wait(for: [asked], timeout: 3)
    }

    func testThePartBeforeStandsUntilItsTurnAndTheNewestOneWins() {
        let built = Built(), page = Page("a"), turns = BuildTurns()
        let window = hosted(Swap(page: page, built: built, turns: turns))
        defer { window.close() }
        XCTAssertEqual(built.names, ["a"], "the first one is there at once")
        page.id = "b"
        window.contentView?.layoutSubtreeIfNeeded()
        XCTAssertEqual(built.names, ["a"], "nothing goes away before the next one comes")
        page.id = "c"
        until { built.names.last == "c" }
        XCTAssertEqual(built.names, ["a", "c"], "the one in between was never wanted")
    }

    func testAPartThatMayNotStandGoesAtOnce() {
        let built = Built(), page = Page("a"), turns = BuildTurns()
        let window = hosted(Swap(page: page, built: built, turns: turns))
        defer { window.close() }
        page.id = "b"
        window.contentView?.layoutSubtreeIfNeeded()
        (page.id, page.isAtOnce) = ("other clip", true)
        window.contentView?.layoutSubtreeIfNeeded()
        XCTAssertEqual(built.names, ["a", "other clip"])
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        XCTAssertEqual(built.names, ["a", "other clip"], "the turn that waited changes nothing any more")
    }

    func testAPartWithAGroundComesAPassLater() {
        let built = Built(), turns = BuildTurns()
        let window = hosted(BuiltInTurn(place: 0, turns: turns) { Part(name: "stage", built: built) } waiting: { Part(name: "ground", built: built) })
        defer { window.close() }
        XCTAssertEqual(built.names, ["ground"])
        until { built.names.count == 2 }
        XCTAssertEqual(built.names, ["ground", "stage"])
        XCTAssertTrue(turns.isDone)
    }

    func testALongPageHasItsFirstPartsAtOnceAndThenEveryOther() throws {
        guard #available(macOS 15, *) else { throw XCTSkip("the whole page comes at once") }
        let built = Built(), page = Page(parts: Array(0..<9)), turns = BuildTurns()
        // Counted in passes and not in looks: on a busy Mac several passes fit between two looks of this test.
        let round = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeTimers.rawValue, true, 0) { _, _ in built.pass += 1 }
        CFRunLoopAddObserver(CFRunLoopGetMain(), round, .commonModes)
        defer { CFRunLoopRemoveObserver(CFRunLoopGetMain(), round, .commonModes) }
        let window = hosted(Long(page: page, built: built, turns: turns))
        defer { window.close() }
        XCTAssertEqual(built.names.sorted(), ["0", "1"])
        until { built.names.count == 9 }
        // One turn builds one part (the first test of this class); on a busy Mac SwiftUI shows several of them in one draw.
        XCTAssertGreaterThan(Set(built.passes.dropFirst(2)).count, 1, "the rest is not one long pass: \(built.passes)")
        XCTAssertFalse(built.passes.dropFirst(2).contains(built.passes[0]), "nothing of the rest came with the first ones")
        XCTAssertEqual(built.names.sorted(), (0..<9).map(String.init), "each of them once")
        until { turns.isDone }
        // What a choice adds later is there in the same pass.
        page.parts = [0, 1, 20] + Array(2..<9) + [21]
        window.contentView?.layoutSubtreeIfNeeded()
        XCTAssertEqual(Set(built.names.dropFirst(9)), ["20", "21"])
    }
}
