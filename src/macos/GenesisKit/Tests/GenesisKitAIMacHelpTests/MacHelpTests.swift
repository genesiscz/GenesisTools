import Foundation
import GenesisKitAIBorder
import GenesisKitAIEngine
import GenesisKitAITestSupport
@testable import GenesisKitAIMacHelp
import IOKit.pwr_mgt
import XCTest

final class PortTests: XCTestCase {
    func testThePortIsLookedAtAgainBeforeTheSignal() async throws {
        let mac = FakeMac()
        let changes: [PortLook] = [
            PortLook(),
            PortLook(listeners: [server(start: 2_000)]),
            PortLook(listeners: [server(4_243)]),
            PortLook(listeners: [server(user: 0)]),
        ]
        for change in changes {
            mac.look = PortLook(listeners: [server()])
            let chat = HelpChat(MacHelp(system: mac.system, awake: FakeAwake()))
            let reply = try await chat.ask("free port 3000")
            let order = try XCTUnwrap(reply.orders.first)
            mac.look = change
            let target = await chat.press(order)
            guard case .failed(let why)? = target?.state else { return XCTFail("It ran for \(change)") }
            XCTAssertTrue(why.hasPrefix("Nothing was done"), why)
        }
        XCTAssertEqual(mac.signalled, [])
        mac.look = PortLook(listeners: [server()])
        let chat = HelpChat(MacHelp(system: mac.system, awake: FakeAwake()))
        let reply = try await chat.ask("free port 3000")
        XCTAssertEqual(mac.signalled, [])
        XCTAssertTrue(reply.text.contains("orchardd, process 4242"), reply.text)
        _ = await chat.press(try XCTUnwrap(reply.orders.first))
        XCTAssertEqual(mac.signalled, [4_242])
    }

    func testAProgramOfAnotherUserOrOfTheSystemIsRefused() async throws {
        let mac = FakeMac()
        for refused in [server(user: 0), server(path: "/System/Library/CoreServices/Invented"), server(1), server(getpid())] {
            mac.look = PortLook(listeners: [refused])
            let reply = try await HelpChat(MacHelp(system: mac.system, awake: FakeAwake())).ask("free port 3000")
            XCTAssertTrue(reply.orders.isEmpty, refused.path)
            XCTAssertTrue(reply.text.contains("so I do not end it"), reply.text)
        }
        mac.look = PortLook(isHidden: true)
        let reply = try await HelpChat(MacHelp(system: mac.system, awake: FakeAwake())).ask("who is listening on port 88")
        XCTAssertTrue(reply.text.contains("of the system or of another user"), reply.text)
        XCTAssertTrue(reply.orders.isEmpty)
    }

    func testNobodyAndNotLookedAreTwoSentences() async throws {
        let mac = FakeMac()
        let chat = HelpChat(MacHelp(system: mac.system, awake: FakeAwake()))
        let nobody = try await chat.ask("free port 3000")
        XCTAssertEqual(nobody.text, "Nobody listens on port 3000.")
        mac.look = PortLook(didLook: false)
        let blind = try await chat.ask("free port 3000")
        XCTAssertEqual(blind.text, "I could not look at port 3000.")
        let none = try await chat.ask("free port 70000")
        XCTAssertEqual(none.text, "There is no port 70000.")
    }

    func testFreePortWithoutANumberAsksAndDoesNotGuess() async throws {
        let mac = FakeMac()
        mac.look = PortLook(listeners: [server()])
        let chat = HelpChat(MacHelp(system: mac.system, awake: FakeAwake()))
        _ = try await chat.ask("my server runs on 3000")
        let reply = try await chat.ask("free port")
        XCTAssertEqual(reply.text, "Which port? For example: free port 3000.")
        XCTAssertTrue(reply.orders.isEmpty)
    }

    func testTheFreePortCannotBeAllowedAlways() {
        let help = MacHelp(system: FakeMac().system, awake: FakeAwake())
        for entry in help.commands {
            var rules = CommandRules()
            XCTAssertEqual(rules.level(of: entry.command.about), .ask, entry.command.about.id)
            rules.set(.always, of: entry.command.about)
            let expected: CommandLevel = entry.command.about.id == "machelp.port" ? .ask : .always
            XCTAssertEqual(rules.level(of: entry.command.about), expected, entry.command.about.id)
        }
    }

