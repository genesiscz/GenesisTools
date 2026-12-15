import Foundation
import GenesisKitBase

/// A window face's exact argv, written at launch to `~/.genesis-tools/app/faces/<pid>.json`.
///
/// A rebuild kills every face of the replaced bundle and starts the settings window, the hub, a review, the
/// widget and Clicky again with the arguments they had (src/macos/lib/permissions/relaunch.ts). `ps` joins argv with
/// spaces, so a path with a space (`--repo "/x/My Repo"`) cannot be read back from it; this record can.
/// It goes at a normal exit; one left by a SIGTERM is pruned by the next rebuild.
package enum FaceRecord {
    static var directory: URL {
        // `GenesisToolsHome.home()`, as the TS side and the relay journal: a sandboxed GENESIS_TOOLS_HOME holds all three.
        GenesisToolsHome.url("app/faces", isDirectory: true)
    }

    /// The faces that record their argv for a rebuild and keep a link relay in front of them: every face declared a
    /// `window` (AppFaces), never a scripted run.
    static func isWindowFace(_ argv: [String]) -> Bool {
        if argv.contains("--snapshot") || argv.contains("--bench") {
            return false
        }
        return AppFaces.face(firstArgument: argv.first ?? "")?.window == true
    }

    static func encode(pid: Int32, argv: [String], windows: [[String]]? = nil, front: Int? = nil) -> Data? {
        struct Record: Encodable {
            let pid: Int32
            let argv: [String]
            let windows: [[String]]?
            let front: Int?
            let startedAt: String
        }
        return try? JSONEncoder().encode(
            Record(pid: pid, argv: argv, windows: windows, front: front, startedAt: ISO8601DateFormatter().string(from: Date())))
    }

    /// The review process holds every review window: its record lists them all, so a rebuild reopens each one
    /// (`readFaceWindows` in relaunch.ts), not only the launch that started the process. `front` is the index of the
    /// window in front: every window has the process's pid, so only it comes back in front (`readFaceFrontWindows`).
    package static func writeWindows(argv: [String], windows: [[String]], front: Int? = nil) {
        guard !NativePreview.enabled, let data = encode(pid: getpid(), argv: argv, windows: windows, front: front) else { return }
        do {
            try data.write(to: directory.appendingPathComponent("\(getpid()).json"), options: .atomic)
        } catch {
            FileHandle.standardError.write(Data("face record: \(error)\n".utf8))
        }
    }

    /// The argv a running window face recorded at its launch; nil for a process with no record (no window face).
    static func recordedArguments(of pid: Int32) -> [String]? {
        struct Stored: Decodable {
            let argv: [String]
        }
        guard let data = try? Data(contentsOf: directory.appendingPathComponent("\(pid).json")) else { return nil }
        return (try? JSONDecoder().decode(Stored.self, from: data))?.argv
    }

    /// Call once at launch with the arguments after the executable.
    static func write(_ argv: [String]) {
        guard isWindowFace(argv), let data = encode(pid: getpid(), argv: argv) else { return }
        let url = directory.appendingPathComponent("\(getpid()).json")
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try data.write(to: url, options: .atomic)
        } catch {
            FileHandle.standardError.write(Data("face record: \(error)\n".utf8))
            return
        }
        atexit {
            let own = FaceRecord.directory.appendingPathComponent("\(getpid()).json")
            try? FileManager.default.removeItem(at: own)
        }
    }
}
