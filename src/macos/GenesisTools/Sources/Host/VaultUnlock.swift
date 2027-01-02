// The vault key's approval window (`--rpc {"method":"vault.unlock"}`), Martin's DECISION 131 b (2026-10-15):
// "App approval window, but it probably should have enough context so i know exactly what / who / which session /
// triggered that and why (each caller should give that context possibly)".
//
// A `gt-<tool>` process needs the GenesisTools vault master key. Before this, each tool's own bun link read the
// keychain item and macOS asked "gt-claude wants to use your confidential information" with nothing to judge. Now the
// tool starts this process, and the app hands the key on after its own window.
//
// WHO comes from the kernel, never from the request: this process is the caller's child, so `getppid()` is the caller,
// and its executable, script, arguments, environment (the session ids), working folder and parent chain are read from
// there. WHY and WHAT come from the request, because only the caller knows them. A remembered approval for the same
// executable and script skips the window; otherwise Touch ID confirms an allow. Every outcome goes to the gate's audit
// log. A deny, a cancel, a failed authentication and a timeout all reply "deny" with a reason.
//
// Second version, after Martin's first look (2026-10-15 00:28, "this can be probably nicer", and "it wanted touchid
// and when i gave it it wanted password 2 times always"): a SwiftUI panel instead of an NSAlert (whose modal loop
// also kept the 170 s deadline from ever firing), `bun run <script>` read as the script it runs, and the app's own
// copy of the key, so the login-keychain password is asked once per key rather than on every allow.

import AppKit
import Darwin
import Foundation
import GenesisKitBase
import LocalAuthentication
import Security

struct VaultUnlockParams: Decodable {
    var tool: String
    var purpose: String
    var secret: String?
    var command: String?
}

/// `KERN_PROCARGS2` of a process: the executable path, then `argc` arguments, then the environment.
struct ProcArgs: Equatable {
    var executable: String
    var arguments: [String]
    var environment: [String]

    func environmentValue(_ name: String) -> String? {
        let prefix = "\(name)="
        return environment.first { $0.hasPrefix(prefix) }.map { String($0.dropFirst(prefix.count)) }
    }
}

/// What the kernel says about one process.
struct VaultCaller {
    var pid: pid_t
    var executable: String?
    var args: ProcArgs?
    var cwd: String?
    var ancestors: [(pid: pid_t, command: String)]
    var identity: VaultRecipient.Identity? = nil

    private static let scriptExtensions = [".ts", ".tsx", ".js", ".mjs", ".cjs"]

    /// Interpreter flags whose value is the next argument (`--preload <file>`): that value is not the script.
    /// `--config` is not one: Bun 1.4.2 takes its file only as `--config=<file>`, and `bun --config x.js y.ts` runs
    /// x.js as the program (measured 2026-11-17).
    private static let valueFlags: Set<String> = [
        "--preload", "-r", "--require", "--import", "--loader", "--cwd", "--env-file",
    ]

    /// The preloads the `tools` wrapper passes to every tool, relative to the checkout the script is in. They are
    /// GenesisTools' own code, so they load no extra code (2026-10-15: every `tools claude login` could only be
    /// allowed once, and the window named the preload as the program).
    static let ownPreloads = [
        "src/utils/bun/preload-solid-scoped.ts", "src/utils/search/stores/sqlite-vec-preload.ts",
        "src/utils/bun/preload-orphan-watchdog.ts",
    ]

    /// The bunfig.toml the `tools` wrapper passes as `--config=<checkout>/<this>`, relative to the checkout the script
    /// is in. With it Bun reads no bunfig.toml of the working folder (2026-11-17: `tools claude embed` in a GenesisTools
    /// worktree loaded that worktree's preloads too, and every T3 session start could only be allowed once).
    static let ownConfig = "src/utils/bun/launcher.bunfig.toml"

    /// What a bun request started without any `--config=` shows as its extra code.
    static let noConfigFinding = "bunfig.toml preload (started without --config=, so a preload of its folder can hide itself)"

    private var supportsRunSubcommand: Bool {
        let name = executable.map { ($0 as NSString).lastPathComponent.lowercased() } ?? ""
        return ["bun", "deno"].contains(name) || name.hasPrefix("gt-")
    }

    /// The interpreter's flags before the script, each with its value (`--preload=x` or `--preload x`).
    private var leadingFlags: [(flag: String, value: String?)] {
        guard let arguments = args?.arguments, arguments.count > 1 else { return [] }
        var flags: [(flag: String, value: String?)] = []
        var index = 1
        var skippedRun = false
        while index < arguments.count {
            let argument = arguments[index]
            if supportsRunSubcommand, !skippedRun, argument == "run" {
                skippedRun = true
                index += 1
                continue
            }
            guard argument.hasPrefix("-") else { break }
            if let equals = argument.firstIndex(of: "=") {
                flags.append((String(argument[..<equals]), String(argument[argument.index(after: equals)...])))
                index += 1
            } else if Self.valueFlags.contains(argument) {
                flags.append((argument, index + 1 < arguments.count ? arguments[index + 1] : nil))
                index += 2
            } else {
                flags.append((argument, nil))
                index += 1
            }
        }
        return flags
    }

    /// Where the script sits in the arguments: after the interpreter's flags (and their values) and the `run` of
    /// `bun run <script>`.
    private var scriptIndex: Int? {
        guard let arguments = args?.arguments, arguments.count > 1 else { return nil }
        var index = 1
        var skippedRun = false
        while index < arguments.count {
            let argument = arguments[index]
            if supportsRunSubcommand, !skippedRun, argument == "run" {
                skippedRun = true
                index += 1
                continue
            }
            guard argument.hasPrefix("-") else { break }
            index += !argument.contains("=") && Self.valueFlags.contains(argument) ? 2 : 1
        }

        guard index < arguments.count, Self.scriptExtensions.contains(where: arguments[index].hasSuffix) else { return nil }
        return index
    }

    /// The script an interpreter runs (`bun run …/src/ai/commands/usage/poll-daemon.ts`): with the executable, the
    /// identity a remembered approval is for.
    var script: String? {
        guard let raw = scriptIndex.flatMap({ args?.arguments[$0] }) else { return nil }
        if raw.hasPrefix("/") { return (raw as NSString).standardizingPath }
        // `bun scratch/x.ts` names a different program in every folder: remembered as typed, an approval matched
        // the same relative path anywhere (live check, 2026-10-15 00:49). Without the working folder it is unknown.
        guard let cwd else { return nil }
        return ((cwd as NSString).appendingPathComponent(raw) as NSString).standardizingPath
    }

    /// The arguments after the script: `warmup --all --json` for `gt-claude …/src/claude/index.ts warmup --all --json`.
    var scriptArguments: [String] {
        guard let index = scriptIndex, let arguments = args?.arguments else { return [] }
        return Array(arguments[(index + 1)...])
    }

    static func isInterpreter(_ executable: String) -> Bool {
        // Whatever the runtime check accepts as Bun (a hard link under another name included) is an interpreter, so it
        // gets the environment checks of `bun` itself.
        if VaultGrants.runtime(of: executable) == "bun" { return true }
        let name = (executable as NSString).lastPathComponent.lowercased()
        return name.hasPrefix("gt-") || name.range(of:
            #"^(node|nodejs|bun|deno|python[0-9.]*|pypy[0-9.]*|ruby[0-9.]*|perl[0-9.]*|php[0-9.]*|lua[0-9.]*|luajit|tclsh[0-9.]*|wish|osascript|java|pwsh|sh|bash|zsh|fish|dash|ksh|mksh|tcsh|csh)$"#,
            options: .regularExpression) != nil
    }

