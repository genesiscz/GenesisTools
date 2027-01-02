import Darwin
import Foundation
import GenesisKitAIBorder

/// One program that listens on a port.
public struct PortListener: Sendable, Equatable {
    public var process: Int32
    /// With the process number it names one run of one program: a number is used again, the pair is not.
    public var startSeconds: UInt64
    public var startMicros: UInt64
    public var name: String
    public var path: String
    public var user: UInt32

    public init(process: Int32, startSeconds: UInt64, startMicros: UInt64 = 0, name: String, path: String, user: UInt32) {
        self.process = process
        self.startSeconds = startSeconds
        self.startMicros = startMicros
        self.name = name
        self.path = path
        self.user = user
    }

    var isOfSystem: Bool {
        process <= 1 || ["/System/", "/usr/libexec/", "/usr/sbin/", "/sbin/"].contains { path.hasPrefix($0) }
    }
}

/// Who listens on a port.
public struct PortLook: Sendable, Equatable {
    public var listeners: [PortListener]
    /// Something holds the port and none of the programs that we may see holds it.
    public var isHidden: Bool
    /// False: the programs could not be listed.
    public var didLook: Bool

    public init(listeners: [PortListener] = [], isHidden: Bool = false, didLook: Bool = true) {
        self.listeners = listeners
        self.isHidden = isHidden
        self.didLook = didLook
    }
}

public enum PortReader {
    public static func look(_ port: Int) -> PortLook {
        var processes = [Int32](repeating: 0, count: 16_384)
        let count = proc_listallpids(&processes, Int32(processes.count * MemoryLayout<Int32>.stride))
        guard count > 0 else { return PortLook(didLook: false) }
        let found = processes.prefix(Int(count)).filter { listens($0, port) }.compactMap(listener)
        return PortLook(listeners: found.sorted { $0.process < $1.process }, isHidden: found.isEmpty && isTaken(port))
    }

    private static func listens(_ process: Int32, _ port: Int) -> Bool {
        let stride = MemoryLayout<proc_fdinfo>.stride
        let size = proc_pidinfo(process, PROC_PIDLISTFDS, 0, nil, 0)
        guard size > 0 else { return false }
        var files = [proc_fdinfo](repeating: proc_fdinfo(), count: Int(size) / stride + 8)
        let used = proc_pidinfo(process, PROC_PIDLISTFDS, 0, &files, Int32(files.count * stride))
        guard used > 0 else { return false }
        return files.prefix(Int(used) / stride).contains { file in
            guard file.proc_fdtype == UInt32(PROX_FDTYPE_SOCKET) else { return false }
            var socket = socket_fdinfo()
            let length = Int32(MemoryLayout<socket_fdinfo>.stride)
            guard proc_pidfdinfo(process, file.proc_fd, PROC_PIDFDSOCKETINFO, &socket, length) == length,
                  socket.psi.soi_kind == Int32(SOCKINFO_TCP) else { return false }
            let tcp = socket.psi.soi_proto.pri_tcp
            return tcp.tcpsi_state == Int32(TSI_S_LISTEN)
                && Int(UInt16(truncatingIfNeeded: tcp.tcpsi_ini.insi_lport).byteSwapped) == port
        }
    }

    private static func listener(_ process: Int32) -> PortListener? {
        var info = proc_bsdinfo()
        let length = Int32(MemoryLayout<proc_bsdinfo>.stride)
        guard proc_pidinfo(process, PROC_PIDTBSDINFO, 0, &info, length) == length else { return nil }
        var buffer = [UInt8](repeating: 0, count: 4_096)
        let written = proc_pidpath(process, &buffer, UInt32(buffer.count))
        let path = String(decoding: buffer.prefix(Int(max(written, 0))), as: UTF8.self)
        let name = path.isEmpty ? String(decoding: withUnsafeBytes(of: info.pbi_comm) { $0.prefix { $0 != 0 } }.map { $0 }, as: UTF8.self)
            : URL(fileURLWithPath: path).lastPathComponent
        return PortListener(process: process, startSeconds: info.pbi_start_tvsec, startMicros: info.pbi_start_tvusec,
                            name: name, path: path, user: info.pbi_uid)
    }