    /// A port that another user holds cannot be made here, so a socket that only binds stands for it: it holds the port and
    /// does not listen.
    func testAPortThatIsHeldAndNotSeenIsSaidAsHidden() throws {
        let port = try freePort()
        XCTAssertFalse(PortReader.look(port).isHidden)
        let held = socket(AF_INET, SOCK_STREAM, 0)
        defer { close(held) }
        var address = sockaddr_in()
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = UInt16(port).bigEndian
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(held, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        XCTAssertEqual(bound, 0)
        let look = PortReader.look(port)
        XCTAssertEqual(look.listeners, [])
        XCTAssertTrue(look.isHidden)
    }

    /// The real reader and the real signal, on a program that this test starts itself.
    func testTheProgramThatThisTestStartedIsFoundAndAskedToEndWithSIGTERM() async throws {
        let port = try freePort()
        let child = Process()
        child.executableURL = URL(fileURLWithPath: "/usr/bin/nc")
        child.arguments = ["-l", "127.0.0.1", String(port)]
        child.standardInput = Pipe()
        let errors = Pipe()
        child.standardError = errors
        try child.run()
        defer { if child.isRunning { child.terminate() } }
        var look = PortReader.look(port)
        for _ in 0..<100 where look.listeners.isEmpty {
            try await Task.sleep(for: .milliseconds(50))
            look = PortReader.look(port)
        }
        let listener = try XCTUnwrap(look.listeners.first, "\(port) \(child.isRunning) \(look) \(child.isRunning ? "" : "\(child.terminationStatus) " + String(decoding: errors.fileHandleForReading.availableData, as: UTF8.self))")
        XCTAssertEqual(listener.process, child.processIdentifier)
        XCTAssertEqual(listener.user, getuid())
        XCTAssertEqual(listener.name, "nc")
        XCTAssertGreaterThan(listener.startSeconds, 0)
        let command = PortCommand(words: MacHelpWords(), system: MacSystem())
        // `nc` stands in /usr/bin, which is not refused.
        guard case .own(let value) = PortCommand.action(port, listener), case .done? = await command.run(value) else {
            return XCTFail("It did not end the program")
        }
        child.waitUntilExit()
        XCTAssertEqual(child.terminationReason, .uncaughtSignal)
        XCTAssertEqual(child.terminationStatus, SIGTERM)
    }

    private func freePort() throws -> Int {
        let socketFile = socket(AF_INET, SOCK_STREAM, 0)
        defer { close(socketFile) }
        var address = sockaddr_in()
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let worked = withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(socketFile, $0, length) == 0 && getsockname(socketFile, $0, &length) == 0
            }
        }
        XCTAssertTrue(worked)
        return Int(UInt16(bigEndian: address.sin_port))
    }
}

final class AwakeTests: XCTestCase {
    private let reason = "GenesisKit test \(UUID().uuidString)"

    private func isHeld() -> Bool {
        var found: Unmanaged<CFDictionary>?
        guard IOPMCopyAssertionsByProcess(&found) == kIOReturnSuccess,
              let all = found?.takeRetainedValue() as? [NSNumber: [[String: Any]]] else { return false }
        return (all[NSNumber(value: getpid())] ?? []).contains { $0[kIOPMAssertionNameKey as String] as? String == reason }
    }

    func testTheRealTimeEndsByItself() async throws {
        XCTAssertNotNil(PowerAwake().hold(seconds: 1, reason: reason))
        XCTAssertTrue(isHeld())
        for _ in 0..<60 where isHeld() { try await Task.sleep(for: .milliseconds(100)) }
        XCTAssertFalse(isHeld())
    }

    func testTheRealOneWithoutATimeEndsByUndo() async throws {
        let command = AwakeCommand(words: {
            var words = MacHelpWords()
            words.awakeReason = reason
            return words
        }(), keeper: AwakeKeeper(PowerAwake()))
        guard case .done(let undo)? = await command.run("awake 0"), case .own(let value)? = undo else {
            return XCTFail("No Undo")
        }
        XCTAssertTrue(isHeld())
        _ = await command.run(value)
        XCTAssertFalse(isHeld())
    }

    func testTheCardHoldsForTheTypedTimeAndItsUndoEndsIt() async throws {
        let awake = FakeAwake()
        let chat = HelpChat(MacHelp(system: FakeMac().system, awake: awake))
        let reply = try await chat.ask("Keep the Mac awake for 2 hours")
        let order = try XCTUnwrap(reply.orders.first)
        XCTAssertEqual(awake.held, [])
        _ = await chat.press(order)
        XCTAssertEqual(awake.held, [7_200])
        _ = await chat.engine.undo(order.id, target: 0, in: chat.chat)
        XCTAssertEqual(awake.held, [])
    }

