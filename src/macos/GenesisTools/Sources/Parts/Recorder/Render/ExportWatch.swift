import AVFoundation
import Foundation

/// Tells an export that stands still from a slow one: for a while neither its progress nor its file has moved. It counts
/// looks and not the clock, so that a Mac that slept in between does not count.
struct ExportPulse {
    static let look = Duration.milliseconds(250)
    private let patience: Int
    private var last: (progress: Double, bytes: Int64)?
    private var still = 0

    init(seconds: Double) { patience = Int((seconds / 0.25).rounded(.up)) }

    /// One look; true when it stands still for too long.
    mutating func stands(progress: Double, bytes: Int64) -> Bool {
        if let last, last == (progress, bytes) { still += 1 } else { (last, still) = ((progress, bytes), 0) }
        return still >= patience
    }
}

/// Waits for an export session, and gives up on one that will never answer. The media services of macOS can stop in the
/// middle of an export without a word: no error, no end, and no answer to a cancel (seen in a test run, 29 December 2026).
/// An actor of its own: an export starts and goes on while a window keeps the main thread busy. Only the two closures of
/// the caller run there.
actor ExportWatch {
    enum End: Equatable {
        /// The session says itself how it ended.
        case answered
        /// It stood still at this progress, or did not answer a cancel. Do not ask this session anything: it does not come back.
        case silent(at: Double)
    }

    /// The first picture of a long edit can take a minute on a busy Mac, and so can the last step over a large file.
    static let patience = 180.0
    /// In the middle pictures come all the time, so a shorter silence says the same (74 %, seen 1 January 2027).
    static let patienceMidway = 60.0
    static func isMidway(_ progress: Double) -> Bool { progress > 0 && progress < 0.95 }
    private var waiting: CheckedContinuation<End, Never>?

    func run(_ session: AVAssetExportSession, file: URL, patience: Double = ExportWatch.patience,
             isCancelled: @escaping @MainActor () -> Bool, onProgress: @escaping @MainActor (Double) -> Void) async -> End {
        // Started after the export: a cancel before it starts makes AVFoundation refuse the start.
        let looks = Task {
            var pulse = ExportPulse(seconds: patience), midway = ExportPulse(seconds: min(patience, Self.patienceMidway)), stopping = ExportPulse(seconds: min(10, patience)), isAsked = false, last = 0.0
            // A silent session never comes back from a cancel, and then not from a question about its progress either. So the
            // cancel stands on another thread, and nothing here touches the session after it.
            func cancel() {
                if !isAsked { DispatchQueue.global(qos: .utility).async { session.cancelExport() } }
                isAsked = true
            }
            while !Task.isCancelled {
                try? await Task.sleep(for: ExportPulse.look)
                guard !Task.isCancelled else { return }
                let isStopped = isAsked ? true : await isCancelled()
                if isStopped {
                    cancel()
                    if stopping.stands(progress: 0, bytes: 0) { return self.end(.silent(at: last)) }
                    continue
                }
                let progress = Double(session.progress)
                last = progress
                await onProgress(progress)
                let bytes = (try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? Int64) ?? 0
                let isSilent = pulse.stands(progress: progress, bytes: bytes), isSilentMidway = midway.stands(progress: progress, bytes: bytes)
                if isSilent || isSilentMidway && Self.isMidway(progress) {
                    cancel()
                    return self.end(.silent(at: progress))
                }
            }
        }
        defer { looks.cancel() }
        return await withCheckedContinuation { continuation in
            waiting = continuation
            session.exportAsynchronously { Task { await self.end(.answered) } }
        }
    }

    private func end(_ end: End) {
        waiting?.resume(returning: end)
        waiting = nil
    }
}