    /// Whether the system refuses the port to a second socket. It only binds: a connection would reach the program, and
    /// one that takes a single caller would then be gone.
    private static func isTaken(_ port: Int) -> Bool {
        func isInUse<Address>(_ family: Int32, _ address: Address) -> Bool {
            let file = socket(family, SOCK_STREAM, 0)
            defer { close(file) }
            var reuse: Int32 = 1
            setsockopt(file, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))
            var address = address
            let result = withUnsafePointer(to: &address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(file, $0, socklen_t(MemoryLayout<Address>.size)) }
            }
            return result != 0 && errno == EADDRINUSE
        }
        func four(_ host: in_addr_t) -> sockaddr_in {
            var address = sockaddr_in()
            address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            address.sin_family = sa_family_t(AF_INET)
            address.sin_port = UInt16(port).bigEndian
            address.sin_addr.s_addr = host
            return address
        }
        func six(_ host: in6_addr) -> sockaddr_in6 {
            var address = sockaddr_in6()
            address.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
            address.sin6_family = sa_family_t(AF_INET6)
            address.sin6_port = UInt16(port).bigEndian
            address.sin6_addr = host
            return address
        }
        return isInUse(AF_INET, four(inet_addr("127.0.0.1"))) || isInUse(AF_INET, four(0))
            || isInUse(AF_INET6, six(in6addr_loopback)) || isInUse(AF_INET6, six(in6addr_any))
    }
}

struct PortCommand: ChatCommand {
    static let id = "machelp.port"
    let words: MacHelpWords
    let system: MacSystem

    /// Never without a press: it ends a program.
    var about: CommandAbout {
        CommandAbout(id: Self.id, preset: MacHelp.preset, title: words.portTitle, words: words.portWords,
                     model: "Free a port of this Mac.", symbol: "network", takes: .words, ceiling: .ask)
    }

    func targets(for subject: CommandSubject, app: String?) async -> [CommandTarget] { [] }
    func stepTitle(app: String?, isDone: Bool) -> String? { words.portStep }
    func repeats(_ value: String) -> Bool { false }

    static func action(_ port: Int, _ listener: PortListener) -> CommandAction {
        .own("end \(port) \(listener.process) \(listener.startSeconds) \(listener.startMicros)")
    }

    func mayEnd(_ listener: PortListener) -> Bool {
        listener.user == system.user && !listener.isOfSystem && listener.process != getpid()
    }

    /// Looks again right before the signal: what the card showed may be gone, and its number may be another program now.
    func run(_ value: String) async -> CommandOutcome? {
        let parts = value.split(separator: " ")
        guard parts.count == 5, parts[0] == "end", let port = Int(parts[1]), let process = Int32(parts[2]),
              let seconds = UInt64(parts[3]), let micros = UInt64(parts[4]) else { return .failed(words.portGone) }
        let look = system.look(port)
        guard look.didLook else { return .failed(words.portNotLooked(port)) }
        guard let listener = look.listeners.first(where: {
            $0.process == process && $0.startSeconds == seconds && $0.startMicros == micros
        }) else { return .failed(words.portGone) }
        guard mayEnd(listener) else { return .failed(words.portNotMine) }
        return system.askToEnd(process) ? .done(undo: nil) : .failed(words.portNotEnded)
    }
}

struct PortAnswer: HelpAnswer {
    let help: MacHelp
    var commandID: String { PortCommand.id }

    enum Asked {
        case port(Int)
        case which
    }

    func asked(_ plain: String) -> Asked? {
        let free = /(?:free|free up|kill|stop|end|release)(?: whatever is on| what is on)?(?: the)? port(?: number)?(?: (\d{1,9}))?/
        let who = /(?:who is|what is|whats|which (?:program|process|app) is) (?:listening |running )?(?:on|using) (?:the )?port(?: number)? (\d{1,9})/
        if let found = plain.wholeMatch(of: free) { return found.output.1.flatMap { Int($0) }.map(Asked.port) ?? .which }
        return plain.wholeMatch(of: who).flatMap { Int($0.output.1) }.map(Asked.port)
    }

    func reply(_ asked: Asked) async -> CodedReply {
        let words = help.words
        guard case .port(let port) = asked else { return .help(words.portWhich) }
        guard (1...65_535).contains(port) else { return .help(words.portNone(port)) }
        let look = help.system.look(port)
        guard look.didLook else { return .help(words.portNotLooked(port)) }
        guard !look.listeners.isEmpty else { return .help(look.isHidden ? words.portHidden(port) : words.portNobody(port)) }
        let command = PortCommand(words: words, system: help.system)
        var lines = [words.portFound(port)]
        var card: [CommandTarget] = []
        for listener in look.listeners {
            let since = Date(timeIntervalSince1970: TimeInterval(listener.startSeconds)).formatted(date: .abbreviated, time: .shortened)
            let detail = words.portDetail(listener.name, String(listener.process), since, listener.path)
            lines.append(detail)
            guard command.mayEnd(listener) else {
                lines.append(words.portRefused(listener.name))
                continue
            }
            card.append(CommandTarget(title: words.portEnd(listener.name), detail: detail, action: PortCommand.action(port, listener)))
        }
        return .help(lines.joined(separator: "\n"), card: card)
    }
}