    /// An interpreter's executable alone never identifies the program it runs.
    var isInterpreter: Bool { executable.map(Self.isInterpreter) ?? false }

    /// The tool as GenesisTools names it, from the kernel's view: `src/<tool>/` in the script, else the `gt-<tool>` link.
    var toolName: String? {
        if let script, let range = script.range(of: "/src/", options: .backwards),
           let slash = script[range.upperBound...].firstIndex(of: "/") {
            return String(script[range.upperBound..<slash])
        }

        let name = executable.map { ($0 as NSString).lastPathComponent } ?? ""
        return name.hasPrefix("gt-") ? String(name.dropFirst(3)) : nil
    }

    /// Flags and environment that load code the script path does not name. Any of them: no remembered approval.
    var injected: [String] {
        var found: [String] = []
        let loaderEnvironment = ["LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH"]
        let interpreterEnvironment = [
            "NODE_OPTIONS", "NODE_PATH", "BUN_OPTIONS", "BUN_INSPECT_PRELOAD", "DENO_AUTH_TOKENS",
            "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME", "RUBYOPT", "RUBYLIB", "PERL5OPT", "PERL5LIB", "PERLLIB",
            "BASH_ENV", "ZDOTDIR", "ENV",
        ]
        for name in loaderEnvironment + (isInterpreter ? interpreterEnvironment : []) {
            if args?.environmentValue(name) != nil { found.append(name) }
        }

        // A checkout's own preloads are part of the program; any other preload, or any other loading flag, is not.
        let checkout = script.flatMap { path in path.range(of: "/src/", options: .backwards).map { String(path[..<$0.lowerBound]) } }
        let own = Set(Self.ownPreloads.compactMap { relative in checkout.map { root in "\(root)/\(relative)" } })
        let ownConfig = checkout.map { root in "\(root)/\(Self.ownConfig)" }
        let foreign = leadingFlags.filter { flag in
            let value = flag.value.map { value in (value as NSString).standardizingPath }
            if flag.flag == "--preload", let value, own.contains(value) { return false }
            if flag.flag == "--config", let value, value == ownConfig { return false }
            return true
        }
        if !foreign.isEmpty {
            let shown = foreign.map { flag in flag.value.map { value in "\(flag.flag) \(value)" } ?? flag.flag }
            found.append("interpreter flags \(shown.joined(separator: " "))")
        }

        // Bun also runs the `preload` list of a bunfig.toml before the script: the working folder's, the user's
        // `~/.bunfig.toml` and `$XDG_CONFIG_HOME/.bunfig.toml`. Neither an argument nor a variable names it.
        if let executable, VaultGrants.runtime(of: executable) == "bun" {
            let startedAt = identity.map { Date(timeIntervalSince1970: TimeInterval($0.startSeconds) + TimeInterval($0.startMicroseconds) / 1_000_000) }
            // Bun reads the last `--config=` file instead of the working folder's; any other one is foreign above.
            let config = leadingFlags.last { flag in flag.flag == "--config" }?.value
            // Without one, what the folder held at the start is unknown: a preload of its bunfig.toml can delete the
            // file and `chdir` to a quiet folder before it asks, and the folder read here is the one it moved to
            // (decision 61, 2026-11-17). The tools wrapper and GenesisTools' own respawns pass the checkout's file.
            if config == nil { found.append(Self.noConfigFinding) }
            found += Self.untrustedBunfigPreloads(cwd: cwd, home: NSHomeDirectory(),
                                                  xdgConfigHome: args?.environmentValue("XDG_CONFIG_HOME"), own: own,
                                                  startedAt: startedAt, config: config)
        }

        return found
    }

    /// The `preload` entries of the bunfig.toml files Bun reads that are not a checkout's own preloads, each as
    /// `bunfig.toml preload <entry>`. A file that exists and cannot be read counts as one, and so does an unknown
    /// working folder: both fail closed, because the approval has no window.
    ///
    /// The files are read now, not at the start: a preload of an untrusted bunfig.toml can delete its own file before
    /// the key is asked for. So the working folder counts as changed, and fails closed, when its bunfig.toml (or, with
    /// none, the folder itself) changed after the process started: the state that was read then can no longer be shown.
    ///
    /// With `config` (the file of a `--config=<file>` flag) Bun reads that file instead of the working folder's, and
    /// resolves its relative entries against the working folder (measured on Bun 1.4.2, 2026-11-17). Then that file is
    /// the one watched, and a change of the working folder no longer matters.
    static func untrustedBunfigPreloads(cwd: String?, home: String, xdgConfigHome: String?, own: Set<String>,
                                        startedAt: Date?, config: String? = nil,
                                        fileManager: FileManager = .default) -> [String] {
        // A relative `--config=` file is the working folder's (Bun resolves it there), not this app's.
        let config = config.flatMap { path -> String? in
            if path.isEmpty { return nil }
            guard !path.hasPrefix("/"), let cwd, !cwd.isEmpty else { return path }
            return ((cwd as NSString).appendingPathComponent(path) as NSString).standardizingPath
        }
        var files: [(path: String, base: String)] = []
        if let cwd, !cwd.isEmpty {
            files.append(config.map { path in (path, cwd) } ?? ((cwd as NSString).appendingPathComponent("bunfig.toml"), cwd))
        }
        files.append(((home as NSString).appendingPathComponent(".bunfig.toml"), home))
        if let xdgConfigHome, !xdgConfigHome.isEmpty {
            files.append(((xdgConfigHome as NSString).appendingPathComponent(".bunfig.toml"), xdgConfigHome))
        }

        var found: [String] = cwd == nil ? ["bunfig.toml preload (the working folder is not known)"] : []
        if let cwd, !cwd.isEmpty {
            let file = (cwd as NSString).appendingPathComponent("bunfig.toml")
            let watched = config ?? (fileManager.fileExists(atPath: file) ? file : cwd)
            if Self.isSymbolicLink(watched) {
                // The read below follows the link, while the change time is the link's own: a change of its target
                // would go unseen, so a linked file is never trusted.
                found.append("bunfig.toml preload (\(watched) is a symbolic link)")
            } else if let link = Self.replaceableLink(in: watched) {
                // A linked folder above it is the same hole: a preload can point the folder elsewhere after the start,
                // and the change time read here is then the new target's.
                found.append("bunfig.toml preload (\(watched) is reached through the symbolic link \(link))")
            } else if let startedAt {
                if let changed = Self.changeTime(of: watched), changed >= startedAt {
                    found.append("bunfig.toml preload (\(watched) changed after the process started)")
                } else if Self.changeTime(of: watched) == nil {
                    found.append("bunfig.toml preload (\(watched) cannot be inspected)")
                }
            } else {
                found.append("bunfig.toml preload (the process start time is not known)")
            }
        }
        for file in files where fileManager.fileExists(atPath: file.path) {
            guard let text = try? String(contentsOfFile: file.path, encoding: .utf8) else {
                found.append("bunfig.toml preload (\(file.path) is not readable)")
                continue
            }

            for entry in bunfigPreloads(in: text) {
                let absolute = entry.hasPrefix("/") ? entry : (file.base as NSString).appendingPathComponent(entry)
                if !own.contains((absolute as NSString).standardizingPath) { found.append("bunfig.toml preload \(entry)") }
            }
        }

        return found
    }

