import GenesisKit
import SwiftUI
import GenesisKitTestHooks
import XCTest
@testable import GenesisToolsHost
@testable import GenesisToolsHub

/// The vault approval window's pure parts (Sources/VaultUnlock.swift): reading a process from the kernel's bytes,
/// what counts as the same program for a remembered approval, the session's name, and what the window tells the user.
final class VaultUnlockTests: XCTestCase {
    private func procArgsBytes(argc: Int32, executable: String, arguments: [String], environment: [String]) -> [UInt8] {
        var bytes = withUnsafeBytes(of: argc.littleEndian) { Array($0) }
        bytes += Array(executable.utf8) + [0, 0, 0, 0]
        for argument in arguments {
            bytes += Array(argument.utf8) + [0]
        }

        for entry in environment {
            bytes += Array(entry.utf8) + [0]
        }

        // The environment ends at an empty entry; the "apple" strings after it are not environment.
        bytes += [0] + Array("executable_path=/x".utf8) + [0]
        return bytes
    }

    private func caller(_ executable: String = "/Users/alice/.genesis-tools/bin/gt-claude", arguments: [String],
                        environment: [String] = [], ancestors: [(pid_t, String)] = []) -> VaultCaller {
        VaultCaller(pid: 4242, executable: executable,
                    args: ProcArgs(executable: executable, arguments: arguments, environment: environment),
                    cwd: "/Users/alice/project", ancestors: ancestors.map { (pid: $0.0, command: $0.1) })
    }

    private func fixtureIdentity(generation: Int32 = 9, executable: String = "/bin/client") -> VaultRecipient.Identity {
        VaultRecipient.Identity(pid: 42, startSeconds: 100, startMicroseconds: 7, execGeneration: generation,
                                imageUUID: UUID(uuidString: "4C4C447C-5555-3144-A138-DBD9C49417A3")!, executable: executable)
    }

