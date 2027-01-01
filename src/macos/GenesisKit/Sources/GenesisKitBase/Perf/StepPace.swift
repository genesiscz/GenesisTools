//
//  StepPace.swift
//
//  How evenly a drag, a scrub or a scroll moves: the gap between one step and the next. A gap well over a frame is a
//  step that the main thread was late for. One line per movement lands in the perf file, so a laggy drag reads from the
//  log alone, without a recording.
//
//  The gap also holds the time in which the hand stood still. Read p50 and p95 for the work, and the largest one only
//  beside a `main busy` line of the same moment.
//

import Foundation

@MainActor
public enum StepPace {
    private struct Movement {
        let started: CFAbsoluteTime
        var last: CFAbsoluteTime
        var gaps: [Double] = []
    }

    /// A movement that nobody ended (a gesture that the system took away) ends here.
    private static let rest = 1.0
    private static var movements: [String: Movement] = [:]
    /// Off where the perf file is off, as in every test; a test of this meter turns it on.
    static var isOn = PerfLog.enabled

    /// One step of the movement called `label`: call it where the hand's new place enters the model.
    public static func step(_ label: String, now: CFAbsoluteTime = CFAbsoluteTimeGetCurrent()) {
        guard isOn else { return }
        if let known = movements[label], now - known.last > rest { end(label) }
        guard var movement = movements[label] else { return movements[label] = Movement(started: now, last: now) }
        movement.gaps.append((now - movement.last) * 1000)
        movement.last = now
        movements[label] = movement
    }

    /// The hand let go. Logs `<label>: <n> steps in <s> s, step gap p50 … p95 … max … ms, <n> over 33 ms` and returns it.
    @discardableResult
    public static func end(_ label: String) -> String? {
        guard let movement = movements.removeValue(forKey: label) else { return nil }
        let line = "\(label): \(summary(gaps: movement.gaps, seconds: movement.last - movement.started))"
        PerfSpans.log(line)
        return line
    }

    /// Pure, so tests and the resize log read it.
    public nonisolated static func summary(gaps: [Double], seconds: Double) -> String {
        let sorted = gaps.sorted()
        func percentile(_ share: Double) -> Int {
            guard !sorted.isEmpty else { return 0 }
            return Int(sorted[min(sorted.count - 1, Int(Double(sorted.count) * share))].rounded())
        }
        let late = gaps.filter { $0 > 33 }.count
        return "\(gaps.count + 1) steps in \(String(format: "%.1f", seconds)) s, "
            + "step gap p50 \(percentile(0.5)) p95 \(percentile(0.95)) max \(Int((sorted.last ?? 0).rounded())) ms, \(late) over 33 ms"
    }
}
