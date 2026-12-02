import AppKit
import GenesisKit
import SwiftUI
import XCTest
@testable import GenesisToolsHub

/// A store with the shape of a busy project: many open handoffs and 169 spotted items, each with its three lines.
@MainActor
private final class ScrollBenchSource: WorkSource {
    let value: WorkSnapshotValue
    init(_ value: WorkSnapshotValue) { self.value = value }
    func projects() async throws -> [String] { [value.project] }
    func detail(ref: String) async throws -> WorkItemDetail { throw WorkSourceError("No detail in the scroll bench") }
    func snapshot(project: String) async throws -> WorkSnapshotValue { value }
    func notify(project: String) async throws -> [WorkNotifyRow] { [] }
    func perform(_ action: WorkScreenAction, project: String) async throws -> WorkActionOutcome {
        WorkActionOutcome(ok: true, message: "")
    }
    func changes() -> AsyncStream<WorkSourceEvent> { AsyncStream { _ in } }

    static func busyProject() -> WorkSnapshotValue {
        let containers = (1...57).map { n in
            WorkContainerValue(ref: String(format: "h_bench%03d", n), type: "handoff", state: "active",
                               title: "Handoff \(n): the review fixes of the stacked pull requests", open: 2, total: 3,
                               members: (1...3).map { t in
                                   WorkRowValue(ref: String(format: "h_bench%03d:t%d", n, t), state: t == 1 ? "done" : "open",
                                                type: "task", title: "Task \(t) of handoff \(n)", slot: "t\(t)")
                               })
        }
        var triage: [WorkTriageValue] = []
        var n = 0
        for (type, count) in [("bug", 48), ("task", 41), ("test", 30), ("cleanup", 26), ("idea", 24)] {
            for i in 1...count {
                n += 1
                triage.append(WorkTriageValue(
                    ref: String(format: "w_bench%04d", n), group: "spotted", type: type, state: "spotted",
                    title: "The \(type) number \(i): a title as long as the ones agents write when they spot something",
                    where: "src/macos/GenesisKit/Sources/GenesisKit/Work/WorkScreenViews.swift:\(100 + n)",
                    why: "Found while reviewing another change; fixing it now would widen that pull request.",
                    userSees: "The list stutters when it scrolls and the row under the pointer flickers.",
                    severity: n % 3 == 0 ? "high" : "medium", spottedBy: "Review agent"))
            }
        }
        return WorkSnapshotValue(project: "Bench", containers: containers, triage: triage)
    }
}

