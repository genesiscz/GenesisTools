import Foundation
import GenesisKitVideo
import GenesisToolsHost

// GenesisTools --sense <movie> --passes voice,sounds,face,points [--from <s>] [--to <s>] [--sample <n>] [--max-load <percent>]
//   [--points <name>:<x>,<y>,<s>[;...]] [--area <x>,<y>,<width>,<height>]
//   Reads a part of a movie into numbers over time and prints JSON lines: a "movie" line, then "voice" lines (pieces of
//   the level, the pitch and its sureness, 50 a second), one "sounds" line (how much each 1.5 s are like laughter and like
//   music) and one "frame" line for each picture with the faces in it,
//   "progress" lines and a "done" line, or one "error" line and exit 1. src/video/measure/sensors/native.ts reads them.
//   The pass "points" follows the named places (pixels) and corners of the background inside --area: one "followed" line
//   with the names, then one "points" line for each picture. --sample reads only so many pictures, spread over the part.
//   No window, and it says nothing about what a number means.
// GenesisTools --sense --serve
//   Many films with one start of the app. Each line of the input is {"args": [the arguments above], "out": <file>}. The
//   lines of the pass go into the file, and then one line answers: {} or {"error": <why>}. It ends with its input.
package func runSense(_ args: [String]) -> Never {
    if args == ["--serve"] { serveSense() }
    let lines = ScanLines { AnswerPipe.write($0) }
    guard let request = SenseRequest(args) else {
        lines.write(["type": "error", "error": "--sense needs a movie and --passes \(SenseRequest.passNames)"])
        exit(64)
    }

    Task.detached(priority: .utility) {
        do {
            try await request.run(lines)
            exit(0)
        } catch {
            HubPerf.log("sense failed: \(error.localizedDescription)")
            lines.write(["type": "error", "error": error.localizedDescription])
            exit(1)
        }
    }
    dispatchMain()
}

private struct ServedRequest: Decodable {
    let args: [String]
    let out: String

    /// Why it could not be read; nil: the file has every line.
    func run() async -> String? {
        guard let request = SenseRequest(args) else { return "--sense needs a movie and --passes \(SenseRequest.passNames)" }
        guard FileManager.default.createFile(atPath: out, contents: nil), let file = FileHandle(forWritingAtPath: out) else {
            return "\(out) cannot be written"
        }
        defer { try? file.close() }
        do {
            // A line that did not get into the file is missed by the reader, which wants the last one, "done".
            try await request.run(ScanLines { try? file.write(contentsOf: $0) })
            return nil
        } catch { return error.localizedDescription }
    }
}

private func serveSense() -> Never {
    let answers = ScanLines { AnswerPipe.write($0) }
    Task.detached(priority: .utility) {
        while let line = readLine() {
            let asked = try? JSONDecoder().decode(ServedRequest.self, from: Data(line.utf8))
            if let why = await asked?.run() ?? (asked == nil ? "the request has no \"args\" and \"out\"" : nil) {
                HubPerf.log("sense failed: \(why)")
                answers.write(["error": why])
            } else { answers.write([:]) }
        }
        exit(0)
    }
    dispatchMain()
}
