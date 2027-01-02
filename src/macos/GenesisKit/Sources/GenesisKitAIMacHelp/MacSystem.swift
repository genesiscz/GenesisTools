import Darwin
import Foundation

/// What the help reads and does on the Mac. Each member is a closure, so a test gives invented values.
public struct MacSystem: Sendable {
    public var home: URL
    /// The user that the app runs as.
    public var user: UInt32
    /// The free and the whole size of the volume. Nil: macOS did not say.
    public var volume: @Sendable (_ home: URL) -> (free: Int64?, total: Int64?)
    public var scan: @Sendable (_ home: URL, _ limit: Duration) async -> DiskScan
    public var look: @Sendable (_ port: Int) -> PortLook
    /// Asks the program to end, with SIGTERM and never with a harder signal. False: macOS refused.
    public var askToEnd: @Sendable (_ process: Int32) -> Bool

    public init(home: URL = FileManager.default.homeDirectoryForCurrentUser, user: UInt32 = getuid(),
                volume: @escaping @Sendable (URL) -> (free: Int64?, total: Int64?) = { DiskReader.volume($0) },
                scan: @escaping @Sendable (URL, Duration) async -> DiskScan = { await DiskReader.scan($0, limit: $1) },
                look: @escaping @Sendable (Int) -> PortLook = { PortReader.look($0) },
                askToEnd: @escaping @Sendable (Int32) -> Bool = { $0 > 1 && kill($0, SIGTERM) == 0 }) {
        self.home = home
        self.user = user
        self.volume = volume
        self.scan = scan
        self.look = look
        self.askToEnd = askToEnd
    }
}