    /// Whether the path itself (not what it points to) is a symbolic link.
    private static func isSymbolicLink(_ path: String) -> Bool {
        var info = stat()
        return lstat(path, &info) == 0 && (info.st_mode & S_IFMT) == S_IFLNK
    }

    /// The first folder of the path that is a symbolic link someone other than root could point elsewhere, or nil.
    /// A system link (`/var`, `/tmp`: owned by root, in a folder only root may write) cannot be replaced by a preload,
    /// so it does not count.
    static func replaceableLink(in path: String) -> String? {
        let parts = (path as NSString).standardizingPath.split(separator: "/").map(String.init).dropLast()
        var prefix = ""
        for part in parts {
            let parent = prefix.isEmpty ? "/" : prefix
            prefix += "/" + part
            var info = stat()
            guard lstat(prefix, &info) == 0 else { return nil }
            guard (info.st_mode & S_IFMT) == S_IFLNK else { continue }
            var folder = stat()
            let systemLink = info.st_uid == 0 && stat(parent, &folder) == 0 && folder.st_uid == 0
                && (folder.st_mode & (S_IWGRP | S_IWOTH)) == 0
            if !systemLink { return prefix }
        }
        return nil
    }

    /// The inode change time of a path (a rename, a delete inside a folder and a write all move it), or nil.
    private static func changeTime(of path: String) -> Date? {
        var info = stat()
        guard lstat(path, &info) == 0 else { return nil }
        return Date(timeIntervalSince1970: TimeInterval(info.st_ctimespec.tv_sec) + TimeInterval(info.st_ctimespec.tv_nsec) / 1_000_000_000)
    }

    /// What `bunfigPreloads` returns for a `preload` value it cannot read as a list of TOML strings. It is no real
    /// path, so it is never one of a checkout's own preloads, and the caller fails closed (the approval has no window).
    static let unreadablePreload = "(the preload value is not a list of strings)"

    /// The strings of the top-level `preload` key of a bunfig.toml (before its first `[table]`, where `[test]` has its
    /// own `preload` that only `bun test` reads). The key may be bare or quoted; a string is basic (`"x"`, with escapes)
    /// or literal (`'x'`), single-line or triple-quoted. A value that is anything else, an escape this does not know,
    /// or a list that does not end, gives `unreadablePreload`: a config this cannot fully understand is not trusted.
    static func bunfigPreloads(in text: String) -> [String] {
        var top: [Substring] = []
        for raw in text.split(separator: "\n", omittingEmptySubsequences: false) {
            if raw.trimmingCharacters(in: .whitespaces).hasPrefix("[") { break }
            top.append(raw)
        }

        let joined = top.joined(separator: "\n")
        guard let key = joined.range(of: #"(?m)^\s*(?:preload|"preload"|'preload')\s*="#, options: .regularExpression) else {
            return []
        }

        var scanner = TOMLScanner(Array(joined[key.upperBound...]))
        scanner.skipSpace(newlines: false)
        if scanner.peek == "[" {
            scanner.advance()
            var entries: [String] = []
            while true {
                scanner.skipSpace(newlines: true)
                if scanner.peek == "]" { return entries.filter { !$0.isEmpty } }
                if scanner.peek == "," {
                    scanner.advance()
                    continue
                }

                guard let entry = scanner.string() else { return [unreadablePreload] }
                entries.append(entry)
            }
        }

        guard let entry = scanner.string() else { return [unreadablePreload] }
        return entry.isEmpty ? [] : [entry]
    }

    /// A cursor over TOML text that reads strings and skips comments: just what `bunfigPreloads` needs.
    private struct TOMLScanner {
        let chars: [Character]
        var index = 0

        init(_ chars: [Character]) { self.chars = chars }

        var peek: Character? { index < chars.count ? chars[index] : nil }

        mutating func advance() { index += 1 }

        /// Skips blanks and, with `newlines`, line ends and `#` comments.
        mutating func skipSpace(newlines: Bool) {
            while let c = peek {
                if c == " " || c == "\t" {
                    advance()
                } else if newlines, c == "\n" || c == "\r" {
                    advance()
                } else if newlines, c == "#" {
                    while let d = peek, d != "\n" { advance() }
                } else {
                    return
                }
            }
        }

        private func has(_ quote: Character, times: Int) -> Bool {
            index + times <= chars.count && chars[index..<index + times].allSatisfy { $0 == quote }
        }

        /// One TOML string at the cursor, or nil when none starts here or it does not end.
        mutating func string() -> String? {
            guard let quote = peek, quote == "\"" || quote == "'" else { return nil }
            let multiline = has(quote, times: 3)
            index += multiline ? 3 : 1
            var out = ""
            while let c = peek {
                if multiline ? has(quote, times: 3) : c == quote {
                    index += multiline ? 3 : 1
                    return out
                }

                if !multiline, c == "\n" { return nil }
                if quote == "\"", c == "\\" {
                    advance()
                    guard let escaped = peek else { return nil }
                    switch escaped {
                    case "\"", "\\": out.append(escaped)
                    case "n": out.append("\n")
                    case "t": out.append("\t")
                    default: return nil
                    }
                    advance()
                    continue
                }

                out.append(c)
                advance()
            }

            return nil
        }
    }

    /// Why this request can only be allowed once, or nil when an allow may be remembered.
    var onceOnlyReason: String? {
        if args == nil { return "the caller's arguments and environment could not be read" }
        if !injected.isEmpty { return "extra code may be loaded" }
        if isInterpreter, script == nil { return "the script it runs is not known" }
        return nil
    }
}

enum VaultProcess {
    /// Little-endian `argc`, the executable path, NUL padding, `argc` arguments, the environment up to an empty entry.
    static func parseProcArgs(_ bytes: [UInt8]) -> ProcArgs? {
        guard bytes.count > 4 else { return nil }
        let argc = Int(bytes[0]) | Int(bytes[1]) << 8 | Int(bytes[2]) << 16 | Int(bytes[3]) << 24
        var index = 4

        func next() -> String? {
            guard index < bytes.count else { return nil }
            let start = index
            while index < bytes.count, bytes[index] != 0 {
                index += 1
            }

            let value = String(decoding: bytes[start..<index], as: UTF8.self)
            index += 1
            return value
        }

        guard let executable = next() else { return nil }
        while index < bytes.count, bytes[index] == 0 {
            index += 1
        }

        var arguments: [String] = []
        for _ in 0..<max(0, argc) {
            guard let argument = next() else { break }
            arguments.append(argument)
        }

        var environment: [String] = []
        while let entry = next(), !entry.isEmpty {
            environment.append(entry)
        }

        return ProcArgs(executable: executable, arguments: arguments, environment: environment)
    }

    static func procArgs(_ pid: pid_t) -> ProcArgs? {
        var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
        var size = 0
        guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > 0 else { return nil }
        var buffer = [UInt8](repeating: 0, count: size)
        guard sysctl(&mib, 3, &buffer, &size, nil, 0) == 0 else { return nil }
        return parseProcArgs(Array(buffer.prefix(size)))
    }

