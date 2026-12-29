import AppKit
import GenesisKitEditing
import Observation
import SwiftUI
import XCTest

/// What one step of a playing movie and of a drag costs the main thread. Off unless `EDITING_PERF=1`; each line goes to
/// stdout as `editing.perf …`. The arms run in turn, so a busy Mac hits both.
@MainActor
final class EditingPerfTests: XCTestCase {
    @Observable
    final class Clock: TimelineClock {
        var outUs: Int64 = 0
    }

    @Observable
    final class Blocks {
        var starts: [Int64] = (0..<60).map { Int64($0) * 1_000_000 }
    }

    /// The other way: SwiftUI hands the time to a view that only moves two layers.
    private struct LayerPlayhead: NSViewRepresentable {
        let clock: Clock
        let scale: TimelineScale

        final class Plot: NSView {
            let line = CALayer(), knob = CAShapeLayer()

            override init(frame: NSRect) {
                super.init(frame: frame)
                wantsLayer = true
                for part in [line, knob] { layer?.addSublayer(part) }
                line.backgroundColor = NSColor.red.cgColor
                knob.fillColor = NSColor.red.cgColor
                knob.path = PlayheadKnob().path(in: CGRect(x: 0, y: 0, width: 13, height: 16)).cgPath
            }

            @available(*, unavailable) required init?(coder: NSCoder) { fatalError("not used") }

            func move(to x: CGFloat) {
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                line.frame = CGRect(x: x - 0.75, y: 22, width: 1.5, height: 220)
                knob.frame = CGRect(x: x - 6.5, y: 16, width: 13, height: 16)
                CATransaction.commit()
            }
        }

        func makeNSView(context: Context) -> Plot { Plot() }
        func updateNSView(_ view: Plot, context: Context) { view.move(to: scale.x(clock.outUs)) }
    }

    private struct Lane: View {
        let blocks: Blocks
        let scale: TimelineScale

        var body: some View {
            ZStack(alignment: .topLeading) {
                ForEach(blocks.starts.indices, id: \.self) { index in
                    LaneBlock(.init(width: scale.width(800_000), height: 30, kind: .zoom, label: "Zoom 160%", isSelected: index == 30, rampIn: 5, rampOut: 5),
                              can: [.move, .stretch], actions: .init(tap: {}))
                        .offset(x: scale.x(blocks.starts[index]))
                }
            }
            .frame(width: 1_400, height: 30, alignment: .topLeading)
        }
    }

    private static func mainThreadCPU() -> Double {
        var info = thread_basic_info()
        var count = mach_msg_type_number_t(MemoryLayout<thread_basic_info_data_t>.size / MemoryLayout<integer_t>.size)
        let thread = mach_thread_self()
        defer { mach_port_deallocate(mach_task_self_, thread) }
        let result = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { thread_info(thread, thread_flavor_t(THREAD_BASIC_INFO), $0, &count) }
        }
        guard result == KERN_SUCCESS else { return 0 }
        return Double(info.user_time.seconds + info.system_time.seconds)
            + Double(info.user_time.microseconds + info.system_time.microseconds) / 1_000_000
    }

    /// Milliseconds of the main thread for one step, over 300 steps in a window that nobody sees.
    private func cost(_ view: some View, step: (Int) -> Void) async throws -> Double {
        let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 1_400, height: 260), styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.contentView = NSHostingView(rootView: view)
        window.orderBack(nil)
        defer { window.close() }
        try await Task.sleep(for: .milliseconds(300))
        let before = Self.mainThreadCPU()
        for index in 0..<300 {
            step(index)
            try await Task.sleep(for: .milliseconds(4))
        }
        return (Self.mainThreadCPU() - before) * 1000 / 300
    }

    func testAStepOfThePlayheadAndOfADraggedBlock() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["EDITING_PERF"] == "1", "set EDITING_PERF=1 to measure")
        let scale = TimelineScale(pointsPerSecond: 20)
        var arms: [String: [Double]] = [:]
        for _ in 0..<5 {
            let clock = Clock()
            let tick = { (index: Int) in clock.outUs = Int64(index) * 200_000 }
            arms["playhead, SwiftUI", default: []].append(try await cost(
                TimelinePlayhead(clock: clock, scale: scale, durationUs: 60_000_000, top: 26, bottom: 240, trailing: 28, identifier: "bench", seek: { _ in }), step: tick))
            arms["playhead, layers", default: []].append(try await cost(LayerPlayhead(clock: clock, scale: scale), step: tick))
            let blocks = Blocks()
            arms["one of 60 blocks dragged", default: []].append(try await cost(Lane(blocks: blocks, scale: scale), step: { index in
                blocks.starts[30] = 30_000_000 + Int64(index) * 20_000
            }))
        }
        for (name, values) in arms.sorted(by: { $0.key < $1.key }) {
            let sorted = values.sorted()
            print("editing.perf \(name): p50 \(String(format: "%.3f", sorted[sorted.count / 2])) ms, most \(String(format: "%.3f", sorted.last ?? 0)) ms a step (n=\(sorted.count))")
        }
    }
}
