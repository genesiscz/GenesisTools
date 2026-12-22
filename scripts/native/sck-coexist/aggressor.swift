// One piece-boundary step of a recorder, on its own, so a run can tell which step ends another app's stream.
//
//   aggressor list               list SCShareableContent once, wait --list-wait-sec (3), exit; no stream
//   aggressor stop-then-exit     start a stream, wait --stream-sec (5), stopCapture, wait --after-stop-sec (5), exit
//   aggressor exit-without-stop  start a stream, wait --stream-sec (5), exit with the stream still open
//
// One JSON line per step on stdout, each with "event", "t" (epoch ms) and "pid": "spawned", "listed", "started",
// "stopping", "stopped-own", "exiting". "exiting" is the last line before exit(0). A failure prints "failed" and
// exits 2.
import CoreMedia
import Darwin
import Foundation
import ScreenCaptureKit

enum Mode: String {
    case list
    case stopThenExit = "stop-then-exit"
    case exitWithoutStop = "exit-without-stop"
}

struct Options {
    var mode = Mode.list
    var listWaitSec = 3.0
    var streamSec = 5.0
    var afterStopSec = 5.0
}

func parseOptions() -> Options {
    var options = Options()
    var args = CommandLine.arguments.dropFirst()

    guard let first = args.popFirst(), let mode = Mode(rawValue: first) else {
        FileHandle.standardError.write(Data("usage: aggressor list|stop-then-exit|exit-without-stop [--stream-sec S]\n".utf8))
        exit(64)
    }

    options.mode = mode

    while let flag = args.popFirst() {
        // The upper bound keeps the nanoseconds inside UInt64 (`pause`); NaN and infinity fail both comparisons.
        guard let raw = args.popFirst(), let value = Double(raw), value >= 0, value <= 86_400 else {
            FileHandle.standardError.write(Data("\(flag) needs a number of seconds from 0 to 86400\n".utf8))
            exit(64)
        }

        switch flag {
        case "--list-wait-sec":
            options.listWaitSec = value
        case "--stream-sec":
            options.streamSec = value
        case "--after-stop-sec":
            options.afterStopSec = value
        default:
            FileHandle.standardError.write(Data("unknown option \(flag)\n".utf8))
            exit(64)
        }
    }

    return options
}

func emit(_ event: String, _ fields: [String: Any] = [:]) {
    var row = fields
    row["event"] = event
    row["t"] = Int64((Date().timeIntervalSince1970 * 1000).rounded())
    row["pid"] = Int(getpid())

    guard let data = try? JSONSerialization.data(withJSONObject: row, options: [.sortedKeys]) else {
        return
    }

    FileHandle.standardOutput.write(data + Data("\n".utf8))
}

func fail(_ error: Error) -> Never {
    let failure = error as NSError
    emit("failed", ["code": failure.code, "domain": failure.domain, "message": failure.localizedDescription])
    exit(2)
}

final class Sink: NSObject, SCStreamOutput, SCStreamDelegate {
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {}

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        let failure = error as NSError
        emit("own-stream-stopped", ["code": failure.code, "domain": failure.domain])
    }
}

func pause(_ seconds: Double) async {
    try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
}

let options = parseOptions()
let sink = Sink()

func run() async {
    emit("spawned", ["mode": options.mode.rawValue])
    let content: SCShareableContent

    do {
        content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    } catch {
        fail(error)
    }

    emit("listed", ["displays": content.displays.count, "windows": content.windows.count])

    if options.mode == .list {
        await pause(options.listWaitSec)
        emit("exiting")
        exit(0)
    }

    let mainId = CGMainDisplayID()

    guard let display = content.displays.first(where: { $0.displayID == mainId }) ?? content.displays.first else {
        emit("failed", ["message": "ScreenCaptureKit listed no display"])
        exit(2)
    }

    let configuration = SCStreamConfiguration()
    configuration.width = max(2, display.width / 2)
    configuration.height = max(2, display.height / 2)
    configuration.minimumFrameInterval = CMTime(value: 1, timescale: 5)
    let stream = SCStream(
        filter: SCContentFilter(display: display, excludingWindows: []),
        configuration: configuration,
        delegate: sink
    )

    do {
        try stream.addStreamOutput(sink, type: .screen, sampleHandlerQueue: DispatchQueue(label: "aggressor.samples"))
        try await stream.startCapture()
    } catch {
        fail(error)
    }

    emit("started", ["displayId": Int(display.displayID)])
    await pause(options.streamSec)

    if options.mode == .stopThenExit {
        emit("stopping")

        do {
            try await stream.stopCapture()
        } catch {
            fail(error)
        }

        emit("stopped-own")
        await pause(options.afterStopSec)
    }

    emit("exiting")
    exit(0)
}

setvbuf(stdout, nil, _IOLBF, 0)
Task { await run() }
dispatchMain()