    func testWithoutATimeThreeAreOfferedAndASecondOneReplacesTheFirst() async throws {
        let awake = FakeAwake()
        let chat = HelpChat(MacHelp(system: FakeMac().system, awake: awake))
        let reply = try await chat.ask("keep my computer awake")
        let first = try XCTUnwrap(reply.orders.first)
        XCTAssertTrue(first.isChoice)
        XCTAssertEqual(first.targets.map(\.title).last, "Until I stop it")
        XCTAssertEqual(first.targets.count, 3)
        _ = await chat.press(first, 0)
        let next = try await chat.ask("keep the mac awake until i stop it")
        _ = await chat.press(try XCTUnwrap(next.orders.first))
        XCTAssertEqual(awake.held, [nil])
        // The Undo of the one that was replaced does not end the new one.
        _ = await chat.engine.undo(first.id, target: 0, in: chat.chat)
        XCTAssertEqual(awake.held, [nil])
    }
}

final class PickTests: XCTestCase {
    /// Without a model that writes, code reads "the second one" after a card that asked which one.
    func testAPickInWordsAfterAChoiceIsAnsweredWithASentence() async throws {
        let chat = HelpChat(MacHelp(system: FakeMac().system, awake: FakeAwake()), writes: false)
        _ = try await chat.ask("keep the mac awake")
        let reply = try await chat.ask("the second one")
        XCTAssertFalse(reply.text.isEmpty, reply.note ?? "")
    }
}

final class DiskTests: XCTestCase {
    private func home() throws -> URL {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("machelp-\(UUID().uuidString)")
        for (folder, bytes) in [("Quincewood", 300_000), ("Lanterna", 100_000), ("Shut", 10)] {
            let path = home.appendingPathComponent(folder)
            try FileManager.default.createDirectory(at: path, withIntermediateDirectories: true)
            try Data(repeating: 7, count: bytes).write(to: path.appendingPathComponent("a"))
        }
        return home
    }

    func testAFolderThatCannotBeReadIsNamedAndNotCountedAsZero() async throws {
        let home = try home()
        let shut = home.appendingPathComponent("Shut").path
        chmod(shut, 0)
        defer {
            chmod(shut, 0o700)
            try? FileManager.default.removeItem(at: home)
        }
        var system = FakeMac().system
        system.home = home
        system.scan = { await DiskReader.scan($0, limit: $1) }
        let reply = try await HelpChat(MacHelp(system: system, awake: FakeAwake())).ask("Why is the disk full?")
        XCTAssertTrue(reply.text.contains("Not readable: Shut."), reply.text)
        XCTAssertTrue(reply.text.contains("Full Disk Access"), reply.text)
        XCTAssertFalse(reply.text.contains("- Shut"), reply.text)
        XCTAssertTrue(reply.text.contains("shar"), reply.text)
        let targets = try XCTUnwrap(reply.orders.first).targets
        XCTAssertEqual(targets.map { $0.title.components(separatedBy: ":")[0] }, ["Quincewood", "Lanterna"])
        guard case .showFolder(let url) = targets[0].action else { return XCTFail("Not a folder") }
        XCTAssertEqual(url.lastPathComponent, "Quincewood")
    }

    func testWhatTheTimeDidNotReachIsNamed() async throws {
        let home = try home()
        defer { try? FileManager.default.removeItem(at: home) }
        let scan = await DiskReader.scan(home, limit: .zero)
        XCTAssertEqual(scan.folders, [])
        XCTAssertEqual(scan.unreached.map(\.lastPathComponent).sorted(), ["Lanterna", "Quincewood", "Shut"])
        let gone = await DiskReader.scan(home.appendingPathComponent("no"), limit: .seconds(1))
        XCTAssertTrue(gone.isHomeUnreadable)
    }

    func testAReadThatHangsDoesNotHoldTheAnswer() {
        let gate = DispatchSemaphore(value: 0)
        defer { gate.signal() }
        let clock = ContinuousClock()
        var isDone = true
        let took = clock.measure { isDone = DiskReader.inTime(until: clock.now + .milliseconds(100)) { _ = gate.wait(timeout: .now() + 20) } }
        XCTAssertFalse(isDone)
        XCTAssertLessThan(took, .seconds(5))
        XCTAssertTrue(DiskReader.inTime(until: clock.now + .seconds(5)) {})
    }