/// What scrolling the Work list costs on the main thread: `WORKSCROLL` lines. Runs only with `WORK_SCROLL_BENCH=1`;
/// `WORK_SCROLL_LIVE=1` reads the project `WORK_SCROLL_PROJECT` (default GenesisTools) from the live service instead
/// of the invented one. The window is the tests' invisible one (alpha 0, below the desktop), so a number here is the
/// direction of a change, not the user's frame time.
@MainActor
final class HubWorkScrollBench: XCTestCase {
    func testScrollCost() async throws {
        let env = ProcessInfo.processInfo.environment
        try XCTSkipUnless(env["WORK_SCROLL_BENCH"] == "1", "set WORK_SCROLL_BENCH=1 to measure")
        HubDefaults.isolate()
        let source: WorkSource = env["WORK_SCROLL_LIVE"] == "1" ? LiveWorkSource() : ScrollBenchSource(ScrollBenchSource.busyProject())
        let screen = WorkScreenModel(source: source)
        screen.project = env["WORK_SCROLL_LIVE"] == "1" ? (env["WORK_SCROLL_PROJECT"] ?? "GenesisTools") : "Bench"
        screen.activate()
        defer { screen.deactivate() }
        let deadline = Date().addingTimeInterval(20)
        while screen.results == nil && Date() < deadline { try await Task.sleep(for: .milliseconds(20)) }
        let rows = try XCTUnwrap(screen.results, screen.failure ?? "no rows")
        let suite = "HubWorkScrollBench.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        let preferences = HubPreferences(defaults: UserDefaults(suiteName: suite)!, broadcasts: false, observeExternalChanges: false)
        let size = NSSize(width: 1400, height: 900)
        let rig = ScrollRig(AnyView(WorkMain(screen: screen, preferences: preferences)
            .frame(width: size.width, height: size.height).environment(\.colorScheme, .dark)), size: size)
        defer { rig.close() }
        rig.settle(2.0)
        let list = try XCTUnwrap(rig.list, "no list scroll view")
        let height = list.documentView?.frame.height ?? 0
        // `WORK_SCROLL_SHOT=<path>.png`: the window at the top of the list, to compare the look of two builds.
        if let shot = env["WORK_SCROLL_SHOT"], let content = rig.window.contentView,
           let bitmap = content.bitmapImageRepForCachingDisplay(in: content.bounds) {
            content.cacheDisplay(in: content.bounds, to: bitmap)
            try bitmap.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: shot))
        }
        print("WORKSCROLL rows containers=\(rows.containers.count) spotted=\(rows.spotted.count) reopened=\(rows.reopened.count) contentHeight=\(Int(height)) viewport=\(Int(list.contentView.bounds.height))")

        RenderProbe.enabled = true
        defer { RenderProbe.enabled = false }
        for label in ["frames-first", "frames-warm"] {
            rig.scroll(list, to: 0)
            rig.settle(0.5)
            _ = RenderProbe.take()
            var frames: [Double] = []
            var y: CGFloat = 0
            while y < height - list.contentView.bounds.height {
                y += 90
                frames.append(rig.frame(list, to: y))
            }
            report(label, frames, RenderProbe.take(), extra: "documentAfter=\(Int(list.documentView?.frame.height ?? 0))")
        }

        rig.scroll(list, to: height / 3)
        rig.settle(0.5)
        _ = RenderProbe.take()
        let point = list.convert(NSPoint(x: 220, y: list.bounds.midY), to: nil)
        var wheel: [Double] = []
        let start = list.contentView.bounds.origin.y
        for _ in 0..<5 {
            wheel += rig.gesture(at: point, dy: -18, steps: 24)
            rig.settle(0.1)
        }
        report("wheel", wheel, RenderProbe.take(), extra: "moved=\(Int(list.contentView.bounds.origin.y - start))")

        // The pointer sweeps down the rows, as it does over a list the reader scrolls with a still hand.
        rig.settle(0.5)
        _ = RenderProbe.take()
        var hover: [Double] = []
        let top = list.convert(NSPoint(x: 220, y: list.bounds.maxY - 10), to: nil).y
        for step in 0..<60 {
            hover.append(rig.move(to: NSPoint(x: 220, y: top - CGFloat(step) * 12)))
        }
        report("hover", hover, RenderProbe.take())

        // A publish of the screen model with the same rows: what each live refresh's flag flip costs.
        rig.settle(0.5)
        _ = RenderProbe.take()
        var publishes: [Double] = []
        for _ in 0..<10 {
            publishes.append(rig.measure { screen.objectWillChange.send() })
            rig.settle(0.05)
        }
        report("publish", publishes, RenderProbe.take())

        // `WORK_SCROLL_SAMPLE=<folder>`: `sample` of this process during wheel gestures, then during publishes.
        if let folder = env["WORK_SCROLL_SAMPLE"] {
            var y: CGFloat = 0
            let frames: () -> Void = {
                y = y + 90 > height - list.contentView.bounds.height ? 0 : y + 90
                _ = rig.frame(list, to: y)
            }
            for (name, work) in [("frames", frames),
                                 ("wheel", { _ = rig.gesture(at: point, dy: -18, steps: 24); rig.scroll(list, to: height / 3) }),
                                 ("publish", { screen.objectWillChange.send(); rig.settle(0.02) })] as [(String, () -> Void)] {
                let sampler = Process()
                sampler.executableURL = URL(fileURLWithPath: "/usr/bin/sample")
                sampler.arguments = ["\(getpid())", "5", "-file", "\(folder)/work-scroll-\(name).txt"]
                try sampler.run()
                rig.settle(0.3)
                let end = Date().addingTimeInterval(5.5)
                while Date() < end { work() }
                sampler.waitUntilExit()
            }
        }
    }

    /// The Spotted section of a busy project builds the rows near the viewport, not all 169, and building a row as the
    /// list scrolls runs no other row's buttons again. A keyboard or routed selection far below the fold still scrolls to
    /// its row, which the lazy stack has not built yet.
    func testTheListBuildsOnlyTheRowsNearTheViewportAndStillScrollsToAFarSelection() async throws {
        HubDefaults.isolate()
        let snapshot = ScrollBenchSource.busyProject()
        let screen = WorkScreenModel(source: ScrollBenchSource(snapshot))
        screen.project = snapshot.project
        screen.activate()
        defer { screen.deactivate() }
        let deadline = Date().addingTimeInterval(5)
        while screen.results == nil && Date() < deadline { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertNotNil(screen.results, screen.failure ?? "no rows")
        let suite = "HubWorkScrollBench.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        let preferences = HubPreferences(defaults: UserDefaults(suiteName: suite)!, broadcasts: false, observeExternalChanges: false)
        let size = NSSize(width: 1400, height: 900)
        RenderProbe.enabled = true
        defer { RenderProbe.enabled = false }
        _ = RenderProbe.take()
        let rig = ScrollRig(AnyView(WorkMain(screen: screen, preferences: preferences)
            .frame(width: size.width, height: size.height).environment(\.colorScheme, .dark)), size: size)
        defer { rig.close() }
        rig.settle(1.5)
        let built = RenderProbe.take()["work.row.body", default: 0]
        XCTAssertGreaterThan(built, 0, "the list must draw its first rows")
        XCTAssertLessThan(built, 60, "the 169 spotted rows must not all be built for one screen of them")

        let list = try XCTUnwrap(rig.list, "no list scroll view")
        for step in 1...20 { _ = rig.frame(list, to: CGFloat(step) * 90) }
        let scrolled = RenderProbe.take()
        XCTAssertLessThanOrEqual(scrolled["work.reasonButton.body", default: 0], scrolled["work.row.body", default: 0] + 4,
                                 "a row built while scrolling must not run the buttons of the rows already on screen: \(scrolled)")

        let last = try XCTUnwrap(screen.results?.spotted.last?.ref)
        screen.select(last)
        rig.settle(1.0)
        let shown = list.contentView.bounds
        let document = try XCTUnwrap(list.documentView)
        XCTAssertGreaterThan(shown.maxY, document.frame.height * 0.8,
                             "selecting the last spotted row must scroll near the end (shown \(shown), document \(document.frame.height))")
    }

    private func report(_ label: String, _ costs: [Double], _ counts: [String: Int], extra: String = "") {
        guard !costs.isEmpty else { return print("WORKSCROLL \(label) no frames") }
        let sorted = costs.sorted()
        let p50 = sorted[sorted.count / 2]
        let p95 = sorted[min(sorted.count - 1, Int(Double(sorted.count) * 0.95))]
        let counted = counts.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: " ")
        print(String(format: "WORKSCROLL %@ n=%d total=%.1f p50=%.2f p95=%.2f max=%.2f over8ms=%d %@ %@", label, costs.count,
                     costs.reduce(0, +), p50, p95, sorted.last ?? 0, costs.filter { $0 > 8.3 }.count, extra, counted))
    }
}