    static func path(_ pid: pid_t) -> String? {
        var buffer = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
        guard proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return nil }
        return String(cString: buffer)
    }

    static func cwd(_ pid: pid_t) -> String? {
        var info = proc_vnodepathinfo()
        let size = proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &info, Int32(MemoryLayout<proc_vnodepathinfo>.size))
        guard size > 0 else { return nil }
        return withUnsafePointer(to: info.pvi_cdir.vip_path) {
            String(cString: UnsafeRawPointer($0).assumingMemoryBound(to: CChar.self))
        }
    }

    static func parent(_ pid: pid_t) -> pid_t? {
        var info = proc_bsdinfo()
        let size = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, Int32(MemoryLayout<proc_bsdinfo>.size))
        guard size > 0, info.pbi_ppid > 0 else { return nil }
        return pid_t(info.pbi_ppid)
    }

    /// `name first-argument` of a process, short enough for one link of the chain.
    static func label(_ pid: pid_t) -> String {
        let name = path(pid).map { ($0 as NSString).lastPathComponent } ?? "pid \(pid)"
        let first = procArgs(pid)?.arguments.dropFirst().first { !$0.hasPrefix("-") }.map { ($0 as NSString).lastPathComponent }
        let text = [name, first].compactMap { $0 }.joined(separator: " ")
        return text.count > 60 ? String(text.prefix(59)) + "…" : text
    }

    static func caller(_ pid: pid_t) -> VaultCaller {
        let identity = VaultRecipient.identity(pid)
        var ancestors: [(pid: pid_t, command: String)] = []
        var current = parent(pid)
        while let ancestor = current, ancestor > 1, ancestors.count < 8 {
            ancestors.append((ancestor, label(ancestor)))
            current = parent(ancestor)
        }

        var caller = VaultCaller(pid: pid, executable: identity?.executable, args: procArgs(pid), cwd: cwd(pid), ancestors: ancestors)
        // Bracket the caller metadata reads so a changed process cannot inherit this approval snapshot.
        if identity == VaultRecipient.identity(pid) { caller.identity = identity }
        return caller
    }
}

/// The agent session the caller belongs to, from its own environment, its parent chain and the session's transcript.
struct VaultSessionInfo: Equatable {
    var sessionId: String?
    var title: String?
    var agent: String?
    var cmuxTab: String?

    /// "genesis-tools-native (Claude Code)", "Claude Code session 1b4001ba", "codex exec (pid 80)", or nil.
    var summary: String? {
        if let sessionId {
            return title.map { "\($0) (Claude Code)" } ?? "Claude Code session \(sessionId.prefix(8))"
        }

        return agent
    }
}

enum VaultSession {
    static func info(_ caller: VaultCaller, claudeHome: String) -> VaultSessionInfo {
        var info = VaultSessionInfo()
        if let id = caller.args?.environmentValue("CLAUDE_CODE_SESSION_ID"), !id.isEmpty {
            info.sessionId = id
            info.title = claudeTitle(sessionId: id, claudeHome: caller.args?.environmentValue("CLAUDE_CONFIG_DIR") ?? claudeHome)
        } else if let agent = caller.ancestors.first(where: { agent in Harness.allCases.contains { $0.binary == agent.command.split(separator: " ").first.map(String.init) } }) {
            info.agent = "\(agent.command) (pid \(agent.pid))"
        }

        if let tab = caller.args?.environmentValue("CMUX_SURFACE_ID"), !tab.isEmpty {
            info.cmuxTab = tab
        }

        return info
    }

    /// The session's name as Claude Code shows it, from the last 512 KB of its transcript (the title rows repeat).
    static func claudeTitle(sessionId: String, claudeHome: String) -> String? {
        let projects = (claudeHome as NSString).appendingPathComponent("projects")
        guard sessionId.range(of: #"^[A-Za-z0-9-]+$"#, options: .regularExpression) != nil,
              let folders = try? FileManager.default.contentsOfDirectory(atPath: projects) else { return nil }

        for folder in folders {
            let path = (projects as NSString).appendingPathComponent("\(folder)/\(sessionId).jsonl")
            guard let handle = FileHandle(forReadingAtPath: path) else { continue }
            defer { try? handle.close() }
            let size = (try? handle.seekToEnd()) ?? 0
            try? handle.seek(toOffset: size > 524_288 ? size - 524_288 : 0)
            guard let data = try? handle.readToEnd() else { return nil }
            return title(fromTranscriptTail: String(decoding: data, as: UTF8.self))
        }

        return nil
    }

    /// A name the user gave (`/rename`) beats the agent name, which beats the generated title; the last of each wins.
    static func title(fromTranscriptTail text: String) -> String? {
        for field in ["customTitle", "agentName", "aiTitle"] {
            let pattern = "\"\(field)\":\"((?:[^\"\\\\]|\\\\.)*)\""
            guard let regex = try? NSRegularExpression(pattern: pattern) else { continue }
            let range = NSRange(text.startIndex..., in: text)
            guard let match = regex.matches(in: text, range: range).last,
                  let raw = Range(match.range(at: 1), in: text),
                  let value = try? JSONDecoder().decode(String.self, from: Data("\"\(text[raw])\"".utf8)),
                  !value.trimmingCharacters(in: .whitespaces).isEmpty else { continue }
            return value
        }

        return nil
    }
}

/// The file a path names: its volume and its file number. Two paths with one identity are one file (hard links).
struct VaultFileIdentity: Equatable {
    let volume: UInt64
    let file: UInt64

    /// Nil for a path that names no regular file (gone, a folder, not readable).
    static func of(_ path: String) -> VaultFileIdentity? {
        var info = stat()
        guard stat(path, &info) == 0, info.st_mode & S_IFMT == S_IFREG else { return nil }
        return VaultFileIdentity(volume: UInt64(UInt32(bitPattern: info.st_dev)), file: UInt64(info.st_ino))
    }
}

/// One remembered approval: this executable, this script. `tool` is for display and `revoke <tool>` only.
struct VaultGrant: Codable, Equatable {
    var key: String
    var tool: String
    var executable: String
    var script: String?
    var grantedAt: Int64
    /// Epoch milliseconds; nil means "always", until revoked with `tools ai gate revoke`.
    var until: Int64?
    var method: String

    func isLive(at now: Int64) -> Bool {
        until.map { $0 > now } ?? true
    }

    /// A grant without a script, for an interpreter, would cover every program it runs; the first version stored such
    /// grants for `bun run <script>` callers. They match nothing and go on the next write.
    var isTooBroad: Bool {
        guard script == nil else { return false }
        return VaultCaller.isInterpreter(executable)
    }
}

struct VaultGrantsFile: Codable {
    var version: Int
    var grants: [VaultGrant]
}

enum VaultGrants {
    static func key(tool: String, executable: String, script: String?) -> String {
        "vault|\(tool)|\(executable)|\(script ?? "")"
    }

    static var directory: String {
        GenesisToolsHome.path("ai/gate")
    }

    static var path: String {
        (directory as NSString).appendingPathComponent("vault-grants.json")
    }

    static func load(from path: String = path) -> VaultGrantsFile {
        guard let data = FileManager.default.contents(atPath: path),
              let file = try? JSONDecoder().decode(VaultGrantsFile.self, from: data) else {
            return VaultGrantsFile(version: 1, grants: [])
        }

        return file
    }

