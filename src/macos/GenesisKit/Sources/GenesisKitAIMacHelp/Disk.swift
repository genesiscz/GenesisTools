import Foundation
import GenesisKitAIBorder

/// What the walk over the home folder gave.
public struct DiskScan: Sendable, Equatable {
    public struct Folder: Sendable, Equatable {
        public var url: URL
        public var bytes: Int64
        /// False: the time ran out, so there is more.
        public var isComplete: Bool

        public init(url: URL, bytes: Int64, isComplete: Bool = true) {
            self.url = url
            self.bytes = bytes
            self.isComplete = isComplete
        }
    }

    public var folders: [Folder] = []
    /// Folders that macOS did not let us list.
    public var unreadable: [URL] = []
    /// Folders in which something was not readable, so they are larger than said.
    public var partly: [URL] = []
    /// Folders that were not reached in time.
    public var unreached: [URL] = []
    public var isHomeUnreadable = false

    public init() {}
}

public enum DiskReader {
    public static func volume(_ home: URL) -> (free: Int64?, total: Int64?) {
        let values = try? home.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey, .volumeTotalCapacityKey])
        // Zero is also what a volume without this answer gives.
        let free = values?.volumeAvailableCapacityForImportantUsage.flatMap { $0 > 0 ? $0 : nil }
        return (free, values?.volumeTotalCapacity.map(Int64.init))
    }

    public static func scan(_ home: URL, limit: Duration) async -> DiskScan {
        let end = ContinuousClock.now + limit
        let stop = Stop()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                DispatchQueue.global(qos: .userInitiated).async {
                    continuation.resume(returning: walk(home, until: end, stop))
                }
            }
        } onCancel: {
            stop.set()
        }
    }

    private static func walk(_ home: URL, until end: ContinuousClock.Instant, _ stop: Stop) -> DiskScan {
        var scan = DiskScan()
        guard let children = try? FileManager.default.contentsOfDirectory(at: home, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey]) else {
            scan.isHomeUnreadable = true
            return scan
        }
        let folders = children.filter {
            let values = try? $0.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
            return values?.isDirectory == true && values?.isSymbolicLink != true
        }
        let found = Found(scan)
        let isDone = inTime(until: end + .milliseconds(500)) {
            DispatchQueue.concurrentPerform(iterations: folders.count) { place in
                measure(folders[place], until: end, stop, into: found)
            }
        }
        scan = found.scan
        if !isDone {
            stop.set()
            let said = Set(scan.folders.map(\.url) + scan.unreadable + scan.unreached)
            scan.unreached += folders.filter { !said.contains($0) }
        }
        return scan
    }

    /// Runs the work and waits for it until this time. A read can hang for as long as macOS asks the person for access to a
    /// folder, and the answer does not wait for that. False: the work still runs.
    static func inTime(until end: ContinuousClock.Instant, _ work: @escaping @Sendable () -> Void) -> Bool {
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .userInitiated).async {
            work()
            done.signal()
        }
        let left = max(.zero, ContinuousClock.now.duration(to: end)).components
        return done.wait(timeout: .now() + Double(left.seconds) + Double(left.attoseconds) / 1e18) == .success
    }

    private static func measure(_ folder: URL, until end: ContinuousClock.Instant, _ stop: Stop, into found: Found) {
        func isOver() -> Bool { stop.isSet || ContinuousClock.now >= end }
        guard !isOver() else { return found.change { $0.unreached.append(folder) } }
        guard (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) != nil else {
            return found.change { $0.unreadable.append(folder) }
        }
        let keys: Set<URLResourceKey> = [.totalFileAllocatedSizeKey]
        var bytes: Int64 = 0
        var isComplete = true
        var isPartly = false
        let walk = FileManager.default.enumerator(at: folder, includingPropertiesForKeys: Array(keys)) { _, _ in
            isPartly = true
            return true
        }
        while let file = walk?.nextObject() as? URL {
            if isOver() {
                isComplete = false
                break
            }
            bytes += Int64((try? file.resourceValues(forKeys: keys))?.totalFileAllocatedSize ?? 0)
        }
        found.change {
            $0.folders.append(DiskScan.Folder(url: folder, bytes: bytes, isComplete: isComplete))
            if isPartly { $0.partly.append(folder) }
        }
    }

    private final class Stop: @unchecked Sendable {
        private let lock = NSLock()
        private var stopped = false
        var isSet: Bool { lock.withLock { stopped } }
        func set() { lock.withLock { stopped = true } }
    }

    private final class Found: @unchecked Sendable {
        private let lock = NSLock()
        private var held: DiskScan
        init(_ scan: DiskScan) { held = scan }
        var scan: DiskScan { lock.withLock { held } }
        func change(_ change: (inout DiskScan) -> Void) { lock.withLock { change(&held) } }
    }
}