/// The tests' invisible window, its run loop and its events (the pattern of GenesisKit's SessionTranscriptScrollTests).
@MainActor
private final class ScrollRig {
    let window: NSWindow

    init(_ view: AnyView, size: NSSize) {
        _ = NSApplication.shared
        window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                          styleMask: [.titled, .closable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: view)
        window.alphaValue = 0
        window.hasShadow = false
        window.acceptsMouseMovedEvents = true
        window.collectionBehavior = [.transient, .ignoresCycle, .stationary]
        window.level = .init(rawValue: Int(CGWindowLevelForKey(.desktopWindow)) - 1)
        window.orderFrontRegardless()
    }

    func close() { window.orderOut(nil); window.close() }

    func settle(_ seconds: TimeInterval) {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end { pump(until: min(end, Date().addingTimeInterval(0.01))) }
    }

    func pump(until deadline: Date) {
        while let event = NSApp.nextEvent(matching: .any, until: nil, inMode: .default, dequeue: true) { NSApp.sendEvent(event) }
        repeat { RunLoop.main.run(mode: .default, before: deadline) } while Date() < deadline
    }

    /// The Work list's scroll view: the one with the tallest document.
    var list: NSScrollView? {
        var found: [NSScrollView] = []
        var stack = [window.contentView?.superview ?? window.contentView].compactMap { $0 }
        while let view = stack.popLast() {
            if let scroll = view as? NSScrollView { found.append(scroll) }
            stack.append(contentsOf: view.subviews)
        }
        return found.max { ($0.documentView?.frame.height ?? 0) < ($1.documentView?.frame.height ?? 0) }
    }