    /// The runtime a grant is keyed by. Bun and GenesisTools' `gt-<tool>` launchers are one program: every launcher is
    /// a copy of `~/.bun/bin/bun` (an APFS clone since 2026-11-20, a hard link before), and which one starts a script depends on the tool that spawned it. The usage
    /// daemon ran as bun, gt-services, gt-claude and gt-codex on one morning (2026-10-15), and each asked again for the
    /// same script after "Always". A binary elsewhere that calls itself bun still asks.
    ///
    /// A path that is the same file as one of the bun paths (one volume, one file number) is bun too. The kernel names
    /// a running hard link by the path that was looked up last, so the usage daemon of the real home was named as the
    /// `gt-hub` of a test home that had just started, and asked again after "Always" (2026-11-10: 30 remembered
    /// approvals of one script, each for a launcher in another scratch home). A copy of bun is another file and asks.
    static func runtime(of executable: String, home: String = GenesisToolsHome.home(),
                        fileIdentity: (String) -> VaultFileIdentity? = VaultFileIdentity.of) -> String {
        // Bun lives in the user's home, also when `home` is a sandbox (GENESIS_TOOLS_HOME) that holds only the launchers.
        let bun = [home, NSHomeDirectory()].map { "\($0)/.bun/bin/bun" } + ["/opt/homebrew/bin/bun", "/usr/local/bin/bun"]
        let launchers = "\(home)/.genesis-tools/bin/"
        let isLauncher = executable.hasPrefix(launchers) && (executable as NSString).lastPathComponent.hasPrefix("gt-")
            && !executable.dropFirst(launchers.count).contains("/")
        if bun.contains(executable) || isLauncher { return "bun" }
        guard let own = fileIdentity(executable) else { return executable }
        return bun.contains { fileIdentity($0) == own } ? "bun" : executable
    }

    static func sameProgram(_ grant: VaultGrant, executable: String, script: String?, home: String = GenesisToolsHome.home()) -> Bool {
        grant.script == script && runtime(of: grant.executable, home: home) == runtime(of: executable, home: home)
    }

    static func live(executable: String, script: String?, now: Int64, in file: VaultGrantsFile,
                     home: String = GenesisToolsHome.home()) -> VaultGrant? {
        file.grants.last {
            sameProgram($0, executable: executable, script: script, home: home) && !$0.isTooBroad && $0.isLive(at: now)
        }
    }

    /// Replaces any grant for the same program and drops expired and too-broad ones.
    static func remember(_ grant: VaultGrant, now: Int64, in file: VaultGrantsFile,
                         home: String = GenesisToolsHome.home()) -> VaultGrantsFile {
        var next = file
        next.grants = file.grants.filter {
            !sameProgram($0, executable: grant.executable, script: grant.script, home: home) && !$0.isTooBroad
                && $0.isLive(at: now)
        } + [grant]
        return next
    }

    /// The TypeScript revoker uses O_EXCL at this same path and understands a bare PID record. Its proper-lockfile
    /// claim arbiter is a directory with the suffix below; hold it while creating the PID record and updating.
    /// Never steal here: TypeScript owns stale recovery; an unavailable lock makes this allow once-only.
    static func store(_ grant: VaultGrant, now: Int64, to path: String = path, timeout: TimeInterval = 10) async -> Bool {
        await withLock(path, timeout: timeout) { save(remember(grant, now: now, in: load(from: path)), to: path) }
    }

    /// Runs `update` while holding `<path>.lock`, the lock `tools ai gate revoke` takes for the same file.
    static func withLock(_ path: String, timeout: TimeInterval = 10, _ update: () -> Bool) async -> Bool {
        let lockPath = path + ".lock"
        do {
            try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent,
                                                    withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        } catch { return false }
        let deadline = Date().addingTimeInterval(timeout)
        let arbiter = lockPath + ".claim-arbitration.lock"
        while true {
            if mkdir(arbiter, 0o700) == 0 {
                defer { rmdir(arbiter) }
                let fd = open(lockPath, O_WRONLY | O_CREAT | O_EXCL, 0o600)
                if fd >= 0 {
                    defer { close(fd); unlink(lockPath) }
                    let pid = Data("\(getpid())\n".utf8)
                    guard pid.withUnsafeBytes({ Darwin.write(fd, $0.baseAddress, $0.count) }) == pid.count else { return false }
                    return update()
                }
                guard errno == EEXIST else { return false }
            } else if errno != EEXIST { return false }
            guard Date() < deadline else { return false }
            do { try await Task.sleep(nanoseconds: 100_000_000) } catch { return false }
        }
    }

    @discardableResult
    static func save<File: Encodable>(_ file: File, to path: String = path) -> Bool {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? encoder.encode(file) else { return false }
        try? FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        let temporary = path + ".tmp-\(getpid())"
        guard FileManager.default.createFile(atPath: temporary, contents: data, attributes: [.posixPermissions: 0o600]) else { return false }
        return rename(temporary, path) == 0
    }
}

/// One open window per program: the usage daemon starts a process every minute, and without this each one would open
/// its own window while the first waits for an answer. The lock lives as long as this process (one request, one window).
enum VaultWindowLock {
    static func path(for key: String) -> String {
        let hash = key.utf8.reduce(UInt64(14_695_981_039_346_656_037)) { ($0 ^ UInt64($1)) &* 1_099_511_628_211 }
        return (VaultGrants.directory as NSString).appendingPathComponent("vault-window-\(String(hash, radix: 16)).lock")
    }

    /// The descriptor holding the lock, or nil when another process holds it. Never closed: the process exits with it.
    static func acquire(_ path: String) -> Int32? {
        try? FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        let fd = open(path, O_CREAT | O_RDWR, 0o600)
        guard fd >= 0 else { return nil }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
            close(fd)
            return nil
        }

        return fd
    }

    /// The lock once the process holding it lets go, checked every quarter second for up to `timeout` seconds; nil
    /// when it is still held then. Three launches of one program asked at once (T3 Code probes every provider
    /// instance together, 2026-11-01): the second and third were refused while the first window was open, so an
    /// answer that the first window remembered never reached them.
    static func acquire(_ path: String, waiting timeout: TimeInterval) -> (fd: Int32, waited: TimeInterval)? {
        let start = Date()

        while true {
            if let fd = acquire(path) {
                return (fd, Date().timeIntervalSince(start))
            }

            if Date().timeIntervalSince(start) >= timeout {
                return nil
            }

            Thread.sleep(forTimeInterval: 0.25)
        }
    }
}

/// What the window shows, built from the request, the kernel's caller and its session. Pure, so tests read it.
struct VaultWindowContent {
    var title: String
    var purpose: String
    /// The command line, when the purpose is only "run <it>": then it shows as a code block, not inside a sentence.
    var command: String? = nil
    var facts: [ApprovalFact]
    var details: [ApprovalFact]
    var warning: String?
    var onceOnlyReason: String?

    static let rememberChoices = ApprovalSpan.allCases.map {
        $0.choice(title: $0 == .always ? "Always for this program" : nil)
    }

    /// The whole agent session that started the caller (`VaultSessionGrant`), offered whenever one did.
    static let sessionChoices = [
        ApprovalRemember(seconds: 3_600, title: "This session for 1 hour"),
        ApprovalRemember(seconds: 8 * 3_600, title: "This session for 8 hours"),
    ]

    /// The program choices when the program may be remembered, then the session choices when an agent session started
    /// it. A single choice shows no picker, and the window says why it holds once.
    static func choices(rememberable: Bool, anchor: VaultSessionAnchor?) -> [ApprovalRemember] {
        let program = rememberable ? rememberChoices : Array(rememberChoices.prefix(1))
        let all = program + (anchor == nil ? [] : sessionChoices)
        return all.count > 1 ? all : []
    }