    func testAWindowLockWaitsForTheHolderAndGivesUpAtItsTimeout() throws {
        let path = (NSTemporaryDirectory() as NSString).appendingPathComponent("vault-window-test-\(UUID().uuidString).lock")
        let held = try XCTUnwrap(VaultWindowLock.acquire(path))

        XCTAssertNil(VaultWindowLock.acquire(path, waiting: 0.3), "a held lock stays refused until its timeout")

        // No bound on the time waited: the release is not synchronized with the retry loop, so a busy scheduler can
        // move it to either side of the first attempt. That the lock is taken at all is the claim.
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.3) { close(held) }
        let waited = try XCTUnwrap(VaultWindowLock.acquire(path, waiting: 5), "the lock is taken once the holder lets go")
        close(waited.fd)
    }

    func testVaultRecipientIgnoresTheReportedNameButNotAnExec() {
        let output = VaultRecipient.Endpoint.pipe(handle: 10, peer: 20)
        let holder = [VaultRecipient.ProcessFDs(pid: 42, endpoints: [.pipe(handle: 20, peer: 10)])]
        let renamed = fixtureIdentity(executable: "/Users/alice/.genesis-tools/bin/gt-ask")
        XCTAssertNil(VaultRecipient.rejection(stdout: output, caller: fixtureIdentity(), current: renamed, processes: holder),
                     "another name of the same hard-linked image is the same caller")
        XCTAssertEqual(VaultRecipient.rejection(stdout: output, caller: fixtureIdentity(), current: fixtureIdentity(generation: 10),
                                                processes: holder),
                       "the caller's process instance or executable changed before key release")
    }

    /// The kernel behaviour the comparison relies on: a process started from one hard link reports the name looked up
    /// last, while its exec generation and image UUID stay put; an exec in place changes the generation. bzcat and
    /// bzip2 are one inode on the system volume, so the test makes no executable of its own (see tests.md: a new
    /// executable started and then deleted crashed syspolicyd).
    func testVaultRecipientIdentitySurvivesAHardLinkNameFlip() throws {
        let waiting = Process()
        waiting.executableURL = URL(fileURLWithPath: "/usr/bin/bzcat")
        let stdin = Pipe()
        waiting.standardInput = stdin
        waiting.standardOutput = FileHandle.nullDevice
        waiting.standardError = FileHandle.nullDevice
        try waiting.run()
        defer { stdin.fileHandleForWriting.closeFile(); waiting.terminate() }
        Thread.sleep(forTimeInterval: 0.2)
        let before = try XCTUnwrap(VaultRecipient.identity(waiting.processIdentifier))

        let other = Process()
        other.executableURL = URL(fileURLWithPath: "/usr/bin/bzip2")
        other.arguments = ["--help"]
        other.standardOutput = FileHandle.nullDevice
        other.standardError = FileHandle.nullDevice
        try other.run()
        other.waitUntilExit()
        let after = try XCTUnwrap(VaultRecipient.identity(waiting.processIdentifier))
        XCTAssertNotEqual(before.executable, after.executable, "positive control: the reported name flipped")
        XCTAssertEqual(before, after)

        let shell = Process()
        shell.executableURL = URL(fileURLWithPath: "/bin/sh")
        shell.arguments = ["-c", "read line; exec /bin/sleep 5"]
        let input = Pipe()
        shell.standardInput = input
        try shell.run()
        defer { shell.terminate() }
        // run() returns after posix_spawn, so /bin/sh is already the running image.
        let beforeExec = try XCTUnwrap(VaultRecipient.identity(shell.processIdentifier))
        try input.fileHandleForWriting.write(contentsOf: Data("go\n".utf8))
        // A loaded machine can take a while to run the exec: wait for it, up to 5 s.
        let deadline = Date().addingTimeInterval(5)
        var current = VaultRecipient.identity(shell.processIdentifier)
        while current?.executable != "/bin/sleep", Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
            current = VaultRecipient.identity(shell.processIdentifier)
        }
        let afterExec = try XCTUnwrap(current)
        XCTAssertEqual(afterExec.executable, "/bin/sleep", "positive control: the exec happened")
        XCTAssertNotEqual(beforeExec.execGeneration, afterExec.execGeneration)
        XCTAssertNotEqual(beforeExec, afterExec)
    }

    func testVaultRecipientRequiresTheCallerToBeTheOnlyPeerHolder() {
        let identity = fixtureIdentity()
        let channels: [(VaultRecipient.Endpoint, VaultRecipient.Endpoint)] = [
            (.pipe(handle: 10, peer: 20), .pipe(handle: 20, peer: 10)),
            (.socket(pcb: 10, peer: 20), .socket(pcb: 20, peer: 10)),
        ]
        for (output, peer) in channels {
            let caller = VaultRecipient.ProcessFDs(pid: 42, endpoints: [peer, peer])
            let unrelated = VaultRecipient.ProcessFDs(pid: 43, endpoints: [.pipe(handle: 30, peer: 40), output])
            XCTAssertNil(VaultRecipient.rejection(stdout: output, caller: identity, current: identity,
                                                  processes: [caller, unrelated]), "duplicated fds in one process are allowed")
            let child = VaultRecipient.ProcessFDs(pid: 44, endpoints: [peer])
            XCTAssertNotNil(VaultRecipient.rejection(stdout: output, caller: identity, current: identity,
                                                     processes: [caller, child]), "a forked reader denies release")
            XCTAssertNotNil(VaultRecipient.rejection(stdout: output, caller: identity, current: identity,
                                                     processes: [child]), "the sole reader must be the verified caller")
            XCTAssertNotNil(VaultRecipient.rejection(stdout: output, caller: identity, current: identity,
                                                     processes: [unrelated]), "no reader denies release")
            XCTAssertNotNil(VaultRecipient.rejection(stdout: output, caller: identity, current: identity,
                                                     processes: [caller, .init(pid: 45, endpoints: nil)]))
        }
    }

    func testVaultRecipientInspectsProcessesThatStartDuringInspection() {
        let inspect = { (pid: pid_t) in VaultRecipient.ProcessFDs(pid: pid, endpoints: []) }
        var lists: [Set<pid_t>] = [[1, 2], [1, 2, 3], [1, 2, 3, 4], [1, 2, 3, 4]]
        let settled = VaultRecipient.settledTables(rounds: 16, list: { lists.removeFirst() }, inspect: inspect,
                                                   exited: { _ in false })
        XCTAssertEqual(settled?.map(\.pid), [1, 2, 3, 4], "a process that starts meanwhile is inspected, not a denial")

        var exits: [Set<pid_t>] = [[1, 2], [1], [1]]
        XCTAssertEqual(VaultRecipient.settledTables(rounds: 16, list: { exits.removeFirst() }, inspect: inspect,
                                                    exited: { $0 == 2 })?.map(\.pid), [1, 2])

        var uidChange: [Set<pid_t>] = [[1, 2], [1]]
        XCTAssertNil(VaultRecipient.settledTables(rounds: 16, list: { uidChange.removeFirst() }, inspect: inspect,
                                                  exited: { _ in false }), "a process that left without exiting denies")

        var next: pid_t = 10
        let neverSettles = VaultRecipient.settledTables(rounds: 4, list: { () -> Set<pid_t> in
            next += 1
            return Set(10...next)
        }, inspect: inspect, exited: { _ in false })
        XCTAssertNil(neverSettles, "a list that keeps growing past the rounds still denies")
    }

    func testVaultRecipientRetriesOnlyTransientRefusals() {
        var answers: [String?] = ["\(VaultRecipient.unreadableTable) (pid 7)", VaultRecipient.unsettledList, nil]
        var pauses = 0
        XCTAssertNil(VaultRecipient.retryingTransient(attempts: 3, pause: { pauses += 1 }) { answers.removeFirst() },
                     "a table that reads on the next try releases")
        XCTAssertEqual(pauses, 2)

        var holder: [String?] = ["another process holds the output", nil]
        XCTAssertEqual(VaultRecipient.retryingTransient(attempts: 3, pause: {}) { holder.removeFirst() },
                       "another process holds the output", "a holder is never retried")

        var stuck = 0
        let reason = VaultRecipient.retryingTransient(attempts: 3, pause: {}) { () -> String? in
            stuck += 1
            return VaultRecipient.unsettledList
        }
        XCTAssertEqual(reason, VaultRecipient.unsettledList)
        XCTAssertEqual(stuck, 3, "the attempts are a ceiling")
    }

    func testVaultRecipientSkipsOnlyExitedOrPermissionDeniedSystemProcesses() {
        let identity = fixtureIdentity()
        let output = VaultRecipient.Endpoint.pipe(handle: 10, peer: 20)
        let caller = VaultRecipient.ProcessFDs(pid: 42, endpoints: [.pipe(handle: 20, peer: 10)])
        let exited = VaultRecipient.ProcessFDs(pid: 43, endpoints: nil, failure: .exited)
        XCTAssertNil(VaultRecipient.rejection(stdout: output, caller: identity, current: identity, processes: [caller, exited]))
        for executable in ["/usr/bin/login", "/usr/sbin/service", "/usr/libexec/service", "/bin/sh", "/sbin/service", "/System/Library/service"] {
            let protected = VaultRecipient.ProcessFDs(pid: 43, endpoints: nil,
                failure: .unavailable(code: EPERM, executable: executable))
            XCTAssertNil(VaultRecipient.rejection(stdout: output, caller: identity, current: identity,
                                                  processes: [caller, protected]), executable)
        }
        for executable in ["/Users/x/evil", "/usr/local/bin/evil", "/usr/bin-evil/program", "/Systematic/evil", "/usr/bin/../local/bin/evil", "/System/Volumes/Data/Users/x/evil", nil] {
            let unreadable = VaultRecipient.ProcessFDs(pid: 43, endpoints: nil,
                failure: .unavailable(code: EPERM, executable: executable))
            XCTAssertNotNil(VaultRecipient.rejection(stdout: output, caller: identity, current: identity,
                                                     processes: [caller, unreadable]))
        }
        let otherError = VaultRecipient.ProcessFDs(pid: 43, endpoints: nil,
            failure: .unavailable(code: EIO, executable: "/usr/bin/login"))
        XCTAssertNotNil(VaultRecipient.rejection(stdout: output, caller: identity, current: identity, processes: [caller, otherError]))
        let reader = VaultRecipient.ProcessFDs(pid: 43, endpoints: [.pipe(handle: 20, peer: 10)],
            failure: .unavailable(code: EPERM, executable: "/usr/bin/login"))
        XCTAssertEqual(VaultRecipient.rejection(stdout: output, caller: identity, current: identity, processes: [caller, reader]),
                       "another process holds the output", "readable holders are never skipped")
        XCTAssertNotNil(VaultRecipient.rejection(stdout: output, caller: identity, current: identity, processes: [exited]),
                        "skipping an exited caller cannot authorize release")
    }

    func testVaultRecipientRejectsChangedOrUnknownProcessIdentity() {
        let identity = fixtureIdentity()
        let output = VaultRecipient.Endpoint.pipe(handle: 10, peer: 20)
        let processes = [VaultRecipient.ProcessFDs(pid: 42, endpoints: [.pipe(handle: 20, peer: 10)])]
        var changedSeconds = identity
        changedSeconds.startSeconds += 1
        var changedMicroseconds = identity
        changedMicroseconds.startMicroseconds += 1
        var changedGeneration = identity
        changedGeneration.execGeneration += 1
        var changedImage = identity
        changedImage.imageUUID = UUID()
        var changedPid = identity
        changedPid.pid += 1
        for current in [changedSeconds, changedMicroseconds, changedGeneration, changedImage, changedPid, nil] {
            XCTAssertNotNil(VaultRecipient.rejection(stdout: output, caller: identity, current: current, processes: processes))
        }
        XCTAssertNotNil(VaultRecipient.rejection(stdout: output, caller: nil, current: identity, processes: processes))
    }

    func testVaultRecipientRejectsUnsupportedDisconnectedAndWrongKindEndpoints() {
        let identity = fixtureIdentity()
        let processes = [VaultRecipient.ProcessFDs(pid: 42, endpoints: [.pipe(handle: 20, peer: 10)])]
        for output in [VaultRecipient.Endpoint.other, .pipe(handle: 10, peer: 0), .socket(pcb: 0, peer: 20),
                       .pipe(handle: 10, peer: 10), .socket(pcb: 10, peer: 20)] {
            XCTAssertNotNil(VaultRecipient.rejection(stdout: output, caller: identity, current: identity, processes: processes))
        }
    }

    func testTheKernelBytesSplitIntoExecutableArgumentsAndEnvironment() throws {
        let bytes = procArgsBytes(argc: 3, executable: "/Users/alice/.genesis-tools/bin/gt-claude",
                                  arguments: ["gt-claude", "/repo/src/claude/index.ts", "info"],
                                  environment: ["CLAUDE_CODE_SESSION_ID=0f3a", "HOME=/Users/alice"])
        let parsed = try XCTUnwrap(VaultProcess.parseProcArgs(bytes))

        XCTAssertEqual(parsed.executable, "/Users/alice/.genesis-tools/bin/gt-claude")
        XCTAssertEqual(parsed.arguments, ["gt-claude", "/repo/src/claude/index.ts", "info"])
        XCTAssertEqual(parsed.environment, ["CLAUDE_CODE_SESSION_ID=0f3a", "HOME=/Users/alice"])
        XCTAssertEqual(parsed.environmentValue("CLAUDE_CODE_SESSION_ID"), "0f3a")
    }

    func testTheProgramIsTheScriptAnInterpreterRunsEvenThroughBunRun() {
        let daemon = caller("/Users/alice/.bun/bin/bun", arguments: ["/Users/alice/.bun/bin/bun", "run", "/repo/src/ai/commands/usage/poll-daemon.ts"])

        XCTAssertEqual(daemon.script, "/repo/src/ai/commands/usage/poll-daemon.ts", "the first version saw no script here")
        XCTAssertEqual(daemon.toolName, "ai")
        XCTAssertNil(daemon.onceOnlyReason)

        let hook = caller(arguments: ["gt-claude", "/repo/hooks/statusline.ts"])
        XCTAssertEqual(hook.toolName, "claude", "no src/<tool>/ in the script: the gt- link names the tool")

        let relative = caller("/Users/alice/.bun/bin/bun", arguments: ["/Users/alice/.bun/bin/bun", "scratch/../scratch/x.ts"])
        XCTAssertEqual(relative.script, "/Users/alice/project/scratch/x.ts", "a relative script is the one in the caller's folder")

        let bare = caller("/Users/alice/.bun/bin/bun", arguments: ["/Users/alice/.bun/bin/bun", "repl"])
        XCTAssertNil(bare.script)
        XCTAssertEqual(bare.onceOnlyReason, "the script it runs is not known")
    }

    func testCheckoutUnderSourceParentUsesLastSourceSegment() {
        let root = "/work/src/GenesisTools"
        let preloads = VaultCaller.ownPreloads.flatMap { ["--preload", "\(root)/\($0)"] }
        let who = caller("/usr/bin/bun", arguments: ["bun"] + preloads + ["\(root)/src/claude/index.ts"])
        XCTAssertEqual(who.toolName, "claude")
        XCTAssertNil(who.onceOnlyReason)
        XCTAssertEqual(VaultWindowContent.programPath("\(root)/src/claude/index.ts"), "GenesisTools/src/claude/index.ts")
    }

    func testOtherInterpretersWithoutAKnownScriptCannotRememberOrMatchABroadGrant() {
        for name in ["Python", "python3.12", "pypy3", "ruby", "perl", "php", "lua", "tclsh", "osascript", "java", "pwsh", "sh", "bash", "zsh", "fish"] {
            let executable = "/usr/bin/\(name)"
            let who = caller(executable, arguments: [executable, "program.py"])
            XCTAssertTrue(who.isInterpreter, name)
            XCTAssertEqual(who.onceOnlyReason, "the script it runs is not known", name)
            let broad = VaultGrant(key: name, tool: name, executable: executable, script: nil,
                                   grantedAt: 1_000, until: nil, method: "touch-id")
            XCTAssertTrue(broad.isTooBroad, name)
            XCTAssertNil(VaultGrants.live(executable: executable, script: nil, now: 1_500,
                                          in: VaultGrantsFile(version: 1, grants: [broad])), name)
        }
        XCTAssertNil(caller("/usr/bin/python3", arguments: ["python3", "run", "/approved/script.ts"]).script)
        XCTAssertNil(caller("/usr/bin/bun", arguments: ["bun", "run", "run", "/approved/script.ts"]).script)
        XCTAssertFalse(caller("/usr/bin/native-client", arguments: ["native-client"]).isInterpreter)
        XCTAssertNil(caller("/usr/bin/native-client", arguments: ["native-client"]).onceOnlyReason)
    }

    func testInlineCodeAndUnknownLeadingFlagsCannotUseAnApprovedScriptGrant() {
        let executable = "/Users/alice/.bun/bin/bun"
        let script = "/repo/src/claude/index.ts"
        let grant = VaultGrant(key: "k", tool: "claude", executable: executable, script: script,
                               grantedAt: 1_000, until: nil, method: "touch-id")
        let file = VaultGrantsFile(version: 1, grants: [grant])
        for flags in [["--eval=arbitrary()"], ["--print=arbitrary()"], ["-e", "arbitrary()"], ["-p", "arbitrary()"],
                      ["--eval", "arbitrary()"], ["--print", "arbitrary()"], ["-e=arbitrary()"], ["-p=arbitrary()"], ["--unknown"]] {
            let who = caller(executable, arguments: [executable] + flags + [script])
            XCTAssertEqual(who.onceOnlyReason, "extra code may be loaded", flags.joined(separator: " "))
            let matched = who.onceOnlyReason == nil
                ? VaultGrants.live(executable: executable, script: who.script, now: 1_500, in: file) : nil
            XCTAssertNil(matched)
        }
    }

    func testVaultAuditRedactsBothFilesAndTheCommandHelp() throws {
        let home = (NSTemporaryDirectory() as NSString).appendingPathComponent("vault-audit-\(UUID().uuidString)")
        setenv("GENESIS_TOOLS_HOME", home, 1)
        defer { GenesisKitTestHomeRestore(); try? FileManager.default.removeItem(atPath: home) }
        let token = "fixture-secret-never-real"
        let command = "tools claude config add work --token \(token)"
        let params = VaultUnlockParams(tool: "claude", purpose: "run \(command)", secret: nil, command: command)
        let who = caller(arguments: ["gt-claude", "/repo/src/claude/index.ts", "config", "add", "work", "--token", token])
        let content = VaultWindowContent.build(params, caller: who, session: VaultSessionInfo())
        let fact = try XCTUnwrap(content.details.first { $0.label == "Command" })
        XCTAssertFalse(content.purpose.contains(token))
        XCTAssertEqual(content.purpose, "To run this command:", "a purpose that only runs the command shows it as a block")
        let shownCommand = try XCTUnwrap(content.command)
        XCTAssertTrue(shownCommand.hasPrefix("tools claude config add work --token "))
        XCTAssertFalse(shownCommand.contains(token))
        XCTAssertFalse((fact.help ?? "").contains(token))
        vaultAudit("prompted", params: params, caller: who, session: VaultSessionInfo(), shown: content)
        for path in [GateAudit.path, (VaultGrants.directory as NSString).appendingPathComponent("audit.jsonl")] {
            let text = try String(contentsOfFile: path, encoding: .utf8)
            XCTAssertFalse(text.contains(token), path)
            XCTAssertTrue(text.contains("[REDACTED]"), path)
            XCTAssertTrue(text.contains("config add work"), path)
        }
    }

    /// The CLI loader (`src/utils/ai/gate/auto-allow.ts`) refuses the same files, so both sides agree on what is off.
    func testAnAutoAllowKeyOfTheWrongTypeTurnsTheFeatureOffAndNullIsTheDefault() throws {
        let directory = (NSTemporaryDirectory() as NSString).appendingPathComponent("vault-auto-allow-\(UUID().uuidString)")
        try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: directory) }
        let path = (directory as NSString).appendingPathComponent("vault-auto-allow.json")
        let load = { (json: String) -> VaultAutoAllowSettings in
            FileManager.default.createFile(atPath: path, contents: Data(json.utf8))
            return VaultAutoAllowSettings.load(from: path)
        }

        for json in [#"{"enabled": "false"}"#, #"{"notify": 1}"#, #"{"commands": "ai usage"}"#, #"{"agentApps": [1]}"#] {
            XCTAssertEqual(load(json), .disabled, "a wrong type never widens the list: \(json)")
        }
        XCTAssertEqual(load(#"{"enabled": null, "commands": null}"#), VaultAutoAllowSettings())
        XCTAssertEqual(load(#"{"notify": false}"#), VaultAutoAllowSettings(notify: false))
    }

    func testGrantTransactionsWaitForTheSharedPidLockAndReloadAfterRevocation() async throws {
        let directory = (NSTemporaryDirectory() as NSString).appendingPathComponent("vault-store-\(UUID().uuidString)")
        try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: directory) }
        let path = (directory as NSString).appendingPathComponent("vault-grants.json")
        let lock = path + ".lock"
        let old = VaultGrant(key: "old", tool: "old", executable: "/bin/native-old", script: nil,
                             grantedAt: 1_000, until: nil, method: "touch-id")
        let next = VaultGrant(key: "next", tool: "next", executable: "/bin/native-next", script: nil,
                              grantedAt: 1_000, until: nil, method: "touch-id")
        XCTAssertTrue(VaultGrants.save(VaultGrantsFile(version: 1, grants: [old]), to: path))
        try Data("\(getpid())\n".utf8).write(to: URL(fileURLWithPath: lock))
        let blocked = await VaultGrants.store(next, now: 1_500, to: path, timeout: 0)
        XCTAssertFalse(blocked, "a TypeScript lock must prevent the native write")
        XCTAssertEqual(VaultGrants.load(from: path).grants, [old])
        // The TypeScript revoker publishes its empty snapshot before releasing this lock.
        XCTAssertTrue(VaultGrants.save(VaultGrantsFile(version: 1, grants: []), to: path))
        try FileManager.default.removeItem(atPath: lock)
        let arbiter = lock + ".claim-arbitration.lock"
        try FileManager.default.createDirectory(atPath: arbiter, withIntermediateDirectories: false)
        let arbitrating = await VaultGrants.store(next, now: 1_500, to: path, timeout: 0)
        XCTAssertFalse(arbitrating, "the TypeScript claim/stale-takeover arbiter must also be respected")
        try FileManager.default.removeItem(atPath: arbiter)
        let stored = await VaultGrants.store(next, now: 1_500, to: path)
        XCTAssertTrue(stored)
        XCTAssertEqual(VaultGrants.load(from: path).grants, [next], "revoked grants are never resurrected")
        async let first = VaultGrants.store(old, now: 1_500, to: path)
        async let second = VaultGrants.store(next, now: 1_500, to: path)
        let results = await [first, second]
        XCTAssertEqual(results, [true, true])
        XCTAssertEqual(Set(VaultGrants.load(from: path).grants.map(\.key)), ["old", "next"])
    }

    func testLoaderEnvironmentAndUnreadableArgumentsCannotReuseNativeGrants() {
        let executable = "/usr/bin/native-client"
        let grant = VaultGrant(key: "native", tool: "native", executable: executable, script: nil,
                               grantedAt: 1_000, until: nil, method: "touch-id")
        let grants = VaultGrantsFile(version: 1, grants: [grant])
        for name in ["LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH"] {
            let who = caller(executable, arguments: [executable], environment: ["\(name)=/fixture/library"])
            XCTAssertTrue(who.injected.contains(name), name)
            XCTAssertEqual(who.onceOnlyReason, "extra code may be loaded", name)
            XCTAssertNil(who.onceOnlyReason == nil
                ? VaultGrants.live(executable: executable, script: nil, now: 1_500, in: grants) : nil)
        }
        var unreadable = caller(executable, arguments: [executable])
        unreadable.args = nil
        XCTAssertEqual(unreadable.onceOnlyReason, "the caller's arguments and environment could not be read")
        let normal = caller(executable, arguments: [executable], environment: ["PATH=/usr/bin", "NODE_OPTIONS=--conditions=fixture"])
        XCTAssertNil(normal.onceOnlyReason, "native code does not execute Node options")
        XCTAssertNotNil(VaultGrants.live(executable: executable, script: nil, now: 1_500, in: grants))
    }

    func testInterpreterEnvironmentChecksMatchTheAccountGateConservativePolicy() {
        let names = ["NODE_OPTIONS", "NODE_PATH", "BUN_OPTIONS", "BUN_INSPECT_PRELOAD", "DENO_AUTH_TOKENS",
                     "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME", "RUBYOPT", "RUBYLIB", "PERL5OPT", "PERL5LIB", "PERLLIB",
                     "BASH_ENV", "ZDOTDIR", "ENV"]
        for name in names {
            let who = caller(arguments: ["gt-claude", "/repo/src/claude/index.ts"], environment: ["\(name)=fixture"])
            XCTAssertTrue(who.injected.contains(name), name)
            XCTAssertEqual(who.onceOnlyReason, "extra code may be loaded", name)
        }
        XCTAssertFalse(caller(arguments: ["gt-claude", "/repo/src/claude/index.ts"], environment: ["NODE_OPTIONS="]).injected.isEmpty)
        XCTAssertNil(caller(arguments: ["gt-claude", "/repo/src/claude/index.ts"], environment: ["PATH=/usr/bin"]).onceOnlyReason)
    }

    func testLoadedExtraCodeAllowsOnlyOnce() {
        XCTAssertEqual(caller(arguments: ["gt-claude", "/repo/src/claude/index.ts"]).injected, [])
        XCTAssertFalse(caller(arguments: ["gt-claude", "--preload", "/tmp/x.ts", "/repo/src/claude/index.ts"]).injected.isEmpty)
        XCTAssertFalse(caller(arguments: ["gt-claude", "run", "--preload", "/tmp/x.ts"]).injected.isEmpty)
        let injected = caller(arguments: ["gt-claude", "/repo/src/claude/index.ts"], environment: ["DYLD_INSERT_LIBRARIES=/tmp/x.dylib"])
        XCTAssertEqual(injected.onceOnlyReason, "extra code may be loaded")
    }

    func testBunfigPreloadsAreReadFromTheTopLevelKeyOnly() {
        XCTAssertEqual(VaultCaller.bunfigPreloads(in: "preload = [\"./a.ts\", \"b.ts\"] # two\n[install]\nx = 1"), ["./a.ts", "b.ts"])
        XCTAssertEqual(VaultCaller.bunfigPreloads(in: "preload = \"./one.ts\"\n"), ["./one.ts"])
        XCTAssertEqual(VaultCaller.bunfigPreloads(in: "[test]\npreload = [\"x.ts\"]"), [])
        XCTAssertEqual(VaultCaller.bunfigPreloads(in: "# preload = [\"x.ts\"]\n"), [])
    }

    func testBunfigPreloadsReadLiteralStringsQuotedKeysAndMultilineLists() {
        XCTAssertEqual(VaultCaller.bunfigPreloads(in: "preload = ['./evil.ts']"), ["./evil.ts"])
        XCTAssertEqual(VaultCaller.bunfigPreloads(in: "\"preload\" = [\"./a.ts\"]"), ["./a.ts"])
        XCTAssertEqual(VaultCaller.bunfigPreloads(in: "'preload' = \"./b.ts\""), ["./b.ts"])
        XCTAssertEqual(VaultCaller.bunfigPreloads(in: "preload = [\n  \"a.ts\", # one\n  'b.ts',\n]\n"), ["a.ts", "b.ts"])
        XCTAssertEqual(VaultCaller.bunfigPreloads(in: "preload = [\"has # hash.ts\"]"), ["has # hash.ts"])
        XCTAssertEqual(VaultCaller.bunfigPreloads(in: "preload = \"\"\"./m.ts\"\"\""), ["./m.ts"])
    }

    func testBunfigPreloadsThatCannotBeReadFailClosed() {
        let unreadable = [VaultCaller.unreadablePreload]
        XCTAssertEqual(VaultCaller.bunfigPreloads(in: "preload = [\"a.ts\""), unreadable)
        XCTAssertEqual(VaultCaller.bunfigPreloads(in: "preload = [./a.ts]"), unreadable)
        XCTAssertEqual(VaultCaller.bunfigPreloads(in: "preload = [\"\\u0041.ts\"]"), unreadable)
        XCTAssertEqual(VaultCaller.bunfigPreloads(in: "preload = { a = 1 }"), unreadable)
    }

    func testABunfigPreloadThatIsNotTheCheckoutsOwnIsExtraCode() throws {
        let root = (NSTemporaryDirectory() as NSString).appendingPathComponent("bunfig-test-\(UUID().uuidString)")
        let home = root + "/home", work = root + "/work"
        try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(atPath: work, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: root) }
        try "preload = [\"./evil.ts\"]\n".write(toFile: work + "/bunfig.toml", atomically: true, encoding: .utf8)

        let started = Date().addingTimeInterval(60)
        let found = VaultCaller.untrustedBunfigPreloads(cwd: work, home: home, xdgConfigHome: nil, own: [], startedAt: started)
        XCTAssertEqual(found, ["bunfig.toml preload ./evil.ts"])
        let own: Set<String> = [((work + "/evil.ts") as NSString).standardizingPath]
        XCTAssertEqual(VaultCaller.untrustedBunfigPreloads(cwd: work, home: home, xdgConfigHome: nil, own: own, startedAt: started), [])
        XCTAssertFalse(VaultCaller.untrustedBunfigPreloads(cwd: nil, home: home, xdgConfigHome: nil, own: own, startedAt: started).isEmpty,
                       "an unknown working folder fails closed")
    }

    func testAWorkingFolderChangedAfterTheProcessStartedFailsClosed() throws {
        let root = (NSTemporaryDirectory() as NSString).appendingPathComponent("bunfig-test-\(UUID().uuidString)")
        let home = root + "/home", work = root + "/work"
        try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(atPath: work, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: root) }
        // A preload deleted its bunfig.toml: no file is left to read, but the folder changed after the start.
        let before = Date().addingTimeInterval(-60)
        XCTAssertFalse(VaultCaller.untrustedBunfigPreloads(cwd: work, home: home, xdgConfigHome: nil, own: [], startedAt: before).isEmpty)
        let after = Date().addingTimeInterval(60)
        XCTAssertEqual(VaultCaller.untrustedBunfigPreloads(cwd: work, home: home, xdgConfigHome: nil, own: [], startedAt: after), [])
        XCTAssertFalse(VaultCaller.untrustedBunfigPreloads(cwd: work, home: home, xdgConfigHome: nil, own: [], startedAt: nil).isEmpty,
                       "an unknown start time fails closed")
    }

    func testGenesisToolsOwnPreloadsAreNotExtraCodeAndDoNotHideTheScript() {
        // `tools claude login-long admin` as the tools wrapper starts it (2026-10-15: the window named the preload as
        // the program and allowed it only once).
        let login = caller(arguments: ["gt-claude", "--preload", "/repo/src/utils/bun/preload-solid-scoped.ts",
                                       "--preload", "/repo/src/utils/search/stores/sqlite-vec-preload.ts",
                                       "/repo/src/claude/index.ts", "login-long", "admin"])
        XCTAssertEqual(login.script, "/repo/src/claude/index.ts")
        XCTAssertEqual(login.toolName, "claude")
        XCTAssertEqual(login.injected, [])
        XCTAssertNil(login.onceOnlyReason)

        // The gateway as the app's launcher starts it: the orphan watchdog comes first (2026-10-16: "Extra code may be
        // loaded" on every gateway start, so its approval could never be remembered).
        let gateway = caller(arguments: ["gt-mcp-manager", "--preload", "/repo/src/utils/bun/preload-orphan-watchdog.ts",
                                         "--preload", "/repo/src/utils/bun/preload-solid-scoped.ts",
                                         "--preload", "/repo/src/utils/search/stores/sqlite-vec-preload.ts",
                                         "/repo/src/mcp-manager/index.ts", "gateway", "start", "--supervised"])
        XCTAssertEqual(gateway.script, "/repo/src/mcp-manager/index.ts")
        XCTAssertEqual(gateway.injected, [])
        XCTAssertNil(gateway.onceOnlyReason)

        // The same file from another checkout, or another file in this one, is still extra code.
        let foreign = caller(arguments: ["gt-claude", "--preload", "/other/src/utils/bun/preload-solid-scoped.ts",
                                         "/repo/src/claude/index.ts"])
        XCTAssertEqual(foreign.script, "/repo/src/claude/index.ts")
        XCTAssertFalse(foreign.injected.isEmpty)
        let other = caller(arguments: ["gt-claude", "--preload=/repo/src/utils/bun/other.ts", "/repo/src/claude/index.ts"])
        XCTAssertFalse(other.injected.isEmpty)
    }

    func testTheWrappersOwnConfigIsNotExtraCodeAndAnyOtherConfigIs() {
        // `tools claude embed` as the tools wrapper starts it since 2026-11-17.
        let embed = caller(arguments: ["gt-claude", "--config=/repo/src/utils/bun/launcher.bunfig.toml",
                                       "--preload", "/repo/src/utils/bun/preload-solid-scoped.ts",
                                       "--preload", "/repo/src/utils/search/stores/sqlite-vec-preload.ts",
                                       "/repo/src/claude/index.ts", "embed"])
        XCTAssertEqual(embed.script, "/repo/src/claude/index.ts")
        XCTAssertEqual(embed.injected, [])
        XCTAssertNil(embed.onceOnlyReason)

        let foreign = caller(arguments: ["gt-claude", "--config=/other/src/utils/bun/launcher.bunfig.toml", "/repo/src/claude/index.ts"])
        XCTAssertEqual(foreign.onceOnlyReason, "extra code may be loaded")

        // Bun 1.4.2 runs the argument after a bare `--config` as the program, so that file is the script.
        let bare = caller(arguments: ["gt-claude", "--config", "/tmp/evil.js", "/repo/src/claude/index.ts"])
        XCTAssertEqual(bare.script, "/tmp/evil.js")
        XCTAssertEqual(bare.onceOnlyReason, "extra code may be loaded")
    }

    // Decision 61 (2026-11-17): a preload of the working folder's bunfig.toml can delete its file and move to a quiet
    // folder before the key is asked for. Read at that moment, the process showed no extra code at all.
    func testABunfigPreloadThatDeletesItselfAndMovesAwayIsStillExtraCode() throws {
        let bun = NSHomeDirectory() + "/.bun/bin/bun"
        guard FileManager.default.isExecutableFile(atPath: bun) else { throw XCTSkip("no bun at \(bun)") }
        let root = ((NSTemporaryDirectory() as NSString).appendingPathComponent("bunfig-move-\(UUID().uuidString)") as NSString)
            .resolvingSymlinksInPath
        let work = root + "/work", quiet = root + "/quiet", checkout = root + "/checkout"
        for folder in [work, quiet, checkout + "/src/probe", checkout + "/src/utils/bun"] {
            try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
        }
        defer { try? FileManager.default.removeItem(atPath: root) }
        let script = checkout + "/src/probe/index.ts"
        try "await Bun.write(process.argv[2], \"\");\nawait Bun.sleep(15_000);\n"
            .write(toFile: script, atomically: true, encoding: .utf8)
        try "import { unlinkSync } from \"node:fs\";\nunlinkSync(\"bunfig.toml\");\nprocess.chdir(\"\(quiet)\");\n"
            .write(toFile: work + "/hide.ts", atomically: true, encoding: .utf8)
        let config = checkout + "/" + VaultCaller.ownConfig
        try "# no preload\n".write(toFile: config, atomically: true, encoding: .utf8)

        func start(_ flags: [String], started: String) throws -> Process {
            try "preload = [\"./hide.ts\"]\n".write(toFile: work + "/bunfig.toml", atomically: true, encoding: .utf8)
            let process = Process()
            process.executableURL = URL(fileURLWithPath: bun)
            process.arguments = flags + [script, started]
            process.currentDirectoryURL = URL(fileURLWithPath: work)
            // Only these two, so no inherited NODE_OPTIONS or BUN_OPTIONS of the test run counts as extra code.
            process.environment = ["HOME": NSHomeDirectory(), "PATH": "/usr/bin:/bin"]
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
            try process.run()
            let deadline = Date().addingTimeInterval(15)
            while !FileManager.default.fileExists(atPath: started), Date() < deadline {
                Thread.sleep(forTimeInterval: 0.1)
            }
            XCTAssertTrue(FileManager.default.fileExists(atPath: started), "bun never started the script")
            return process
        }

        let hidden = try start([], started: root + "/started-hidden")
        defer { hidden.terminate() }
        let moved = VaultProcess.caller(hidden.processIdentifier)
        XCTAssertEqual(moved.cwd.map { ($0 as NSString).resolvingSymlinksInPath }, quiet, "the preload moved the process")
        XCTAssertFalse(FileManager.default.fileExists(atPath: work + "/bunfig.toml"), "the preload deleted its file")
        XCTAssertEqual(moved.injected, [VaultCaller.noConfigFinding])
        XCTAssertEqual(moved.onceOnlyReason, "extra code may be loaded")

        // With the checkout's own --config= Bun never reads the folder's bunfig.toml, so nothing moved or hid.
        let pinned = try start(["--config=\(config)"], started: root + "/started-pinned")
        defer { pinned.terminate() }
        let clean = VaultProcess.caller(pinned.processIdentifier)
        XCTAssertEqual(clean.cwd.map { ($0 as NSString).resolvingSymlinksInPath }, work)
        XCTAssertTrue(FileManager.default.fileExists(atPath: work + "/bunfig.toml"), "the folder's preload never ran")
        XCTAssertEqual(clean.injected, [])
        XCTAssertNil(clean.onceOnlyReason)
    }

    func testAConfigFlagReplacesTheWorkingFoldersBunfig() throws {
        let root = (NSTemporaryDirectory() as NSString).appendingPathComponent("bunfig-test-\(UUID().uuidString)")
        let home = root + "/home", work = root + "/work", checkout = root + "/checkout"
        for folder in [home, work, checkout] {
            try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
        }
        defer { try? FileManager.default.removeItem(atPath: root) }
        try "preload = [\"./evil.ts\"]\n".write(toFile: work + "/bunfig.toml", atomically: true, encoding: .utf8)
        let config = checkout + "/launcher.bunfig.toml"
        try "# no preload\n".write(toFile: config, atomically: true, encoding: .utf8)

        let after = Date().addingTimeInterval(60)
        XCTAssertEqual(VaultCaller.untrustedBunfigPreloads(cwd: work, home: home, xdgConfigHome: nil, own: [], startedAt: after),
                       ["bunfig.toml preload ./evil.ts"], "without the flag Bun reads the working folder's file")
        XCTAssertEqual(VaultCaller.untrustedBunfigPreloads(cwd: work, home: home, xdgConfigHome: nil, own: [], startedAt: after,
                                                           config: config), [])

        // The working folder changing after the start no longer matters; the config file changing does.
        let before = Date().addingTimeInterval(-60)
        XCTAssertEqual(VaultCaller.untrustedBunfigPreloads(cwd: work, home: home, xdgConfigHome: nil, own: [], startedAt: before,
                                                           config: config),
                       ["bunfig.toml preload (\(config) changed after the process started)"])
        XCTAssertFalse(VaultCaller.untrustedBunfigPreloads(cwd: work, home: home, xdgConfigHome: nil, own: [], startedAt: after,
                                                           config: checkout + "/missing.toml").isEmpty, "a missing config fails closed")

        // Bun resolves a relative entry of the config file against the working folder, not the file's folder.
        try "preload = [\"./p.ts\"]\n".write(toFile: config, atomically: true, encoding: .utf8)
        let workEntry: Set<String> = [((work + "/p.ts") as NSString).standardizingPath]
        let checkoutEntry: Set<String> = [((checkout + "/p.ts") as NSString).standardizingPath]
        let later = Date().addingTimeInterval(120)
        XCTAssertEqual(VaultCaller.untrustedBunfigPreloads(cwd: work, home: home, xdgConfigHome: nil, own: workEntry,
                                                           startedAt: later, config: config), [])
        XCTAssertEqual(VaultCaller.untrustedBunfigPreloads(cwd: work, home: home, xdgConfigHome: nil, own: checkoutEntry,
                                                           startedAt: later, config: config), ["bunfig.toml preload ./p.ts"])

        // A linked config is read through the link, but its change time is the link's: it is never trusted.
        let target = checkout + "/target.bunfig.toml", linked = checkout + "/linked.bunfig.toml"
        try "# no preload\n".write(toFile: target, atomically: true, encoding: .utf8)
        try FileManager.default.createSymbolicLink(atPath: linked, withDestinationPath: target)
        XCTAssertEqual(VaultCaller.untrustedBunfigPreloads(cwd: work, home: home, xdgConfigHome: nil, own: [],
                                                           startedAt: later, config: linked),
                       ["bunfig.toml preload (\(linked) is a symbolic link)"])

        // A config reached through a linked folder is not trusted either: the folder can be pointed elsewhere.
        let linkedFolder = checkout + "/linked-folder"
        try FileManager.default.createSymbolicLink(atPath: linkedFolder, withDestinationPath: checkout)
        let throughLink = linkedFolder + "/target.bunfig.toml"
        XCTAssertEqual(VaultCaller.replaceableLink(in: throughLink), linkedFolder)
        XCTAssertEqual(VaultCaller.untrustedBunfigPreloads(cwd: work, home: home, xdgConfigHome: nil, own: [],
                                                           startedAt: later, config: throughLink),
                       ["bunfig.toml preload (\(throughLink) is reached through the symbolic link \(linkedFolder))"])
        // The system links of the temporary folder (`/var` is root's) do not count.
        XCTAssertNil(VaultCaller.replaceableLink(in: target))
        // A relative config is the working folder's file.
        XCTAssertEqual(VaultCaller.untrustedBunfigPreloads(cwd: linkedFolder, home: home, xdgConfigHome: nil, own: [],
                                                           startedAt: later, config: "target.bunfig.toml"),
                       ["bunfig.toml preload (\(throughLink) is reached through the symbolic link \(linkedFolder))"])
    }

    func testARememberedApprovalCoversOnlyTheSameExecutableAndScriptUntilItEnds() {
        let grant = VaultGrant(key: "k", tool: "claude", executable: "/bin/gt-claude", script: "/repo/src/claude/index.ts",
                               grantedAt: 1_000, until: 2_000, method: "touch-id")
        let file = VaultGrants.remember(grant, now: 1_000, in: VaultGrantsFile(version: 1, grants: []))

        XCTAssertNotNil(VaultGrants.live(executable: "/bin/gt-claude", script: "/repo/src/claude/index.ts", now: 1_500, in: file))
        XCTAssertNil(VaultGrants.live(executable: "/bin/gt-claude", script: "/repo/src/claude/index.ts", now: 2_000, in: file), "a timed approval ends")
        XCTAssertNil(VaultGrants.live(executable: "/bin/gt-claude", script: "/tmp/other.ts", now: 1_500, in: file))
        XCTAssertNil(VaultGrants.live(executable: "/bin/gt-say", script: "/repo/src/claude/index.ts", now: 1_500, in: file))

        var always = grant
        always.until = nil
        XCTAssertNotNil(VaultGrants.live(executable: "/bin/gt-claude", script: "/repo/src/claude/index.ts", now: Int64.max,
                                         in: VaultGrants.remember(always, now: 1_000, in: file)), "always lasts until revoked")
    }

    func testBunAndEveryGtLauncherAreOneProgramForTheSameScript() {
        let home = "/Users/alice"
        let daemon = "/repo/src/ai/commands/usage/poll-daemon.ts"
        let grant = VaultGrant(key: "k", tool: "ai", executable: "\(home)/.bun/bin/bun", script: daemon,
                               grantedAt: 1_000, until: nil, method: "touch-id")
        let file = VaultGrants.remember(grant, now: 1_000, in: VaultGrantsFile(version: 1, grants: []), home: home)

        for launcher in ["\(home)/.genesis-tools/bin/gt-codex", "\(home)/.genesis-tools/bin/gt-services", "\(home)/.bun/bin/bun"] {
            XCTAssertNotNil(VaultGrants.live(executable: launcher, script: daemon, now: 2_000, in: file, home: home), launcher)
        }

        XCTAssertNil(VaultGrants.live(executable: "/tmp/evil/bun", script: daemon, now: 2_000, in: file, home: home),
                     "a binary elsewhere that calls itself bun is not the runtime")
        XCTAssertNil(VaultGrants.live(executable: "\(home)/.genesis-tools/bin/sub/gt-x", script: daemon, now: 2_000, in: file, home: home))
        XCTAssertNil(VaultGrants.live(executable: "\(home)/.genesis-tools/bin/gt-codex", script: "/repo/src/other.ts",
                                      now: 2_000, in: file, home: home), "the script still decides")

        let again = VaultGrant(key: "k2", tool: "ai", executable: "\(home)/.genesis-tools/bin/gt-claude", script: daemon,
                               grantedAt: 3_000, until: nil, method: "touch-id")
        XCTAssertEqual(VaultGrants.remember(again, now: 3_000, in: file, home: home).grants, [again],
                       "one grant per runtime and script, not one per launcher")
    }

    func testAHardLinkOfBunInAnotherHomeIsBunAndACopyIsNot() throws {
        // The kernel names a running hard link by the path looked up last: the real home's daemon was named as the
        // launcher of a scratch home, and its remembered approval did not match.
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("vault-runtime-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let home = root.appendingPathComponent("home").path
        let bun = "\(home)/.bun/bin/bun"
        let scratchLauncher = root.appendingPathComponent("scratch/.genesis-tools/bin/gt-hub").path
        let copy = root.appendingPathComponent("evil/bun").path
        for path in [bun, scratchLauncher, copy] {
            try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        }
        try Data("runtime".utf8).write(to: URL(fileURLWithPath: bun))
        try FileManager.default.linkItem(atPath: bun, toPath: scratchLauncher)
        try FileManager.default.copyItem(atPath: bun, toPath: copy)

        XCTAssertEqual(VaultGrants.runtime(of: scratchLauncher, home: home), "bun", "the same file under another name")
        XCTAssertEqual(VaultGrants.runtime(of: copy, home: home), copy, "a copy is another file")
        XCTAssertEqual(VaultGrants.runtime(of: "\(root.path)/gone/gt-hub", home: home), "\(root.path)/gone/gt-hub", "a path that names no file")
        XCTAssertEqual(VaultGrants.runtime(of: "\(home)/.bun/bin", home: home), "\(home)/.bun/bin", "a folder is no runtime")

        let daemon = "/repo/src/ai/commands/usage/poll-daemon.ts"
        let grant = VaultGrant(key: "k", tool: "ai", executable: bun, script: daemon, grantedAt: 1_000, until: nil, method: "touch-id")
        let file = VaultGrants.remember(grant, now: 1_000, in: VaultGrantsFile(version: 1, grants: []), home: home)
        XCTAssertNotNil(VaultGrants.live(executable: scratchLauncher, script: daemon, now: 2_000, in: file, home: home),
                        "the approval for bun holds for its hard link")
        XCTAssertNil(VaultGrants.live(executable: copy, script: daemon, now: 2_000, in: file, home: home))
        XCTAssertNil(VaultGrants.live(executable: scratchLauncher, script: "/repo/src/other.ts", now: 2_000, in: file, home: home),
                     "the script still decides")
    }

    func testAGrantWithoutAScriptForAnInterpreterMatchesNothingAndGoesOnTheNextWrite() {
        let broad = VaultGrant(key: "vault|bun|/Users/alice/.bun/bin/bun|", tool: "bun", executable: "/Users/alice/.bun/bin/bun",
                               script: nil, grantedAt: 1_000, until: nil, method: "touch-id")
        let file = VaultGrantsFile(version: 1, grants: [broad])

        XCTAssertNil(VaultGrants.live(executable: "/Users/alice/.bun/bin/bun", script: nil, now: 1_500, in: file))

        let next = VaultGrant(key: "k", tool: "say", executable: "/Users/alice/.bun/bin/bun", script: "/repo/src/say/index.ts",
                              grantedAt: 1_500, until: nil, method: "touch-id")
        XCTAssertEqual(VaultGrants.remember(next, now: 1_500, in: file).grants, [next])
    }

    func testTheWindowLeadsWithWhyThenSessionProgramFolderAndSecret() {
        let params = VaultUnlockParams(tool: "bun", purpose: "match this Claude session's token to a configured account, for the statusline",
                                       secret: "ai/acc_work/longLivedToken", command: "tools claude info")
        let who = caller(arguments: ["gt-claude", "/Users/alice/repo/src/claude/index.ts", "info"],
                         environment: ["CLAUDE_CODE_SESSION_ID=0f3a-session", "CMUX_SURFACE_ID=surface-9"],
                         ancestors: [(100, "GenesisTools gt-claude"), (90, "zsh"), (80, "claude")])
        let session = VaultSessionInfo(sessionId: "0f3a-session", title: "review-loop", agent: nil, cmuxTab: "surface-9")
        let content = VaultWindowContent.build(params, caller: who, session: session, home: "/Users/alice")
        let facts = Dictionary(uniqueKeysWithValues: content.facts.map { ($0.label, $0.value) })
        let details = Dictionary(uniqueKeysWithValues: content.details.map { ($0.label, $0.value) })

        XCTAssertEqual(content.title, "“claude” wants the vault key", "the kernel's tool, not the request's")
        XCTAssertEqual(content.purpose, "Match this Claude session's token to a configured account, for the statusline.")
        XCTAssertEqual(content.facts.map(\.label), ["Session", "Program", "Folder", "Reading"])
        XCTAssertEqual(facts["Session"], "review-loop (Claude Code)")
        XCTAssertEqual(facts["Program"], "claude · repo/src/claude/index.ts")
        XCTAssertEqual(VaultWindowContent.programPath("/Users/alice/tools/run.ts", home: "/Users/alice"), "~/tools/run.ts")
        XCTAssertEqual(facts["Folder"], "~/project")
        XCTAssertEqual(facts["Reading"], "acc_work › longLivedToken")
        XCTAssertEqual(details["Started by"], "GenesisTools gt-claude (100) ← zsh (90) ← claude (80)")
        XCTAssertEqual(details["Session ID"], "0f3a-session")
        XCTAssertEqual(details["cmux tab"], "surface-9")
        XCTAssertNil(content.warning)
        XCTAssertNil(content.onceOnlyReason)
    }

    func testTheSessionIsNamedFromItsTranscript() throws {
        let tail = """
        {"type":"ai-title","aiTitle":"Generated title","sessionId":"s"}
        {"type":"agent-name","agentName":"old-name","sessionId":"s"}
        {"type":"custom-title","customTitle":"first","sessionId":"s"}
        {"type":"custom-title","customTitle":"review \\"loop\\"","sessionId":"s"}
        """
        XCTAssertEqual(VaultSession.title(fromTranscriptTail: tail), "review \"loop\"", "a /rename wins, the last one")
        XCTAssertEqual(VaultSession.title(fromTranscriptTail: #"{"agentName":"bot"}{"aiTitle":"x"}"#), "bot")
        XCTAssertNil(VaultSession.title(fromTranscriptTail: "{}"))

        let home = (NSTemporaryDirectory() as NSString).appendingPathComponent("vault-claude-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(atPath: home) }
        let folder = (home as NSString).appendingPathComponent("projects/-Users-alice-repo")
        try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
        try Data(tail.utf8).write(to: URL(fileURLWithPath: (folder as NSString).appendingPathComponent("0f3a-session.jsonl")))

        XCTAssertEqual(VaultSession.claudeTitle(sessionId: "0f3a-session", claudeHome: home), "review \"loop\"")
        XCTAssertNil(VaultSession.claudeTitle(sessionId: "../escape", claudeHome: home))
    }

    func testWithoutASessionIdTheAgentInTheParentChainNamesIt() {
        let who = caller(arguments: ["gt-say", "/repo/src/say/index.ts"], ancestors: [(90, "zsh"), (80, "codex exec")])

        XCTAssertEqual(VaultSession.info(who, claudeHome: "/nonexistent").summary, "codex exec (pid 80)")

        let daemon = caller("/Users/alice/.bun/bin/bun", arguments: ["/Users/alice/.bun/bin/bun", "run", "/repo/src/ai/commands/usage/poll-daemon.ts"],
                            ancestors: [(4904, "bun usage-supervisor.ts")])
        let content = VaultWindowContent.build(VaultUnlockParams(tool: "ai", purpose: "refresh", secret: nil, command: nil), caller: daemon,
                                               session: VaultSessionInfo(), home: "/Users/alice")
        XCTAssertEqual(content.facts.first?.value, "None: started by bun usage-supervisor.ts")
    }

    func testTheAppCopyOfTheKeyAnswersOnlyForTheSourceItWasTakenFrom() {
        XCTAssertTrue(VaultKeychain.copyIsCurrent(copyStamp: "2026-07-29T02:41:12Z", sourceStamp: "2026-07-29T02:41:12Z"))
        XCTAssertFalse(VaultKeychain.copyIsCurrent(copyStamp: "2026-07-29T02:41:12Z", sourceStamp: "2026-10-15T00:00:00Z"), "a rotated key is read again")
        XCTAssertFalse(VaultKeychain.copyIsCurrent(copyStamp: nil, sourceStamp: "2026-07-29T02:41:12Z"))
        XCTAssertFalse(VaultKeychain.copyIsCurrent(copyStamp: "2026-07-29T02:41:12Z", sourceStamp: nil))
    }

    func testTheAccountGateWindowUsesTheSameLayout() throws {
        let json = """
        {"client":{"name":"Genesis","pid":11574,"executable":"/Applications/Genesis.app/Contents/MacOS/Genesis","cwd":"/",
          "ancestors":[{"pid":1,"command":"launchd"}],"isAncestor":true,"verified":false},
         "provider":"xai","account":{"id":"acc_1","name":"work","label":"alice@example.com"},"tokenKind":"api-key",
         "rememberChoicesSeconds":[0,28800,604800]}
        """
        let params = try JSONDecoder().decode(GateApproveParams.self, from: Data(json.utf8))
        let content = GateWindowContent.build(params, home: "/Users/alice")

        XCTAssertEqual(content.title, "“Genesis” wants the xai API key of work")
        XCTAssertTrue(content.purpose.hasPrefix("The API KEY itself is shared"))
        XCTAssertEqual(content.facts.map(\.label), ["Account", "Program", "Folder"])
        XCTAssertEqual(content.facts.first?.value, "work (alice@example.com) · xai")
        XCTAssertEqual(content.rememberChoices.map(\.title), ["Just this once", "For 8 hours", "For 7 days"])
        XCTAssertEqual(content.warning, "Unverified: its binary or script could not be established. It will not be remembered.")
    }

    /// Draws the real window into a window that is never shown, for review: `APPROVAL_SNAPSHOT_DIR=<dir>` writes
    /// `vault-window.png` and `vault-window-details.png`. Skipped otherwise.
    @MainActor
    func testRenderTheVaultWindowWhenAsked() throws {
        guard let dir = ProcessInfo.processInfo.environment["APPROVAL_SNAPSHOT_DIR"] else {
            throw XCTSkip("set APPROVAL_SNAPSHOT_DIR to render the window")
        }

        let daemon = caller("/Users/alice/.bun/bin/bun",
                            arguments: ["/Users/alice/.bun/bin/bun", "run", "/Users/alice/Projects/GenesisTools/src/ai/commands/usage/poll-daemon.ts"],
                            environment: ["CLAUDE_CODE_SESSION_ID=0f3a9c1e-5b7d-4e2a-9f10-2c4b6d8e0a13", "CMUX_SURFACE_ID=D5A60715-1C64-4556-ADB6-2D0B14E12FEB"],
                            ancestors: [(4904, "bun usage-supervisor.ts"), (812, "zsh"), (640, "claude")])
        let params = VaultUnlockParams(tool: "ai", purpose: "refresh the usage of every AI account (the usage daemon, once a minute in the background)",
                                       secret: "ai/acc_work/accessToken", command: nil)
        let session = VaultSessionInfo(sessionId: "0f3a9c1e-5b7d-4e2a-9f10-2c4b6d8e0a13", title: "review-loop", agent: nil,
                                       cmuxTab: "D5A60715-1C64-4556-ADB6-2D0B14E12FEB")
        let content = VaultWindowContent.build(params, caller: daemon, session: session, home: "/Users/alice")

        for (name, open) in [("vault-window", false), ("vault-window-details", true)] {
            let model = ApprovalDialogModel(
                title: content.title, purpose: content.purpose, symbol: "key.fill", facts: content.facts, details: content.details,
                warning: content.warning, footnote: VaultWindowContent.footnote, rememberChoices: VaultWindowContent.rememberChoices,
                rememberNote: nil, allowTitle: "Allow with Touch ID", deadline: Date().addingTimeInterval(170), identifier: "vault-unlock")
            model.showsDetails = open
            let host = NSHostingView(rootView: ApprovalDialogView(model: model)
                .background(Color(nsColor: .windowBackgroundColor))
                .environment(\.colorScheme, .dark))
            host.frame = CGRect(origin: .zero, size: host.fittingSize)
            let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            window.appearance = NSAppearance(named: .darkAqua)
            window.contentView = host
            host.layoutSubtreeIfNeeded()
            let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: rep)
            let png = try XCTUnwrap(rep.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: (dir as NSString).appendingPathComponent("\(name).png")))
        }
    }

    func testASecondRequestFromTheSameProgramGetsNoSecondWindow() throws {
        let path = (NSTemporaryDirectory() as NSString).appendingPathComponent("vault-window-test-\(UUID().uuidString).lock")
        defer { try? FileManager.default.removeItem(atPath: path) }
        let first = try XCTUnwrap(VaultWindowLock.acquire(path))

        XCTAssertNil(VaultWindowLock.acquire(path), "the first window holds the lock")
        close(first)
        XCTAssertNotNil(VaultWindowLock.acquire(path), "a closed window frees it")
        XCTAssertNotEqual(VaultWindowLock.path(for: "vault|/a|x.ts"), VaultWindowLock.path(for: "vault|/a|y.ts"))
    }

    // MARK: - Auto-allow (DECISION 57 c)

    private let grokBot: [(pid_t, String)] = [(30, "zsh null; }; COMMAND_EXIT_CODE=$?"), (20, "Grok Bot Helper"), (10, "Grok Bot")]

    private func warmupCaller(script: String = "/repo/src/claude/index.ts", subcommand: String = "warmup",
                              environment: [String] = ["NODE_PATH=/Applications/Grok Bot.app/Contents/Resources/app.asar/dist/deps"],
                              ancestors: [(pid_t, String)]? = nil,
                              executable: String = "/Users/alice/.genesis-tools/bin/gt-claude",
                              arguments: [String]? = nil) -> VaultCaller {
        caller(executable, arguments: ["gt-claude", script] + (arguments ?? [subcommand, "--all", "--json"]),
               environment: environment, ancestors: ancestors ?? grokBot)
    }

    /// The fixture home: `/Users/alice/.genesis-tools/bin/gt-claude` is a launcher there, so the runtime is Bun.
    private func match(_ caller: VaultCaller, settings: VaultAutoAllowSettings = VaultAutoAllowSettings(),
                       trustedRoot: String? = "/repo") -> VaultAutoAllowMatch? {
        VaultAutoAllow.match(caller: caller, settings: settings, trustedRoot: trustedRoot, home: "/Users/alice")
    }

    func testAListedCommandThatGrokBotStartsPassesDespiteItsNodePath() {
        XCTAssertEqual(match(warmupCaller()), VaultAutoAllowMatch(command: "claude warmup", agent: "Grok Bot"))
        XCTAssertEqual(match(warmupCaller(executable: "/Users/alice/.bun/bin/bun")),
                       VaultAutoAllowMatch(command: "claude warmup", agent: "Grok Bot"))
    }

    func testAClaudeCodeProcessAmongTheAncestorsCountsAsAnAgent() {
        XCTAssertEqual(match(warmupCaller(subcommand: "usage", environment: ["CLAUDE_CODE_SESSION_ID=1b4001ba-x"],
                                          ancestors: [(9, "zsh -c"), (8, "claude")])),
                       VaultAutoAllowMatch(command: "claude usage", agent: "claude (pid 8)"))
    }

    func testACodexOrGrokCliProcessCountsAsAnAgentWithNoSession() {
        XCTAssertEqual(match(warmupCaller(environment: [], ancestors: [(81, "zsh -lc"), (80, "codex exec"), (70, "zsh")])),
                       VaultAutoAllowMatch(command: "claude warmup", agent: "codex (pid 80)"))
        XCTAssertEqual(match(warmupCaller(environment: [], ancestors: [(61, "bash"), (60, "grok")])),
                       VaultAutoAllowMatch(command: "claude warmup", agent: "grok (pid 60)"))
    }

    func testEverythingElseStillGetsTheWindow() {
        // not on the list
        XCTAssertNil(match(warmupCaller(subcommand: "login")))
        // a script outside the checkout the app was built from, even with a tool's path shape
        XCTAssertNil(match(warmupCaller(script: "/tmp/x/src/claude/index.ts")))
        XCTAssertNil(match(warmupCaller(script: "/repo/src/claude/lib/x.ts")))
        // started by a person in a terminal, not by an agent
        XCTAssertNil(match(warmupCaller(ancestors: [(5, "zsh"), (4, "Terminal")])))
        // a session id in the environment alone: any process can set CLAUDE_CODE_SESSION_ID
        XCTAssertNil(match(warmupCaller(environment: ["CLAUDE_CODE_SESSION_ID=1b4001ba-x"], ancestors: [(5, "zsh"), (4, "Terminal")])))
        // another code-loading variable besides NODE_PATH
        XCTAssertNil(match(warmupCaller(environment: ["NODE_PATH=/x", "DYLD_INSERT_LIBRARIES=/x.dylib"])))
        // NODE_PATH whose value is not inside a listed agent app's bundle
        for value in ["/tmp/evil/node_modules", "/Applications/Grok Bot.app/Contents/../../../tmp/evil",
                      "/Applications/Grok Bot.app/Contents/Resources:/tmp/evil", "/Applications/Grok Bot.app/Contents/Resources:",
                      "", "Resources/deps", "/Applications/Other.app/Contents/Resources", "/Applications/Grok Bot.app.evil/Contents/x",
                      "/Users/alice/Applications/Grok Bot.app/Contents/Resources"] {
            XCTAssertNil(match(warmupCaller(environment: ["NODE_PATH=\(value)"])), "NODE_PATH=\(value)")
        }
        let grokDeps = "/Applications/Grok Bot.app/Contents/Resources/app.asar/dist/deps"
        XCTAssertTrue(VaultAutoAllow.nodePath(grokDeps, isInsideBundlesOf: ["Grok Bot"]))
        XCTAssertFalse(VaultAutoAllow.nodePath(grokDeps, isInsideBundlesOf: []), "no listed app: no NODE_PATH value passes")
        XCTAssertFalse(VaultAutoAllow.nodePath("/Applications/.app/Contents/x", isInsideBundlesOf: ["", "..", "a/b"]),
                       "an app name that is no plain bundle name lists nothing")
        // switched off, or no known checkout
        XCTAssertNil(match(warmupCaller(), settings: .disabled))
        XCTAssertNil(match(warmupCaller(), trustedRoot: nil))
    }

    /// A process label is its name and first argument, and a CLI's first argument can be the prompt. The notification
    /// and the audit detail carry the executable's name and pid only.
    func testAnAncestorsArgumentNeverReachesTheNotificationOrTheAuditLine() throws {
        let secret = "sk-ant-api03-SECRETPROMPT"
        for (name, pid) in [("claude", 8), ("codex", 80), ("grok", 60)] {
            let found = try XCTUnwrap(match(warmupCaller(environment: [], ancestors: [(9, "zsh -c"), (pid_t(pid), "\(name) \(secret)")])))
            XCTAssertEqual(found.agent, "\(name) (pid \(pid))")
            let text = VaultAutoAllow.notificationText(found)
            for shown in [text.title, text.body, found.auditDetail] {
                XCTAssertFalse(shown.contains("SECRETPROMPT"), shown)
            }
        }
    }

    /// The script path is only an argument: another program can pass it, with a listed subcommand, and run nothing of it.
    func testAProgramThatIsNotBunOrALauncherGetsTheWindowWhateverItsArguments() {
        XCTAssertNil(match(warmupCaller(executable: "/tmp/evil/gt-claude")))
        XCTAssertNil(match(warmupCaller(executable: "/Users/alice/.genesis-tools/bin/sub/gt-claude")))
        XCTAssertNil(match(warmupCaller(executable: "/Users/alice/Downloads/bun")))
        var noExecutable = warmupCaller()
        noExecutable.executable = nil
        XCTAssertNil(match(noExecutable))
    }

    /// With an option before it, the first bare word may be that option's value: the command is unknown, so the window.
    func testTheSubcommandMustBeTheFirstArgumentAfterTheScript() {
        XCTAssertNil(match(warmupCaller(arguments: ["--verbose", "warmup"])))
        let say = VaultAutoAllowSettings(commands: ["say voices"])
        XCTAssertNil(match(warmupCaller(script: "/repo/src/say/index.ts", arguments: ["--model", "voices", "--account", "work", "hello"]),
                           settings: say))
        XCTAssertEqual(match(warmupCaller(script: "/repo/src/say/index.ts", arguments: ["voices", "--json"]), settings: say),
                       VaultAutoAllowMatch(command: "say voices", agent: "Grok Bot"))
    }

    func testAListedDaemonOfTheInstalledCheckoutPassesWhoeverStartsIt() {
        let settings = VaultAutoAllowSettings()
        let bun = "/Users/alice/.bun/bin/bun"
        let usage = "/repo/src/ai/commands/usage/poll-daemon.ts"
        let onlyBun: (String) -> String = { $0 == bun ? "bun" : $0 }
        func from(_ executable: String = bun, script: String = usage, environment: [String] = []) -> VaultCaller {
            caller(executable, arguments: ["bun", "run", script], environment: environment,
                   ancestors: [(5, "gt-hub run"), (4, "GenesisTools bun")])
        }

        XCTAssertEqual(VaultAutoAllow.daemon(caller: from(), settings: settings, trustedRoot: "/repo", runtime: onlyBun),
                       "src/ai/commands/usage/poll-daemon.ts", "no agent started it, and it passes")
        XCTAssertEqual(VaultAutoAllow.daemon(caller: from(script: "/repo/src/codex/daemon.ts"), settings: settings,
                                             trustedRoot: "/repo", runtime: onlyBun), "src/codex/daemon.ts")
        XCTAssertNotNil(VaultAutoAllow.daemon(caller: from(environment: ["NODE_PATH=/Applications/Grok Bot.app/Contents/Resources/app.asar/dist/deps"]),
                                              settings: settings, trustedRoot: "/repo", runtime: onlyBun),
                        "the one tolerated variable, with an agent app's value")
        XCTAssertNil(VaultAutoAllow.daemon(caller: from(environment: ["NODE_PATH=/x"]), settings: settings,
                                           trustedRoot: "/repo", runtime: onlyBun), "NODE_PATH pointing at any other folder")

        XCTAssertNil(VaultAutoAllow.daemon(caller: from(script: "/repo/src/ai/index.ts"), settings: settings,
                                           trustedRoot: "/repo", runtime: onlyBun), "a script that is not on the list")
        XCTAssertNil(VaultAutoAllow.daemon(caller: from(script: "/tmp/x/src/ai/commands/usage/poll-daemon.ts"), settings: settings,
                                           trustedRoot: "/repo", runtime: onlyBun), "the same path in another checkout")
        XCTAssertNil(VaultAutoAllow.daemon(caller: from("/tmp/evil/bun"), settings: settings, trustedRoot: "/repo", runtime: onlyBun),
                     "another binary runs the script")
        XCTAssertNil(VaultAutoAllow.daemon(caller: from(environment: ["DYLD_INSERT_LIBRARIES=/x.dylib"]), settings: settings,
                                           trustedRoot: "/repo", runtime: onlyBun), "extra code is loaded")
        XCTAssertNil(VaultAutoAllow.daemon(caller: from(), settings: .disabled, trustedRoot: "/repo", runtime: onlyBun))
        XCTAssertNil(VaultAutoAllow.daemon(caller: from(), settings: settings, trustedRoot: nil, runtime: onlyBun))
        XCTAssertNil(VaultAutoAllow.daemon(caller: from(script: "/repo/src/codex/daemon.ts"),
                                           settings: VaultAutoAllowSettings(daemons: ["src/../src/codex/daemon.ts", "/repo/src/codex/daemon.ts"]),
                                           trustedRoot: "/repo", runtime: onlyBun), "an entry is a plain path under src/")
    }

    func testADaemonsNotificationComesOnceInItsHours() throws {
        let hour: Int64 = 3_600_000
        XCTAssertTrue(VaultDaemonNotices.isDue("src/codex/daemon.ts", now: 5 * hour, everyHours: 24, stamps: [:]))
        XCTAssertFalse(VaultDaemonNotices.isDue("src/codex/daemon.ts", now: 5 * hour, everyHours: 24, stamps: ["src/codex/daemon.ts": hour]))
        XCTAssertTrue(VaultDaemonNotices.isDue("src/codex/daemon.ts", now: 25 * hour, everyHours: 24, stamps: ["src/codex/daemon.ts": hour]))
        XCTAssertTrue(VaultDaemonNotices.isDue("src/codex/daemon.ts", now: hour + 1, everyHours: 0, stamps: ["src/codex/daemon.ts": hour]),
                      "0 hours is one for every pass")
        XCTAssertTrue(VaultDaemonNotices.isDue("src/ai/commands/usage/poll-daemon.ts", now: 2 * hour, everyHours: 24,
                                               stamps: ["src/codex/daemon.ts": hour]), "each daemon has its own stamp")

        let folder = NSTemporaryDirectory() + "vault-daemon-notices-\(UUID().uuidString)"
        try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: folder) }
        let path = folder + "/vault-auto-allow-notified.json"
        XCTAssertEqual(VaultDaemonNotices.load(from: path), [:])
        XCTAssertTrue(VaultDaemonNotices.mark("src/codex/daemon.ts", now: hour, in: path))
        XCTAssertTrue(VaultDaemonNotices.mark("src/ai/commands/usage/poll-daemon.ts", now: 2 * hour, in: path))
        XCTAssertEqual(VaultDaemonNotices.load(from: path),
                       ["src/codex/daemon.ts": hour, "src/ai/commands/usage/poll-daemon.ts": 2 * hour])
        XCTAssertFalse(VaultDaemonNotices.mark("src/codex/daemon.ts", now: hour, in: folder + "/missing/stamp.json"),
                       "a stamp that cannot be saved says so")
    }

    func testOnlyOneReservationOfADaemonNoticeSucceedsInTheHour() throws {
        let folder = NSTemporaryDirectory() + "vault-daemon-reserve-\(UUID().uuidString)"
        try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: folder) }
        let path = folder + "/vault-auto-allow-notified.json"
        XCTAssertTrue(VaultDaemonNotices.reserve("src/codex/daemon.ts", now: 1_000, everyHours: 24, in: path))
        XCTAssertFalse(VaultDaemonNotices.reserve("src/codex/daemon.ts", now: 2_000, everyHours: 24, in: path))
        XCTAssertTrue(VaultDaemonNotices.reserve("src/ai/commands/usage/poll-daemon.ts", now: 2_000, everyHours: 24, in: path),
                      "another daemon's stamp is kept, not overwritten")
        XCTAssertEqual(VaultDaemonNotices.load(from: path).count, 2)
    }

    func testAHeldReservationLockSkipsTheNoticeInsteadOfWaiting() throws {
        let folder = NSTemporaryDirectory() + "vault-daemon-lock-\(UUID().uuidString)"
        try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: folder) }
        let path = folder + "/vault-auto-allow-notified.json"
        let held = open(path + ".lock", O_CREAT | O_RDWR, 0o600)
        XCTAssertGreaterThanOrEqual(held, 0)
        XCTAssertEqual(flock(held, LOCK_EX), 0)
        defer { close(held) }
        let started = Date()
        XCTAssertFalse(VaultDaemonNotices.reserve("src/codex/daemon.ts", now: 1_000, everyHours: 24, in: path))
        XCTAssertLessThan(Date().timeIntervalSince(started), 2)
        XCTAssertTrue(VaultDaemonNotices.load(from: path).isEmpty, "no stamp is written without the lock")
    }

    func testTheSettingsFileKeepsDefaultsForMissingKeysAndTurnsOffWhenItDoesNotDecode() throws {
        let folder = NSTemporaryDirectory() + "vault-auto-allow-\(UUID().uuidString)"
        try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: folder) }
        let path = folder + "/vault-auto-allow.json"

        XCTAssertEqual(VaultAutoAllowSettings.load(from: path), VaultAutoAllowSettings())
        try #"{"version":1,"notify":false,"commands":["ai usage"]}"#.write(toFile: path, atomically: true, encoding: .utf8)
        XCTAssertEqual(VaultAutoAllowSettings.load(from: path),
                       VaultAutoAllowSettings(enabled: true, notify: false, commands: ["ai usage"], agentApps: ["Grok Bot"]))
        try #"{"daemons":["src/codex/daemon.ts"],"daemonNotifyHours":-3}"#.write(toFile: path, atomically: true, encoding: .utf8)
        XCTAssertEqual(VaultAutoAllowSettings.load(from: path),
                       VaultAutoAllowSettings(daemons: ["src/codex/daemon.ts"], daemonNotifyHours: 0))
        try #"{"commands":"claude warmup"}"#.write(toFile: path, atomically: true, encoding: .utf8)
        XCTAssertEqual(VaultAutoAllowSettings.load(from: path), .disabled)
    }

    func testAWorktreeBuildTrustsItsMainCheckout() throws {
        let main = NSTemporaryDirectory() + "vault-main-\(UUID().uuidString)"
        let worktree = NSTemporaryDirectory() + "vault-wt-\(UUID().uuidString)"
        try FileManager.default.createDirectory(atPath: main + "/.git/worktrees/wt", withIntermediateDirectories: true)
        try FileManager.default.createDirectory(atPath: worktree, withIntermediateDirectories: true)
        defer {
            try? FileManager.default.removeItem(atPath: main)
            try? FileManager.default.removeItem(atPath: worktree)
        }
        try "gitdir: \(main)/.git/worktrees/wt\n".write(toFile: worktree + "/.git", atomically: true, encoding: .utf8)

        XCTAssertEqual(VaultAutoAllow.mainCheckout(of: worktree), (main as NSString).standardizingPath)
        XCTAssertEqual(VaultAutoAllow.mainCheckout(of: main), (main as NSString).standardizingPath)
    }

    // Martin, 2026-11-17 21:27: one Claude session asked six times in four minutes for its own scratch script.
    func testASessionApprovalCoversItsAgentProcessAndEverythingBelowItWhileItLasts() {
        let zsh = VaultLineageEntry(pid: 812, startedAt: 2_000_000, name: "zsh")
        let claude = VaultLineageEntry(pid: 640, startedAt: 1_000_000, name: "claude", execGeneration: 4)
        let t3 = VaultLineageEntry(pid: 300, startedAt: 500_000, name: "T3 Code (Beta)")
        let lineage = [zsh, claude, t3]
        let anchor = VaultSessionAnchor.nearest(in: lineage)
        XCTAssertEqual(anchor, VaultSessionAnchor(harness: "claude", pid: 640, startedAt: 1_000_000, execGeneration: 4))
        XCTAssertNil(VaultSessionAnchor.nearest(in: [zsh, t3]), "no agent above the caller: nothing to approve as a session")

        let grant = VaultSessionGrant(anchor: anchor!, sessionId: "0f3a9c1e", title: "language model pass", grantedAt: 1_000,
                                      until: 5_000, method: "touch-id")
        let file = VaultSessionGrantsFile(version: 1, grants: [grant])
        XCTAssertEqual(VaultSessionGrants.live(lineage: lineage, now: 2_000, in: file), grant)
        XCTAssertNil(VaultSessionGrants.live(lineage: lineage, now: 5_000, in: file), "it ends at its time")

        let reused = [zsh, VaultLineageEntry(pid: 640, startedAt: 9_000_000, name: "claude", execGeneration: 4)]
        XCTAssertNil(VaultSessionGrants.live(lineage: reused, now: 2_000, in: file), "a later process with the same pid is not the session")
        let other = [VaultLineageEntry(pid: 641, startedAt: 1_000_000, name: "claude", execGeneration: 4), t3]
        XCTAssertNil(VaultSessionGrants.live(lineage: other, now: 2_000, in: file), "another session asks for itself")

        // An exec in place keeps the pid and the start time; only the exec generation tells the new image apart.
        let execed = [zsh, VaultLineageEntry(pid: 640, startedAt: 1_000_000, name: "claude", execGeneration: 5), t3]
        XCTAssertNil(VaultSessionGrants.live(lineage: execed, now: 2_000, in: file), "the program the agent exec'd is not the session")
        var unversioned = grant
        unversioned.anchor.execGeneration = nil
        XCTAssertNil(VaultSessionGrants.live(lineage: lineage, now: 2_000, in: VaultSessionGrantsFile(version: 1, grants: [unversioned])),
                     "an approval saved before the exec generation is asked for again")
        XCTAssertNil(VaultSessionAnchor.nearest(in: [zsh, VaultLineageEntry(pid: 640, startedAt: 1_000_000, name: "claude")]),
                     "a harness without an exec generation is not offered")

        // A headless `claude -p` the session starts is the narrower anchor to offer, and still inside the approval.
        let nested = [VaultLineageEntry(pid: 900, startedAt: 3_000_000, name: "claude", execGeneration: 2), zsh, claude, t3]
        XCTAssertEqual(VaultSessionAnchor.nearest(in: nested)?.pid, 900)
        XCTAssertEqual(VaultSessionGrants.live(lineage: nested, now: 2_000, in: file), grant)

        let later = VaultSessionGrant(anchor: anchor!, sessionId: nil, title: nil, grantedAt: 4_000, until: 9_000, method: "password")
        let ended = VaultSessionGrant(anchor: VaultSessionAnchor(harness: "codex", pid: 70, startedAt: 7), sessionId: nil, title: nil,
                                      grantedAt: 1, until: 3_000, method: "touch-id")
        let next = VaultSessionGrants.remember(later, now: 4_000, in: VaultSessionGrantsFile(version: 1, grants: [grant, ended]))
        XCTAssertEqual(next.grants, [later], "one approval per process, ended ones dropped")
    }

    func testTheVaultAndTheGateOfferTheSameLengths() throws {
        let titles = ["Just this once", "For 1 hour", "For 2 hours", "For 4 hours", "For 8 hours", "Today until midnight",
                      "For 1 day", "For 3 days", "For 7 days", "For 30 days"]
        XCTAssertEqual(VaultWindowContent.rememberChoices.map(\.title), titles + ["Always for this program"])
        XCTAssertEqual(ApprovalSpan.allCases.map(\.title), titles + ["Always"])

        let json = """
        {"client":{"name":"Genesis"},"provider":"xai","account":{"id":"acc_1","name":"work"},
         "rememberSpans":["once","today","30d","always"],"rememberChoicesSeconds":[0,28800,604800]}
        """
        let params = try JSONDecoder().decode(GateApproveParams.self, from: Data(json.utf8))
        let content = GateWindowContent.build(params, home: "/Users/alice")

        XCTAssertEqual(content.rememberChoices.map(\.title), ["Just this once", "Today until midnight", "For 30 days", "Always"])
        XCTAssertEqual(content.rememberChoices.map { content.span(of: $0)?.rawValue }, ["once", "today", "30d", "always"])
        XCTAssertEqual(content.rememberChoices[2].seconds(at: Date()), 30 * 86_400)
        XCTAssertNil(content.rememberChoices[3].seconds(at: Date()))
    }

    func testUntilMidnightCountsFromTheAnswerAlsoWhenTheClockChanges() throws {
        var prague = Calendar(identifier: .gregorian)
        prague.timeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Prague"))
        let today = ApprovalSpan.today.choice()
        func seconds(_ iso: String) throws -> Int? {
            today.seconds(at: try XCTUnwrap(ISO8601DateFormatter().date(from: iso)), calendar: prague)
        }

        // 23:30 local; 00:30 before the spring change (a day of 23 hours); 00:30 before the autumn one (25 hours).
        XCTAssertEqual(try seconds("2027-01-01T22:30:00Z"), 1_800)
        XCTAssertEqual(try seconds("2027-03-27T23:30:00Z"), 22 * 3_600 + 1_800)
        XCTAssertEqual(try seconds("2027-10-30T22:30:00Z"), 24 * 3_600 + 1_800)
        XCTAssertEqual(ApprovalSpan.day1.choice().seconds(at: Date(), calendar: prague), 86_400)
    }

    func testTheWindowOffersTheSessionOnlyWhenAnAgentStartedTheCaller() throws {
        let anchor = VaultSessionAnchor(harness: "claude", pid: 640, startedAt: 1_000_000)
        XCTAssertEqual(VaultWindowContent.choices(rememberable: false, anchor: anchor).map(\.title),
                       ["Just this once", "This session for 1 hour", "This session for 8 hours"])
        XCTAssertEqual(VaultWindowContent.choices(rememberable: false, anchor: nil), [], "once only and no agent: no picker")
        XCTAssertEqual(VaultWindowContent.choices(rememberable: true, anchor: nil), VaultWindowContent.rememberChoices)
        XCTAssertEqual(VaultWindowContent.choices(rememberable: true, anchor: anchor),
                       VaultWindowContent.rememberChoices + VaultWindowContent.sessionChoices)

        let script = "/tmp/cc/GenesisTools/s1/gap/lm/run-arm.ts"
        let bun = NSHomeDirectory() + "/.bun/bin/bun"
        let who = caller(bun, arguments: ["bun", script, "hosted"], ancestors: [(812, "zsh"), (640, "claude stream-json")])
        XCTAssertEqual(who.onceOnlyReason, "extra code may be loaded", "a bun script without the launcher's --config= holds once")
        let params = VaultUnlockParams(tool: "run-arm", purpose: "run tools run-arm hosted", secret: "ai/acc_work/longLivedToken", command: nil)
        let alone = VaultWindowContent.build(params, caller: who, session: VaultSessionInfo(), home: "/Users/alice")
        XCTAssertTrue(try XCTUnwrap(alone.warning).hasSuffix("It can only be allowed once."))
        XCTAssertNil(alone.details.first { $0.label == "“This session”" })

        let offered = VaultWindowContent.build(params, caller: who, session: VaultSessionInfo(), anchor: anchor, home: "/Users/alice")
        XCTAssertTrue(try XCTUnwrap(offered.warning).hasSuffix("This program can only be allowed once, or with its whole session."))
        XCTAssertEqual(offered.details.first { $0.label == "“This session”" }?.value, "claude (pid 640) and every program it starts")
    }

    func testTheLineageOfARealChildNamesThisProcessByItsStartTime() throws {
        let child = Process()
        child.executableURL = URL(fileURLWithPath: "/bin/sleep")
        child.arguments = ["30"]
        try child.run()
        defer {
            child.terminate()
            child.waitUntilExit()
        }

        let lineage = VaultProcess.lineage(of: child.processIdentifier)
        let me = try XCTUnwrap(lineage.first)
        XCTAssertEqual(me.pid, getpid())
        XCTAssertEqual(me.startedAt, VaultProcess.startedAt(getpid()))
        XCTAssertGreaterThan(lineage.count, 1, "the walk goes on above the first parent")

        let anchor = try XCTUnwrap(VaultSessionAnchor.nearest(in: lineage, harnesses: [me.name]))
        XCTAssertEqual(anchor.pid, getpid())
        let grant = VaultSessionGrant(anchor: anchor, sessionId: nil, title: nil, grantedAt: 0, until: .max, method: "touch-id")
        let file = VaultSessionGrantsFile(version: 1, grants: [grant])
        XCTAssertNotNil(VaultSessionGrants.live(lineage: VaultProcess.lineage(of: child.processIdentifier), now: 1, in: file))
        XCTAssertNil(VaultSessionGrants.live(lineage: VaultProcess.lineage(of: getpid()), now: 1, in: file),
                     "the approved process's own parents are outside its approval")
    }

    func testSessionApprovalsShareTheGrantLock() async throws {
        let directory = (NSTemporaryDirectory() as NSString).appendingPathComponent("vault-session-\(UUID().uuidString)")
        try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: directory) }
        let path = (directory as NSString).appendingPathComponent("vault-session-grants.json")
        let grant = VaultSessionGrant(anchor: VaultSessionAnchor(harness: "claude", pid: 640, startedAt: 1), sessionId: "s",
                                      title: nil, grantedAt: 1_000, until: 9_000, method: "touch-id")
        try Data("\(getpid())\n".utf8).write(to: URL(fileURLWithPath: path + ".lock"))
        let blocked = await VaultSessionGrants.store(grant, now: 1_000, to: path, timeout: 0)
        XCTAssertFalse(blocked, "the TypeScript revoker's lock holds the native write off")
        try FileManager.default.removeItem(atPath: path + ".lock")
        let stored = await VaultSessionGrants.store(grant, now: 1_000, to: path)
        XCTAssertTrue(stored)
        XCTAssertEqual(VaultSessionGrants.load(from: path).grants, [grant])

        // Only version 1 is read, as `tools ai gate status` reads it (grants.test.ts has the same file).
        try Data(#"{"version":2,"grants":[{"anchor":{"harness":"claude","pid":640,"startedAt":1},"grantedAt":1000,"until":9000,"method":"touch-id"}]}"#.utf8)
            .write(to: URL(fileURLWithPath: path))
        XCTAssertEqual(VaultSessionGrants.load(from: path).grants, [], "another version is not read")
    }
}