    func scroll(_ list: NSScrollView, to y: CGFloat) {
        list.contentView.scroll(to: NSPoint(x: 0, y: max(0, y)))
        list.reflectScrolledClipView(list.contentView)
    }

    /// Main-thread CPU of one display frame of a scroll to `y`, with 8 ms of run loop after it.
    func frame(_ list: NSScrollView, to y: CGFloat) -> Double {
        measure {
            scroll(list, to: y)
            window.contentView?.layoutSubtreeIfNeeded()
            window.displayIfNeeded()
        }
    }

    /// Main-thread CPU of `work` and the 8 ms of run loop after it.
    func measure(_ work: () -> Void) -> Double {
        let start = cpu()
        work()
        pump(until: Date().addingTimeInterval(0.008))
        window.contentView?.layoutSubtreeIfNeeded()
        window.displayIfNeeded()
        return cpu() - start
    }

    /// A trackpad gesture at `point`: began, `steps` changed events, ended, one per 8 ms frame.
    func gesture(at point: NSPoint, dy: Int32, steps: Int) -> [Double] {
        let phases: [(CGScrollPhase, Int32)] = [(.began, dy)] + Array(repeating: (.changed, dy), count: steps) + [(.ended, 0)]
        return phases.compactMap { phase, delta in
            guard let event = wheel(at: point, dy: delta, phase: phase) else { return nil }
            return measure { NSApp.postEvent(event, atStart: false); pump(until: Date()) }
        }
    }

    /// One pointer move to `point` (window coordinates).
    func move(to point: NSPoint) -> Double {
        guard let event = NSEvent.mouseEvent(with: .mouseMoved, location: point, modifierFlags: [],
                                             timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                             context: nil, eventNumber: 0, clickCount: 0, pressure: 0) else { return 0 }
        return measure { NSApp.postEvent(event, atStart: false); pump(until: Date()) }
    }

    private func wheel(at point: NSPoint, dy: Int32, phase: CGScrollPhase) -> NSEvent? {
        guard let mouse = NSEvent.mouseEvent(with: .mouseMoved, location: point, modifierFlags: [],
                                             timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                             context: nil, eventNumber: 0, clickCount: 0, pressure: 0),
              let cg = mouse.cgEvent else { return nil }
        cg.type = .scrollWheel
        cg.setIntegerValueField(.scrollWheelEventDeltaAxis1, value: Int64(dy.signum()))
        cg.setIntegerValueField(.scrollWheelEventPointDeltaAxis1, value: Int64(dy))
        cg.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis1, value: Double(dy))
        cg.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
        cg.setIntegerValueField(.scrollWheelEventScrollPhase, value: Int64(phase.rawValue))
        cg.setIntegerValueField(.scrollWheelEventMomentumPhase, value: 0)
        return NSEvent(cgEvent: cg)
    }

    private func cpu() -> Double {
        var time = timespec()
        clock_gettime(CLOCK_THREAD_CPUTIME_ID, &time)
        return Double(time.tv_sec) * 1000 + Double(time.tv_nsec) / 1_000_000
    }
}