    static let footnote = "The vault key unlocks every secret GenesisTools stores (AI account tokens and API keys), so an allowed program can read all of them."

    static func shortPath(_ path: String, home: String = NSHomeDirectory()) -> String {
        path == home ? "~" : path.hasPrefix(home + "/") ? "~" + path.dropFirst(home.count) : path
    }

    /// A script inside a project reads from the project's folder: `GenesisTools/src/ai/commands/usage/poll-daemon.ts`,
    /// not a home path cut in the middle (Martin's screenshot, 2026-10-15 00:46).
    static func programPath(_ path: String, home: String = NSHomeDirectory()) -> String {
        guard let range = path.range(of: "/src/", options: .backwards) else { return shortPath(path, home: home) }
        let project = (String(path[..<range.lowerBound]) as NSString).lastPathComponent
        return project.isEmpty ? shortPath(path, home: home) : project + path[range.lowerBound...]
    }

    /// `ai/acc_work/apiKey` reads as `acc_work › apiKey`.
    static func secretLabel(_ secret: String) -> String {
        let parts = secret.split(separator: "/").map(String.init)
        return (parts.first == "ai" ? Array(parts.dropFirst()) : parts).joined(separator: " › ")
    }

    /// The caller's phrase as a sentence: capital first letter, a full stop at the end.
    static func sentence(_ text: String) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = trimmed.first else { return trimmed }
        let capitalised = first.uppercased() + trimmed.dropFirst()
        return [".", "!", "?", ")"].contains(where: capitalised.hasSuffix) ? capitalised : capitalised + "."
    }

    static func build(_ params: VaultUnlockParams, caller: VaultCaller, session: VaultSessionInfo,
                      anchor: VaultSessionAnchor? = nil, home: String = NSHomeDirectory()) -> VaultWindowContent {
        let tool = caller.toolName ?? params.tool
        let starter = caller.ancestors.last.map { "None: started by \($0.command)" } ?? "None: started by launchd"
        var facts = [ApprovalFact("Session", session.summary ?? starter)]

        if let script = caller.script {
            facts.append(ApprovalFact("Program", "\(tool) · \(programPath(script, home: home))",
                                      help: "\(caller.executable ?? "unknown") \(script)"))
        } else {
            facts.append(ApprovalFact("Program", "\(tool) · \(shortPath(caller.executable ?? "unknown", home: home))",
                                      help: caller.executable))
        }

        if let cwd = caller.cwd {
            facts.append(ApprovalFact("Folder", shortPath(cwd, home: home), help: cwd))
        }

        if let secret = params.secret, !secret.isEmpty {
            facts.append(ApprovalFact("Reading", secretLabel(secret), help: secret))
        }

        var details = [ApprovalFact("Process", "pid \(caller.pid)"),
                       ApprovalFact("Executable", caller.executable ?? "unknown", monospaced: true)]
        if let arguments = caller.args?.arguments, !arguments.isEmpty {
            let command = GateCredentialRedactor.arguments(arguments).joined(separator: " ")
            details.append(ApprovalFact("Command", command.count > 400 ? String(command.prefix(399)) + "…" : command,
                                        help: command, monospaced: true))
        }

        if !caller.ancestors.isEmpty {
            details.append(ApprovalFact("Started by", caller.ancestors.map { "\($0.command) (\($0.pid))" }.joined(separator: " ← ")))
        }

        if let id = session.sessionId {
            details.append(ApprovalFact("Session ID", id, monospaced: true))
        }

        if let tab = session.cmuxTab {
            details.append(ApprovalFact("cmux tab", tab, monospaced: true))
        }

        if let anchor {
            details.append(ApprovalFact("“This session”", "\(anchor.label) and every program it starts"))
        }

        let injected = caller.injected
        let asked = GateCredentialRedactor.text(params.purpose).trimmingCharacters(in: .whitespacesAndNewlines)
        let line = GateCredentialRedactor.text(params.command ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let onlyRuns = !line.isEmpty && asked.lowercased() == "run " + line.lowercased()
        return VaultWindowContent(
            title: "“\(tool)” wants the vault key",
            purpose: onlyRuns ? "To run this command:" : sentence(asked),
            command: onlyRuns ? line : nil,
            facts: facts,
            details: details,
            warning: injected.isEmpty ? nil : "Extra code may be loaded (\(injected.joined(separator: ", "))). "
                + (anchor == nil ? "It can only be allowed once." : "This program can only be allowed once, or with its whole session."),
            onceOnlyReason: caller.onceOnlyReason)
    }
}

/// The app's own copy of the key. The bun keychain rung created the `genesis-tools` item, so macOS asks for the login
/// password whenever another program (this app) reads it; Martin got that twice per allow. The app reads it once, keeps
/// a copy in an item it creates itself (its creator reads it without a prompt), and stamps the copy with the source
/// item's modification date, so a rotated key is read again. Reading attributes alone never prompts.
enum VaultKeychain {
    static let service = "genesis-tools"
    static let copyService = "genesis-tools-app-copy"
    static let account = "master-key"

    enum Outcome: Equatable {
        case key(String, fromCopy: Bool)
        case missing
        case failed(String)
    }

    /// The copy may answer only for the exact source it was taken from.
    static func copyIsCurrent(copyStamp: String?, sourceStamp: String?) -> Bool {
        guard let copyStamp, let sourceStamp else { return false }
        return copyStamp == sourceStamp
    }

    private static func query(_ service: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: account,
         kSecMatchLimit as String: kSecMatchLimitOne]
    }

    private static func stamp(of service: String) -> (status: OSStatus, stamp: String?) {
        var request = query(service)
        request[kSecReturnAttributes as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &item)
        let attributes = item as? [String: Any]
        let date = attributes?[kSecAttrModificationDate as String] as? Date
        return (status, date.map { ISO8601DateFormatter().string(from: $0) })
    }

    private static func read(_ service: String) -> (status: OSStatus, value: String?, generic: String?) {
        var request = query(service)
        request[kSecReturnAttributes as String] = true
        request[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &item)
        let attributes = item as? [String: Any]
        let value = (attributes?[kSecValueData as String] as? Data).flatMap { String(data: $0, encoding: .utf8) }
        let generic = (attributes?[kSecAttrGeneric as String] as? Data).flatMap { String(data: $0, encoding: .utf8) }
        return (status, value, generic)
    }

    private static func writeCopy(_ value: String, stamp: String) {
        let fields: [String: Any] = [kSecValueData as String: Data(value.utf8),
                                     kSecAttrGeneric as String: Data(stamp.utf8),
                                     kSecAttrLabel as String: "GenesisTools vault key (app copy)"]
        var lookup = query(copyService)
        lookup.removeValue(forKey: kSecMatchLimit as String)
        if SecItemUpdate(lookup as CFDictionary, fields as CFDictionary) == errSecItemNotFound {
            _ = SecItemAdd(lookup.merging(fields) { $1 } as CFDictionary, nil)
        }
    }

    static func key() -> Outcome {
        let source = stamp(of: service)
        if source.status == errSecItemNotFound { return .missing }

        let copy = read(copyService)
        if copy.status == errSecSuccess, let value = copy.value, copyIsCurrent(copyStamp: copy.generic, sourceStamp: source.stamp) {
            return .key(value, fromCopy: true)
        }

        let original = read(service)
        guard original.status == errSecSuccess, let value = original.value else {
            if original.status == errSecItemNotFound { return .missing }
            return .failed(SecCopyErrorMessageString(original.status, nil) as String? ?? "status \(original.status)")
        }

        if let stamp = source.stamp {
            writeCopy(value, stamp: stamp)
        }

        return .key(value, fromCopy: false)
    }
}

