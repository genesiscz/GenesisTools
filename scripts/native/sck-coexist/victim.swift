// A ScreenCaptureKit stream of the main display that reports how it ends: the stand-in for another app's screen share.
//
//   victim [--label NAME] [--fps 5] [--seconds N]
//
// One JSON line per event on stdout, each with "event", "t" (epoch ms), "pid" and "label":
//   started  the stream runs; names the display, this executable and the responsible process (TCC and replayd
//            attribute the stream to it, so it must not be the process the aggressor runs under)
//   frame    once a second: the sample buffers of the last second ("frames") and the complete ones among them
//   stopped  ScreenCaptureKit ended the stream on its own: SCStreamError "code", "domain", "message"; then exit 3
//   ending   SIGTERM, SIGINT or --seconds asked it to end; "ended" follows after stopCapture, then exit 0
//   failed   the stream never started (no permission, no display); then exit 2
import CoreMedia
import Darwin
import Foundation
import ScreenCaptureKit

struct Options {
    var label = "victim"
    var fps = 5
    var seconds: Double?
}

func parseOptions() -> Options {
    var options = Options()
    var args = CommandLine.arguments.dropFirst()

    while let flag = args.popFirst() {
        guard let value = args.popFirst() else {
            FileHandle.standardError.write(Data("missing a value for \(flag)\n".utf8))
            exit(64)
        }

        switch flag {
        case "--label":
            options.label = value
        case "--fps":
            guard let fps = Int(value), fps >= 1, fps <= Int(CMTimeScale.max) else {
                FileHandle.standardError.write(Data("--fps needs a whole number from 1 to \(CMTimeScale.max)\n".utf8))
                exit(64)
            }

            options.fps = fps
        case "--seconds":
            guard let seconds = Double(value), seconds >= 0, seconds <= 86_400 else {
                FileHandle.standardError.write(Data("--seconds needs a number from 0 to 86400\n".utf8))
                exit(64)
            }

            options.seconds = seconds
        default:
            FileHandle.standardError.write(Data("unknown option \(flag)\n".utf8))
            exit(64)
        }
    }

    return options
}

let options = parseOptions()
let emitLock = NSLock()

func emit(_ event: String, _ fields: [String: Any] = [:]) {
    var row = fields
    row["event"] = event
    row["t"] = Int64((Date().timeIntervalSince1970 * 1000).rounded())
    row["pid"] = Int(getpid())
    row["label"] = options.label

    guard let data = try? JSONSerialization.data(withJSONObject: row, options: [.sortedKeys]) else {
        return
    }

    emitLock.lock()
    FileHandle.standardOutput.write(data + Data("\n".utf8))
    emitLock.unlock()
}

func executablePath(_ pid: pid_t) -> String? {
    var buffer = [CChar](repeating: 0, count: 4096)
    let length = proc_pidpath(pid, &buffer, UInt32(buffer.count))
    return length > 0 ? String(cString: buffer) : nil
}

/// The process macOS holds responsible for this one (a private libSystem call; nil when it is missing).
func responsiblePid() -> pid_t? {
    typealias Responsible = @convention(c) (pid_t) -> pid_t
    guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid") else {
        return nil
    }

    return unsafeBitCast(symbol, to: Responsible.self)(getpid())
}

final class Victim: NSObject, SCStreamDelegate, SCStreamOutput {
    private let lock = NSLock()
    private var frames = 0
    private var complete = 0
    private var stream: SCStream?
    private var ending = false
    private var ticker: DispatchSourceTimer?
    private let sampleQueue = DispatchQueue(label: "victim.samples")

    func start() async {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            let mainId = CGMainDisplayID()

            guard let display = content.displays.first(where: { $0.displayID == mainId }) ?? content.displays.first else {
                emit("failed", ["message": "ScreenCaptureKit listed no display"])
                exit(2)
            }

            let configuration = SCStreamConfiguration()
            configuration.width = max(2, display.width / 2)
            configuration.height = max(2, display.height / 2)
            configuration.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(options.fps))
            configuration.queueDepth = 3
            configuration.showsCursor = false
            let stream = SCStream(
                filter: SCContentFilter(display: display, excludingWindows: []),
                configuration: configuration,
                delegate: self
            )
            try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: sampleQueue)
            try await stream.startCapture()
            self.stream = stream
            let responsible = responsiblePid()
            emit("started", [
                "displayId": Int(display.displayID),
                "exe": executablePath(getpid()) ?? "",
                "responsiblePid": responsible.map { Int($0) } ?? -1,
                "responsiblePath": responsible.flatMap { executablePath($0) } ?? "",
            ])
            startTicker()
        } catch {
            let failure = error as NSError
            emit("failed", ["code": failure.code, "domain": failure.domain, "message": failure.localizedDescription])
            exit(2)
        }
    }

    private func startTicker() {
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + 1, repeating: 1)
        timer.setEventHandler { [weak self] in
            self?.tick()
        }
        timer.resume()
        ticker = timer
    }

    private func tick() {
        lock.lock()
        let counted = (frames, complete)
        frames = 0
        complete = 0
        lock.unlock()
        emit("frame", ["frames": counted.0, "complete": counted.1])
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen else {
            return
        }

        var isComplete = false
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false)
            as? [[SCStreamFrameInfo: Any]],
            let raw = attachments.first?[.status] as? Int,
            SCFrameStatus(rawValue: raw) == .complete
        {
            isComplete = true
        }

        lock.lock()
        frames += 1
        if isComplete {
            complete += 1
        }
        lock.unlock()
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        let failure = error as NSError
        let fields: [String: Any] = ["code": failure.code, "domain": failure.domain, "message": failure.localizedDescription]

        lock.lock()
        let isEnding = ending
        lock.unlock()

        if isEnding {
            emit("stopped-while-ending", fields)
            return
        }

        emit("stopped", fields)
        exit(3)
    }

    private func claimEnding() -> Bool {
        lock.lock()
        defer { lock.unlock() }

        if ending {
            return false
        }

        ending = true
        return true
    }

    func end(reason: String) async {
        // SIGTERM, SIGINT and --seconds can arrive together on separate tasks: one of them claims the shutdown.
        guard claimEnding() else {
            return
        }

        ticker?.cancel()
        emit("ending", ["reason": reason])

        if let stream {
            try? await stream.stopCapture()
        }

        emit("ended", ["reason": reason])
        exit(0)
    }
}

setvbuf(stdout, nil, _IOLBF, 0)
let victim = Victim()
var signalSources: [DispatchSourceSignal] = []

for number in [SIGTERM, SIGINT] {
    signal(number, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
    source.setEventHandler {
        Task { await victim.end(reason: number == SIGTERM ? "SIGTERM" : "SIGINT") }
    }
    source.resume()
    signalSources.append(source)
}

if let seconds = options.seconds {
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds) {
        Task { await victim.end(reason: "seconds") }
    }
}

Task { await victim.start() }
dispatchMain()