    func testASwitchedOffCommandReadsNothing() async throws {
        let mac = FakeMac()
        let help = MacHelp(system: mac.system, awake: FakeAwake())
        var rules = CommandRules()
        rules.set(.off, of: help.commands[0].command.about)
        let reply = try await HelpChat(help, rules: rules).ask("why is the disk full")
        XCTAssertTrue(reply.text.contains("switched off"), reply.text)
        XCTAssertEqual(mac.scans, 0)
    }
}

final class SettingTests: XCTestCase {
    func testTheWordsOfThePersonAndOfTheAppFindAPage() async throws {
        let help = MacHelp(system: FakeMac().system, awake: FakeAwake(), settingWords: [("sharpness", .displays)])
        let chat = HelpChat(help)
        for question in ["Where do I change the resolution?", "where do i change the sharpness", "where is the display setting"] {
            let reply = try await chat.ask(question)
            XCTAssertEqual(reply.text, "That is in System Settings, Displays.", question)
        }
        let reply = try await chat.ask("how can i turn on do not disturb")
        XCTAssertEqual(chat.runner.actions, [])
        _ = await chat.press(try XCTUnwrap(reply.orders.first))
        XCTAssertEqual(chat.runner.actions, [MacAction.openSettings(.focus).action])
    }

    func testOnlyTheseWordsAreHeard() {
        let help = MacHelp(system: FakeMac().system, awake: FakeAwake())
        func heard(_ words: String) -> String? {
            help.plugin.answers.compactMap { ($0 as? any CommandAnswer)?.command(for: words) }.first
        }
        let mine = [
            "Why is my disk full?": "machelp.disk", "what's taking up all the space on my Mac": "machelp.disk",
            "Can you free up port 5173, please?": "machelp.port", "kill the port": "machelp.port",
            "don't let my Mac sleep for 45 minutes": "machelp.awake", "Where do I change the resolution": "machelp.setting",
        ]
        for (words, command) in mine { XCTAssertEqual(heard(words), command, words) }
        let others = [
            "where did i change the resolution of the video", "how do i set up a network in terraform",
            "what is the port of the orchard server", "why was the disk meeting full of people",
            "keep the mac awake while the build runs", "did i free port 3000 yesterday",
        ]
        for words in others { XCTAssertNil(heard(words), words) }
    }
}

final class HelpSafetyTests: XCTestCase {
    func testNoSourceOfThisLibraryDeletesOrStartsAProgram() throws {
        let files = try KitSources.swiftFiles(in: ["Sources/GenesisKitAIMacHelp"])
        XCTAssertGreaterThan(files.count, 5)
        // No program is on the short list: the library starts none.
        let forbidden = /removeItem|trashItem|moveItem|replaceItem|unlink|rmdir|truncate|recycle|\brm |Process\(|NSTask|posix_spawn|popen|system\(|execv|NSAppleScript|NSWorkspace|SIGKILL|\.write\(/
        for file in files {
            XCTAssertNil(file.text.firstMatch(of: forbidden).map { String($0.output) }, file.path)
        }
    }

    func testAServiceGetsNothingOfTheHelp() async throws {
        let mac = FakeMac()
        mac.scan.folders = [.init(url: URL(fileURLWithPath: "/invented/home/Quincewood"), bytes: 5_000)]
        mac.look = PortLook(listeners: [server()])
        let help = MacHelp(system: mac.system, awake: FakeAwake())
        let chat = HelpChat(help)
        let disk = try await chat.ask("why is the disk full")
        XCTAssertTrue(disk.text.contains("Quincewood"))
        _ = try await chat.ask("free port 3000")
        XCTAssertEqual(chat.model.requests.count, 0)
        _ = try await chat.ask("And what did I just ask you about?")
        let request = try XCTUnwrap(chat.model.requests.first)
        let told = String(describing: request)
        XCTAssertTrue(told.contains("And what did I just ask"))
        for word in ["Quincewood", "orchardd"] { XCTAssertFalse(told.contains(word), word) }

        let door = ReleaseDoor(owners: [help.plugin], rules: OpenRules())
        let far = try chat.model.recipient()
        do {
            _ = try await door.release(Words(), to: far, by: .app)
            XCTFail("The door let it out")
        } catch {
            XCTAssertEqual(error, .staysHere(MacHelp.pluginID))
        }
    }

    private struct Words: RecordedContent {
        var tool: String { "chat" }
        var origins: Set<PluginID> { [MacHelp.pluginID] }
        var sources: Set<SourceRef> { [] }
        var staysHere: Bool { false }
        var bytes: Int { 3 }
        func covered(by cover: (String) -> String) -> Words { self }
    }
}