/// Every request's line in `audit.jsonl` carries what decides it (the command, its parents, the folder, any loaded-code
/// signal, why it is once-only) and, for `prompted`, everything the window showed, warnings included: an approval can
/// be audited later from the file alone (Martin, 2026-10-16).
func vaultAudit(_ event: String, params: VaultUnlockParams, caller: VaultCaller, session: VaultSessionInfo, detail: String = "",
                        shown: VaultWindowContent? = nil) {
    var parts = ["purpose: \(params.purpose)"]
    if let secret = params.secret { parts.append("secret: \(secret)") }
    if let summary = session.summary { parts.append("session: \(summary)") }
    if let id = session.sessionId { parts.append("session id: \(id)") }
    if !detail.isEmpty { parts.append(detail) }

    var client: [String: Any] = ["name": caller.toolName ?? params.tool, "pid": Int(caller.pid)]
    client["executable"] = caller.executable
    client["script"] = caller.script
    client["cwd"] = caller.cwd
    client["argv"] = caller.args.map { GateCredentialRedactor.arguments($0.arguments) }
    client["parents"] = caller.ancestors.map { ["pid": Int($0.pid), "command": $0.command] }
    client["injected"] = caller.injected

    var entry: [String: Any] = [
        "at": ISO8601DateFormatter().string(from: Date()),
        "event": event,
        "client": client,
        "account": "vault",
        "detail": parts.joined(separator: "; "),
    ]
    entry["onceOnly"] = caller.onceOnlyReason
    if let shown {
        entry["shown"] = [
            "title": shown.title,
            "purpose": shown.purpose,
            "facts": (shown.facts + shown.details).map { ["label": $0.label, "value": $0.help ?? $0.value] },
            "warning": shown.warning as Any,
            "onceOnly": shown.onceOnlyReason as Any,
        ]
    }
    entry = entry.mapValues(GateCredentialRedactor.fields)
    GateAudit.write(gate: "vault", event: event, entry)
    guard let data = try? JSONSerialization.data(withJSONObject: entry, options: [.sortedKeys]) else { return }
    let path = (VaultGrants.directory as NSString).appendingPathComponent("audit.jsonl")
    GateAudit.appendLine(data, to: path)
}

/// `sessionAnchor`: the agent process whose session approval releases this key. It must still be the caller's ancestor
/// when the key goes out, read again after the keychain (which can block): a session approval ends with its process.
private func emitVaultKey(remembered: Bool, params: VaultUnlockParams, caller: VaultCaller, session: VaultSessionInfo,
                          sessionAnchor: VaultSessionAnchor? = nil) -> Never {
    switch VaultKeychain.key() {
    case let .key(key, fromCopy):
        logClick("vault.unlock key from=\(fromCopy ? "app copy" : "keychain item")")
        // Keychain access can block: inspect the recipient after it finishes, immediately before serialization.
        if let reason = VaultRecipient.releaseRejection(caller: caller.identity) {
            vaultAudit("denied", params: params, caller: caller, session: session, detail: reason)
            vaultDeny(reason)
        }
        if let anchor = sessionAnchor, !anchor.isIn(VaultProcess.lineage(of: caller.pid)) {
            let reason = "the approved session \(anchor.label) ended before the key was released"
            vaultAudit("denied", params: params, caller: caller, session: session, detail: reason)
            vaultDeny(reason)
        }
        emitResult(["decision": "allow", "key": key, "remembered": remembered])
    case .missing:
        emitError(code: "no_key", message: "the keychain holds no genesis-tools master key", exitCode: 66)
    case let .failed(reason):
        emitError(code: "keychain", message: "GenesisTools could not read the vault key: \(reason)", exitCode: 74)
    }
}

private func vaultDeny(_ reason: String) -> Never {
    logClick("vault.unlock decision=deny reason=\(reason)")
    emitResult(["decision": "deny", "reason": reason])
}

@MainActor private let vaultPresenter = ApprovalPanelPresenter()

/// Why an auto-allow rule lets the caller through without a window: a listed command first, else a trusted daemon. The
/// caller audits, logs, notifies and answers the same way for both.
private struct VaultAutoAllowDecision {
    let auditDetail: String
    let logText: String
    let notify: () -> Void

    static func of(caller: VaultCaller, settings: VaultAutoAllowSettings) -> VaultAutoAllowDecision? {
        let trustedRoot = VaultAutoAllow.trustedRoot()
        if let match = VaultAutoAllow.match(caller: caller, settings: settings, trustedRoot: trustedRoot) {
            return VaultAutoAllowDecision(auditDetail: match.auditDetail, logText: "command=\(match.command) agent=\(match.agent)",
                                          notify: { VaultAutoAllow.notify(match) })
        }
        if let daemon = VaultAutoAllow.daemon(caller: caller, settings: settings, trustedRoot: trustedRoot) {
            return VaultAutoAllowDecision(auditDetail: "daemon: \(daemon)", logText: "daemon=\(daemon)",
                                          notify: { VaultAutoAllow.notifyDaemon(daemon, everyHours: settings.daemonNotifyHours) })
        }
        return nil
    }
}

