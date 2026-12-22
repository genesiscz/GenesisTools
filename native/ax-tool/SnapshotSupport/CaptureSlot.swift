import Darwin
import Foundation

/// A program path of its own for each process that takes pictures at the same time.
///
/// macOS knows a capture client by the path of its program (`RecorderExecutable` has the measurements). Two processes
/// from one path push each other out: with two that took a picture every 60 ms, all 30 requests were lost, and from two
/// paths none was (macOS 27.2, 2026-12-22). A recorder makes a copy for itself and deletes it. A look at a window takes
/// a fifth of a second, and macOS checks a new program for longer than that after its start, so these copies stay.
public enum CaptureSlot {
    /// `<number>:<descriptor of its lock>`, for the program that a process continues in.
    public static let environmentKey = "AX_TOOL_CAPTURE_SLOT"
    public static let count = 12

    public struct Taken: Equatable {
        /// 0 is the program itself. The others are its copies.
        public let number: Int
        /// The lock lives as long as this stays open, so it ends with the process.
        public let descriptor: Int32
    }

    /// The copies of one build. Another build of the program gets another folder.
    public static func folder(for program: URL, under root: URL) throws -> URL {
        var info = stat()
        guard stat(program.path, &info) == 0 else { throw POSIXError(.init(rawValue: errno) ?? .ENOENT) }
        return root.appendingPathComponent("\(info.st_ino)-\(info.st_mtimespec.tv_sec)-\(info.st_size)", isDirectory: true)
    }

    /// The first slot that no living process has, or nil when all are in use.
    public static func take(in folder: URL, count: Int = count) throws -> Taken? {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        for number in 0..<count {
            let descriptor = open(folder.appendingPathComponent("\(number).lock").path, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
            guard descriptor >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
            if flock(descriptor, LOCK_EX | LOCK_NB) == 0 { return Taken(number: number, descriptor: descriptor) }
            close(descriptor)
        }
        return nil
    }

    /// The program of a slot. Only the holder of the slot calls this, so nobody else writes the same copy.
    public static func program(of slot: Int, copying program: URL, in folder: URL) throws -> URL {
        guard slot > 0 else { return program }
        let manager = FileManager.default
        let home = folder.appendingPathComponent(String(slot), isDirectory: true)
        let copy = home.appendingPathComponent(program.lastPathComponent)
        guard !manager.isExecutableFile(atPath: copy.path) else { return copy }

        try manager.createDirectory(at: home, withIntermediateDirectories: true)
        // Under another name first: a process that ends in the middle must not leave half a program.
        let part = home.appendingPathComponent("part-\(getpid())")
        if clonefile(program.path, part.path, 0) != 0 { try manager.copyItem(at: program, to: part) }
        guard rename(part.path, copy.path) == 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        return copy
    }

    /// The descriptor that a process got from the program it continues.
    public static func inherited(_ value: String?) -> Int32? {
        let parts = value?.split(separator: ":").compactMap { Int32($0) } ?? []
        return parts.count == 2 && parts[1] > 2 ? parts[1] : nil
    }
}