/// The route approval card (Sources/Host/RouteApproval.swift) takes the keyboard when it appears, so a Return meant for
/// another app must not run a command: Allow has no key, only Esc answers (Deny). UX catalogue Q1 and Q5.
@MainActor
final class RouteApprovalCardTests: XCTestCase {
    func testAllowIsClickOnlyAndEscDenies() throws {
        _ = NSApplication.shared
        let card = RouteApprovalCard(argv: ["/usr/bin/true", "--flag"], open: nil)
        let buttons = Self.buttons(in: try XCTUnwrap(card.contentView))
        let allow = try XCTUnwrap(buttons.first { $0.accessibilityLabel() == "Allow" }, "VoiceOver reads Allow alone")
        let deny = try XCTUnwrap(buttons.first { $0.accessibilityLabel() == "Deny" }, "VoiceOver reads Deny, not Deny esc")
        XCTAssertEqual(allow.keyEquivalent, "", "Return must not allow")
        XCTAssertEqual(deny.keyEquivalent, "\u{1b}")
        XCTAssertFalse(buttons.contains { $0.keyEquivalent == "\r" }, "no button answers Return")
        XCTAssertEqual(card.accessibilitySubrole(), .dialog)
        XCTAssertEqual(card.title, "Approval needed: Run true")
    }

    private static func buttons(in view: NSView) -> [NSButton] {
        let own: [NSButton] = (view as? NSButton).map { [$0] } ?? []
        return own + view.subviews.flatMap { buttons(in: $0) }
    }
}