func unlockVault(_ params: VaultUnlockParams) {
    let caller = VaultProcess.caller(getppid())
    let session = VaultSession.info(caller, claudeHome: (NSHomeDirectory() as NSString).appendingPathComponent(".claude"))
    guard let executable = caller.executable else {
        vaultAudit("denied", params: params, caller: caller, session: session, detail: "the caller's executable could not be read")
        vaultDeny("the caller's executable could not be read")
    }

    // Before the remembered grants, so a listed command always leaves its audit line and notification.
    let autoAllow = VaultAutoAllowSettings.load()
    if let allow = VaultAutoAllowDecision.of(caller: caller, settings: autoAllow) {
        vaultAudit("auto-allowed", params: params, caller: caller, session: session, detail: allow.auditDetail)
        logClick("vault.unlock decision=allow auto-allow \(allow.logText)")
        if autoAllow.notify { allow.notify() }
        emitVaultKey(remembered: false, params: params, caller: caller, session: session)
    }

    let tool = caller.toolName ?? params.tool
    let rememberable = caller.onceOnlyReason == nil
    let key = VaultGrants.key(tool: tool, executable: executable, script: caller.script)
    let now = Int64(Date().timeIntervalSince1970 * 1_000)

    if rememberable, VaultGrants.live(executable: executable, script: caller.script, now: now, in: VaultGrants.load()) != nil {
        vaultAudit("remembered", params: params, caller: caller, session: session)
        emitVaultKey(remembered: true, params: params, caller: caller, session: session)
    }

    let anchor = VaultSessionAnchor.nearest(in: VaultProcess.lineage(of: caller.pid))
    // The parent chain is read again for every check: the approved agent can exit while this request waits for the
    // window lock (up to 150 s), and its surviving child is then reparented out of the approved tree.
    let sessionGrant = { (at: Int64) in
        VaultSessionGrants.live(lineage: VaultProcess.lineage(of: caller.pid), now: at, in: VaultSessionGrants.load())
    }
    if let grant = sessionGrant(now) {
        vaultAudit("session-allowed", params: params, caller: caller, session: session, detail: "session approval: \(grant.anchor.label)")
        emitVaultKey(remembered: true, params: params, caller: caller, session: session, sessionAnchor: grant.anchor)
    }

    // The caller waits 180 s in all (VAULT_UNLOCK_TIMEOUT_MS); a window of its own needs at least 20 s of that.
    let windowSeconds = 170.0
    let shortestWindow = 20.0
    let lockPath = VaultWindowLock.path(for: "vault|\(VaultGrants.runtime(of: executable))|\(caller.script ?? "")")
    guard let lock = VaultWindowLock.acquire(lockPath, waiting: windowSeconds - shortestWindow) else {
        vaultAudit("denied", params: params, caller: caller, session: session, detail: "an approval window for this program stayed open")
        vaultDeny("an approval window for “\(tool)” is still open; answer that one first")
    }

    // The window this request waited for may have remembered its answer: then it serves this request too.
    if lock.waited > 0, rememberable,
       VaultGrants.live(executable: executable, script: caller.script, now: Int64(Date().timeIntervalSince1970 * 1_000), in: VaultGrants.load()) != nil {
        vaultAudit("remembered", params: params, caller: caller, session: session)
        emitVaultKey(remembered: true, params: params, caller: caller, session: session)
    }

    if lock.waited > 0, let grant = sessionGrant(Int64(Date().timeIntervalSince1970 * 1_000)) {
        vaultAudit("session-allowed", params: params, caller: caller, session: session, detail: "session approval: \(grant.anchor.label)")
        emitVaultKey(remembered: true, params: params, caller: caller, session: session, sessionAnchor: grant.anchor)
    }

    let deadlineSeconds = windowSeconds - lock.waited
    let content = VaultWindowContent.build(params, caller: caller, session: session, anchor: anchor)
    let choices = VaultWindowContent.choices(rememberable: rememberable, anchor: anchor)
    // A host that stops a slow child kills its whole process group: T3 Code gives a provider probe 10 to 20 s, and the
    // window closed with it before anyone could answer. In a group of its own the window stays, and an allow it
    // remembers serves the program's next start. The key itself never reaches a caller that is gone
    // (`VaultRecipient.releaseRejection`).
    if setpgid(0, 0) != 0 { logClick("vault.unlock could not leave the caller's process group: errno \(errno)") }

    DispatchQueue.main.async {
        // Touch ID in the window, as in the rm window: a touch approves, "Use password…" is the fallback.
        let verifier = ApprovalVerifier(reason: "give “\(tool)” the GenesisTools vault key")
        verifier.onEvent = { logClick("vault.unlock \($0)") }
        let model = ApprovalDialogModel(
            title: content.title, purpose: content.purpose, command: content.command, symbol: "key.fill", facts: content.facts,
            details: content.details, warning: content.warning, footnote: VaultWindowContent.footnote,
            rememberChoices: choices,
            rememberNote: content.onceOnlyReason.map { "Only once: \($0)" },
            allowTitle: "Use password…",
            deadline: Date().addingTimeInterval(deadlineSeconds), identifier: "vault-unlock", verifier: verifier,
            hint: "Esc denies")

        // A modal loop would hold the main queue and this timer with it; the panel leaves the run loop free.
        let deadline = DispatchWorkItem {
            vaultAudit("denied", params: params, caller: caller, session: session, detail: "no answer within \(Int(deadlineSeconds)) s")
            vaultDeny("no answer within \(Int(deadlineSeconds)) s")
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + deadlineSeconds, execute: deadline)

        // Once the caller exits, only a remembered allow can still help: say so, or close a window that cannot remember.
        var callerGone = false
        let callerExit = DispatchSource.makeProcessSource(identifier: caller.pid, eventMask: .exit, queue: .main)
        let markCallerGone = {
            guard !callerGone, !model.answered else { return }
            callerGone = true
            callerExit.cancel()
            guard !choices.isEmpty else {
                deadline.cancel()
                vaultPresenter.close()
                vaultAudit("denied", params: params, caller: caller, session: session, detail: "the caller exited before an answer")
                vaultDeny("the caller exited before an answer")
            }
            model.refresh(items: model.items,
                          summary: "“\(tool)” has exited. Pick how long to remember the allow, and its next start gets the key.")
        }
        callerExit.setEventHandler(handler: markCallerGone)
        callerExit.resume()
        if kill(caller.pid, 0) != 0, errno == ESRCH { markCallerGone() }

        model.onDeny = {
            deadline.cancel()
            callerExit.cancel()
            vaultPresenter.close()
            vaultAudit("denied", params: params, caller: caller, session: session, detail: "denied in the window")
            vaultDeny("denied in the approval window")
        }

        model.onVerified = { method, choice in
            deadline.cancel()
            callerExit.cancel()
            vaultPresenter.close()
            let answeredAt = Date()
            let remember = choice?.seconds(at: answeredAt) ?? 0
            if callerGone, choice == nil || choice?.seconds == 0 {
                vaultAudit("denied", params: params, caller: caller, session: session, detail: "allowed once after the caller exited")
                vaultDeny("the caller exited before an answer")
            }
            Task { @MainActor in
                if let choice, let anchor, let seconds = choice.seconds, VaultWindowContent.sessionChoices.contains(choice) {
                    let at = Int64(Date().timeIntervalSince1970 * 1_000)
                    let grant = VaultSessionGrant(anchor: anchor, sessionId: session.sessionId, title: session.title,
                                                  grantedAt: at, until: at + Int64(seconds) * 1_000, method: method)
                    let stored = await VaultSessionGrants.store(grant, now: at)
                    if !stored { logClick("vault.unlock could not remember the session approval: grant lock or write failed") }
                    vaultAudit("allowed", params: params, caller: caller, session: session,
                               detail: "method: \(method); remembered: \(stored ? "session \(seconds / 3_600) h, \(anchor.label)" : "once")")
                    logClick("vault.unlock decision=allow tool=\(tool) method=\(method) session=\(anchor.label)")
                    emitVaultKey(remembered: false, params: params, caller: caller, session: session)
                }

                let forever = rememberable && choice != nil && choice?.seconds == nil
                var stored = false
                if rememberable, remember != 0 || forever {
                    // A length counts from the answer, not from the moment the window opened.
                    let grantedAt = Int64(answeredAt.timeIntervalSince1970 * 1_000)
                    let until = forever ? nil : Optional(grantedAt + Int64(remember) * 1_000)
                    let grant = VaultGrant(key: key, tool: tool, executable: executable, script: caller.script,
                                           grantedAt: grantedAt, until: until, method: method)
                    stored = await VaultGrants.store(grant, now: grantedAt)
                    if !stored { logClick("vault.unlock could not remember approval: grant lock or write failed") }
                }

                vaultAudit("allowed", params: params, caller: caller, session: session,
                           detail: "method: \(method); remembered: \(!stored ? "once" : forever ? "always" : choice?.endsAtMidnight == true ? "until midnight" : "\(remember / 3_600) h")")
                logClick("vault.unlock decision=allow tool=\(tool) method=\(method)")
                emitVaultKey(remembered: false, params: params, caller: caller, session: session)
            }
        }

        vaultAudit("prompted", params: params, caller: caller, session: session, shown: content)
        vaultPresenter.present(model)
    }
}