struct DiskCommand: ChatCommand {
    static let id = "machelp.disk"
    let words: MacHelpWords

    var about: CommandAbout {
        CommandAbout(id: Self.id, preset: MacHelp.preset, title: words.diskTitle, words: words.diskWords,
                     model: "Show why the disk is full.", symbol: "internaldrive", takes: .words)
    }

    /// The folders come from the walk that the answer made, never from here.
    func targets(for subject: CommandSubject, app: String?) async -> [CommandTarget] { [] }
    func stepTitle(app: String?, isDone: Bool) -> String? { words.diskStep }
}

struct DiskAnswer: HelpAnswer {
    let help: MacHelp
    var commandID: String { DiskCommand.id }

    func asked(_ plain: String) -> Bool? {
        let why = /why is (?:my |the )?(?:disk|drive|mac|storage|ssd)(?: almost| so| nearly)? full/
        let running = /why is (?:my |the )?(?:disk|drive|mac) running out of (?:space|storage)/
        let what = /(?:what is|whats|what) (?:taking|takes|using|uses)(?: up)?(?: all)?(?: my| the)?(?: disk)? (?:space|storage)(?: on (?:my|this) mac)?/
        let full = /(?:my |the )?(?:disk|storage|mac) is (?:almost |nearly )?full/
        return [why, running, what, full].contains { plain.wholeMatch(of: $0) != nil } ? true : nil
    }

    func reply(_ asked: Bool) async -> CodedReply {
        let words = help.words
        let volume = help.system.volume(help.system.home)
        var lines: [String] = []
        if let free = volume.free, let total = volume.total {
            lines.append(words.diskSpace(size(free), size(total)))
        } else {
            lines.append(words.diskSpaceUnknown)
        }
        let scan = await help.system.scan(help.system.home, help.diskLimit)
        if scan.isHomeUnreadable {
            lines.append(words.diskHomeUnreadable + " " + words.diskAllow)
            return .help(lines.joined(separator: "\n"))
        }
        let folders = Array(scan.folders.sorted { $0.bytes > $1.bytes }.prefix(help.largest))
        func said(_ folder: DiskScan.Folder) -> String {
            folder.isComplete && !scan.partly.contains(folder.url) ? size(folder.bytes) : words.diskAtLeast(size(folder.bytes))
        }
        if !folders.isEmpty {
            lines.append(words.diskLargest)
            lines += folders.map { "- \($0.url.lastPathComponent): \(said($0))" }
        }
        func names(_ urls: [URL]) -> String { urls.map(\.lastPathComponent).sorted().joined(separator: ", ") }
        if !scan.unreadable.isEmpty { lines.append(words.diskUnreadable(names(scan.unreadable))) }
        if !scan.partly.isEmpty { lines.append(words.diskPartly(names(scan.partly))) }
        if !scan.unreadable.isEmpty || !scan.partly.isEmpty { lines.append(words.diskAllow) }
        let slow = scan.unreached + scan.folders.filter { !$0.isComplete }.map(\.url)
        if !slow.isEmpty { lines.append(words.diskUnfinished(names(slow), Int(help.diskLimit.components.seconds))) }
        lines.append(words.diskNotCounted)
        let card = folders.map {
            CommandTarget(title: "\($0.url.lastPathComponent): \(said($0))", detail: $0.url.path, action: .showFolder($0.url))
        }
        return .help(lines.joined(separator: "\n"), card: card)
    }

    private func size(_ bytes: Int64) -> String { bytes.formatted(.byteCount(style: .file)) }
}
