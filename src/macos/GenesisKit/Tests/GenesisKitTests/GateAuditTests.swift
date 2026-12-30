import LocalAuthentication
import SwiftUI
import GenesisKitTestHooks
import XCTest
@testable import GenesisKitBase
@testable import GenesisKit

/// Every gate writes one line to the shared trail (Martin, 2026-10-16: "I want all permission gates to be audited").
final class GateAuditTests: XCTestCase {
    func testCredentialRedactionCoversArgumentsPurposesAndFullFactHelp() throws {
        let token = "fixture-secret-never-real"
        for flag in ["--token", "--api-key", "--key", "--password", "--secret"] {
            for args in [[flag, token], ["\(flag)=\(token)"]] {
                XCTAssertFalse(GateCredentialRedactor.arguments(args).joined(separator: " ").contains(token))
                XCTAssertFalse(GateCredentialRedactor.text("tools claude " + args.joined(separator: " ")).contains(token))
            }
        }
        XCTAssertEqual(GateCredentialRedactor.arguments(["tools", "wakeup", "daemon", "register", "-t", token]).last, "[REDACTED]")
        XCTAssertEqual(GateCredentialRedactor.arguments(["bun", "/repo/src/wakeup/index.ts", "daemon", "register", "-t=\(token)"]).last, "-t=[REDACTED]")
        XCTAssertEqual(GateCredentialRedactor.arguments(["tools", "claude", "tail", "-t", "5"]).last, "5")
        let command = "tools claude --token=\(token)"
        let shown = GateAudit.shown(title: "Approve", purpose: command,
                                    facts: [ApprovalFact("Command", "short", help: command)], warning: nil)
        let data = try JSONSerialization.data(withJSONObject: shown)
        XCTAssertFalse(String(decoding: data, as: UTF8.self).contains(token))
    }

    func testAuditHeaderCredentialsAreRedactedWhileSafeHeadersRemain() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("gate-headers-\(UUID().uuidString)").path
        setenv("GENESIS_TOOLS_HOME", home, 1)
        defer { GenesisKitTestHomeRestore(); try? FileManager.default.removeItem(atPath: home) }
        let token = "fixture-header-secret-never-real"
        let headers = [
            ("Authorization: Bearer {token}", "Authorization: Bearer [REDACTED]"),
            ("authorization:Basic {token}", "authorization:Basic [REDACTED]"),
            ("Proxy-Authorization: Basic {token}", "Proxy-Authorization: Basic [REDACTED]"),
            ("pRoXy-AuThOrIzAtIoN:Bearer {token}", "pRoXy-AuThOrIzAtIoN:Bearer [REDACTED]"),
            ("Authorization:{token}", "Authorization:[REDACTED]"),
            ("X-Api-Key:{token}", "X-Api-Key:[REDACTED]"),
            ("x-aUtH-tOkEn: {token}", "x-aUtH-tOkEn: [REDACTED]"),
            ("X-Client-Secret: {token}", "X-Client-Secret: [REDACTED]"),
            ("Cookie:session={token}; other={token}", "Cookie:[REDACTED]"),
            ("Set-Cookie: session={token}; Path=/", "Set-Cookie: [REDACTED]"),
        ]
        let argv = ["curl"] + headers.flatMap { ["--header", $0.0.replacingOccurrences(of: "{token}", with: token)] }
            + ["--header", "Accept: application/json", "https://api.example.test/deploy"]
        let command = argv.map { "\"\($0)\"" }.joined(separator: " ")
        GateAudit.write(gate: "link-command", event: "prompted",
                        ["argv": argv, "shown": ["facts": [["label": "Command", "help": command],
                                                           ["label": "Unquoted command", "help": argv.joined(separator: " ")]]]])
        let text = try String(contentsOfFile: GateAudit.path, encoding: .utf8)
        XCTAssertFalse(text.contains(token))
        // JSONSerialization writes "/" as "\/", so the safe header is checked in the parsed entry, not the raw line.
        let entry = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
        let written = try XCTUnwrap(entry["argv"] as? [String])
        XCTAssertTrue(written.contains("Accept: application/json"))
        for (_, expected) in headers { XCTAssertTrue(written.contains(expected), expected) }
        let shown = try XCTUnwrap(entry["shown"] as? [String: Any])
        let facts = try XCTUnwrap(shown["facts"] as? [[String: String]])
        XCTAssertEqual(facts.count, 2)
        for fact in facts {
            let help = try XCTUnwrap(fact["help"])
            XCTAssertTrue(help.contains("Accept: application/json"))
            XCTAssertTrue(help.contains("Authorization: Bearer [REDACTED]"))
        }
    }

    func testQuotedHeaderValuesAreRedactedInAccountCommandsAndShownFacts() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("gate-quoted-headers-\(UUID().uuidString)").path
        setenv("GENESIS_TOOLS_HOME", home, 1)
        defer { GenesisKitTestHomeRestore(); try? FileManager.default.removeItem(atPath: home) }
        let cookie = "fixture-cookie"
        let bearer = "fixture-bearer"
        for header in ["Cookie: session=\"\(cookie)\"", "Cookie: session='\(cookie)'", "X-Api-Key: \"\(cookie)\"",
                       "Cookie: session=\"prefix --header \(cookie)\"", "Cookie: session=\"prefix Accept: \(cookie)\"",
                       "Cookie: session= \" --header \(cookie)\""] {
            let argv = ["curl", "--header", header, "--header", "Authorization: Bearer \(bearer)",
                        "--header", "Accept: application/json", "https://api.example.test/deploy"]
            let original = argv
            let command = String((["bun", "/fixture/client.ts"] + Array(argv.dropFirst())).joined(separator: " ").prefix(200))
            let shown = GateAudit.shown(title: "Account approval", purpose: "Read account", facts: [
                ApprovalFact("Quoted command", argv.map { "\"\($0)\"" }.joined(separator: " ")),
                ApprovalFact("Unquoted command", argv.joined(separator: " ")),
                ApprovalFact("Mixed quoted command", "curl -H \"Cookie: session='\(cookie)'\" --header Authorization: Bearer \(bearer) --header Accept: application/json"),
            ], warning: nil)
            GateAudit.write(gate: "ai-account", event: "prompted", ["argv": argv, "client": ["command": command],
                "command": command, "shown": shown,
                "ambiguous": "bun --header Cookie: session=\"\(cookie) --header Accept: application/json"])
            let text = try String(contentsOfFile: GateAudit.path, encoding: .utf8)
            XCTAssertFalse(text.contains(cookie))
            XCTAssertFalse(text.contains(bearer))
            let line = try XCTUnwrap(text.split(separator: "\n").last)
            let entry = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
            let written = try XCTUnwrap(entry["argv"] as? [String])
            XCTAssertTrue(written.contains("Accept: application/json"))
            let client = try XCTUnwrap(entry["client"] as? [String: String])
            let savedShown = try XCTUnwrap(entry["shown"] as? [String: Any])
            let facts = try XCTUnwrap(savedShown["facts"] as? [[String: String]])
            XCTAssertEqual(facts.count, 3)
            let commands = [try XCTUnwrap(client["command"]), try XCTUnwrap(entry["command"] as? String)]
                + facts.compactMap { $0["value"] }
            for saved in commands {
                XCTAssertFalse(saved.contains(cookie))
                XCTAssertFalse(saved.contains(bearer))
                XCTAssertTrue(saved.contains("Accept: application/json"))
                XCTAssertTrue(saved.contains("Authorization: Bearer [REDACTED]"))
            }
            XCTAssertTrue((entry["ambiguous"] as? String)?.contains("[REDACTED]") == true)
            XCTAssertEqual(argv, original)
        }
    }

    func testQuotedShellHeaderBoundariesAndEqualsFlags() throws {
        let secret = "fixture-cookie-r5"
        let safe = "Accept: application/json"
        var commands = [
            "curl -H \"Cookie: session=\(secret)\" -H \"\(safe)\"",
            "curl -H \"Cookie: session=\(secret)\" -H \"Authorization: Bearer \(secret)\" -H \"\(safe)\"",
            "curl -H \"Cookie: session='\(secret)'\" -H \"\(safe)\"",
            "curl --header Cookie: session=\"prefix --header \(secret)\" --header \(safe)",
        ]
        for flag in ["--header", "-H"] {
            for header in ["Authorization: Bearer \(secret)", "Proxy-Authorization: Basic \(secret)",
                           "Cookie: session='\(secret)'", "X-Api-Key:\(secret)"] {
                let argv = ["wget", "\(flag)=\(header)", "\(flag)=\(safe)"]
                let original = argv
                let sanitized = GateCredentialRedactor.arguments(argv).joined(separator: " ")
                XCTAssertFalse(sanitized.contains(secret))
                XCTAssertTrue(sanitized.contains(safe))
                XCTAssertEqual(argv, original)
                commands += [argv.joined(separator: " "), argv.map { "\"\($0)\"" }.joined(separator: " ")]
            }
        }
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("gate-r5-\(UUID().uuidString)").path
        setenv("GENESIS_TOOLS_HOME", home, 1)
        defer { GenesisKitTestHomeRestore(); try? FileManager.default.removeItem(atPath: home) }
        for command in commands {
            GateAudit.write(gate: "ai-account", event: "prompted", ["command": command])
            let lines = try String(contentsOfFile: GateAudit.path, encoding: .utf8).split(separator: "\n")
            let line = try XCTUnwrap(lines.last)
            let entry = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
            let saved = try XCTUnwrap(entry["command"] as? String)
            XCTAssertFalse(saved.contains(secret), command)
            XCTAssertTrue(saved.contains(safe), command)
            if command.contains("Authorization: Bearer") {
                XCTAssertTrue(saved.contains("Authorization: Bearer [REDACTED]"), command)
            }
        }
    }

    func testCredentialFlagValuesConsumeEscapedQuotesAndMalformedRemainders() throws {
        let secret = "fixture-secret-suffix-r6"
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("gate-flags-r6-\(UUID().uuidString)").path
        setenv("GENESIS_TOOLS_HOME", home, 1)
        defer { GenesisKitTestHomeRestore(); try? FileManager.default.removeItem(atPath: home) }
        for flag in ["--token", "--api-key", "--key", "--password", "--secret"] {
            for separator in [" ", "="] {
                for quote in ["\"", "'"] {
                    let value = [quote, "prefix\\", quote, secret, quote].joined()
                    let input = ["tools claude", flag + separator + value, "--format json"].joined(separator: " ")
                    let expected = ["tools claude", flag + separator + "[REDACTED]", "--format json"].joined(separator: " ")
                    XCTAssertEqual(GateCredentialRedactor.text(input), expected)
                    let unfinished = ["tools claude", flag + separator + String(value.dropLast()), "--format json\\"].joined(separator: " ")
                    XCTAssertEqual(GateCredentialRedactor.text(unfinished),
                                   ["tools claude", flag + separator + "[REDACTED]"].joined(separator: " "))
                    GateAudit.write(gate: "vault", event: "prompted", ["command": input, "shown": [["help": input]]])
                    let text = try String(contentsOfFile: GateAudit.path, encoding: .utf8)
                    XCTAssertFalse(text.contains(secret))
                    let line = try XCTUnwrap(text.split(separator: "\n").last)
                    let entry = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
                    XCTAssertEqual(entry["command"] as? String, expected)
                    let shown = try XCTUnwrap(entry["shown"] as? [[String: String]])
                    XCTAssertEqual(shown.first?["help"], expected)
                }
            }
        }
        let relay = ["tools wakeup daemon register -t \"prefix\\\"", secret, "\" --format json"].joined()
        XCTAssertEqual(GateCredentialRedactor.text(relay), "tools wakeup daemon register -t [REDACTED] --format json")
        XCTAssertEqual(GateCredentialRedactor.text("tools claude tail -t \"safe\\\"value\""),
                       "tools claude tail -t \"safe\\\"value\"")
    }

    func testHeaderNewlinesUseCodeUnitsAndLongRunsAreLinear() {
        let safe = "Accept: application/json"
        for newline in ["\r", "\n", "\r\n"] {
            XCTAssertEqual(GateCredentialRedactor.text("Cookie: session=🔒fixture-cookie-r5\(newline)\(safe)"),
                           "Cookie: [REDACTED]\(newline)\(safe)")
        }
        let started = Date()
        for value in ["x" + String(repeating: " ", count: 131_072) + "!", String(repeating: "\"x\"", count: 43_691)] {
            XCTAssertEqual(GateCredentialRedactor.text("curl --header Cookie: \(value)"), "curl --header Cookie: [REDACTED]")
        }
        XCTAssertLessThan(Date().timeIntervalSince(started), 2)
    }

    func testAuditURLsRedactUserinfoQueryCredentialsAndEncodedPrompts() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("gate-url-\(UUID().uuidString)").path
        setenv("GENESIS_TOOLS_HOME", home, 1)
        defer { GenesisKitTestHomeRestore(); try? FileManager.default.removeItem(atPath: home) }
        let token = "fixture'url-secret"
        var link = URLComponents(string: "https://example.com/run")!
        link.user = "fixture-user"
        link.password = token
        link.queryItems = [URLQueryItem(name: "token", value: token), URLQueryItem(name: "api_key", value: token),
                           URLQueryItem(name: "prompt", value: "tools claude --token \(token)"), URLQueryItem(name: "safe", value: "kept")]
        let url = try XCTUnwrap(link.string)
        var nested = URLComponents(string: "https://example.com/open")!
        nested.queryItems = [URLQueryItem(name: "next", value: url)]
        var callback = URLComponents(string: "genesis://oauth/callback")!
        var fragment = URLComponents()
        fragment.queryItems = [URLQueryItem(name: "access_token", value: token), URLQueryItem(name: "state", value: "kept-state")]
        callback.percentEncodedFragment = fragment.percentEncodedQuery
        GateAudit.write(gate: "link-command", event: "denied",
                        ["link": url, "url": try XCTUnwrap(nested.string), "open": [url, try XCTUnwrap(callback.string)]])
        let text = try String(contentsOfFile: GateAudit.path, encoding: .utf8)
        XCTAssertFalse(text.contains(token))
        XCTAssertFalse(text.contains("fixture-user"))
        XCTAssertFalse(text.contains("url-secret"))
        XCTAssertTrue(text.contains("safe=kept"))
        XCTAssertTrue(text.contains("state=kept-state"))
        XCTAssertTrue(text.contains("example.com"))
        XCTAssertTrue(text.contains("REDACTED"))
    }

    func testConcurrentProcessesAppendWithoutOverwritingDecisions() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("gate-append-\(UUID().uuidString)").path
        setenv("GENESIS_TOOLS_HOME", home, 1)
        defer { GenesisKitTestHomeRestore(); try? FileManager.default.removeItem(atPath: home) }
        let path = GateAudit.path
        try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        let writers = (0..<4).map { index -> Process in
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/bin/sh")
            process.arguments = ["-c", #"i=0; while [ "$i" -lt 200 ]; do printf '{"external":%s,"i":%s}\n' "$1" "$i" >> "$2"; i=$((i+1)); done"#, "audit-writer", "\(index)", path]
            return process
        }
        let completed = expectation(description: "external audit writers finished")
        completed.expectedFulfillmentCount = writers.count
        for writer in writers {
            writer.terminationHandler = { _ in completed.fulfill() }
            try writer.run()
        }
        for index in 0..<200 { GateAudit.write(gate: "test", event: "allowed", ["i": index]) }
        wait(for: [completed], timeout: 10)
        for writer in writers { XCTAssertEqual(writer.terminationStatus, 0) }
        let lines = try String(contentsOfFile: path, encoding: .utf8).split(separator: "\n")
        XCTAssertEqual(lines.count, 1_000)
        for line in lines { XCTAssertNoThrow(try JSONSerialization.jsonObject(with: Data(line.utf8))) }
    }

    func testALineCarriesTheGateTheEventTheWriterAndWhatTheWindowShowed() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("gate-audit-\(UUID().uuidString)").path
        setenv("GENESIS_TOOLS_HOME", home, 1)
        defer {
            GenesisKitTestHomeRestore()
            try? FileManager.default.removeItem(atPath: home)
        }

        let shown = GateAudit.shown(title: "“x” wants the vault key", purpose: "Why.",
                                    facts: [ApprovalFact("Folder", "~/work", help: "/Users/x/work")],
                                    warning: "Extra code may be loaded.", onceOnly: "extra code may be loaded")
        GateAudit.write(gate: "vault", event: "prompted", ["shown": shown, "optional": Optional<String>.none as Any])

        let path = GateAudit.path
        XCTAssertTrue(path.hasPrefix(home))
        let text = try String(contentsOfFile: path, encoding: .utf8)
        let line = try XCTUnwrap(text.split(separator: "\n").last)
        let entry = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
        XCTAssertEqual(entry["gate"] as? String, "vault")
        XCTAssertEqual(entry["event"] as? String, "prompted")
        XCTAssertNotNil(entry["writer"])
        let written = try XCTUnwrap(entry["shown"] as? [String: Any])
        XCTAssertEqual(written["warning"] as? String, "Extra code may be loaded.")
        XCTAssertEqual((written["facts"] as? [[String: String]])?.first?["value"], "/Users/x/work")
        let mode = try XCTUnwrap(FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? Int)
        XCTAssertEqual(mode & 0o777, 0o600)
    }
}

/// The vault window's command block (Martin, 2026-10-23): the program, its flags, their values and the rest each get
/// their own color, and a quoted empty value stays one word.
final class ApprovalCommandTextTests: XCTestCase {
    func testACommandLineSplitsIntoProgramFlagsValuesAndArguments() {
        let words = ApprovalCommandText.words(
            "tools hub widget voice-notes transcribe 0b2b2787-0f55 --revision 1 --provider xai --language \"\" --json")
        XCTAssertEqual(words.map(\.text), ["tools", "hub", "widget", "voice-notes", "transcribe", "0b2b2787-0f55",
                                           "--revision", "1", "--provider", "xai", "--language", "\"\"", "--json"])
        XCTAssertEqual(words.map(\.role), [.program, .program, .program, .program, .program, .argument,
                                           .flag, .value, .flag, .value, .flag, .value, .flag])
        XCTAssertEqual(ApprovalCommandText.words("tools say --voice=Zoe \"two words\"").map(\.role),
                       [.program, .program, .flag, .argument], "a flag with = carries its own value")
    }
}

/// A waiting approval reminds the user once, at the delay the setting picks, and never in its last seconds.
final class ApprovalAttentionTests: XCTestCase {
    func testTheReminderFollowsItsSettingAndNeverOutlivesTheRequest() {
        let now = Date()
        let deadline = now.addingTimeInterval(170)
        XCTAssertEqual(ApprovalAttention.reminderDelay(notifyAfter: 15, deadline: deadline, now: now), 15)
        XCTAssertEqual(ApprovalAttention.reminderDelay(notifyAfter: 0, deadline: deadline, now: now), 0, "at once")
        XCTAssertNil(ApprovalAttention.reminderDelay(notifyAfter: -1, deadline: deadline, now: now), "never")
        XCTAssertNil(ApprovalAttention.reminderDelay(notifyAfter: 168, deadline: deadline, now: now),
                     "a card in the last seconds before the request denies itself could only mislead")
        XCTAssertEqual(ApprovalAttention.reminderDelay(notifyAfter: 60, deadline: nil, now: now), 60)
    }

    func testTheDefaultsAreASoftSoundOfItsOwnAndAReminderAfter15Seconds() {
        XCTAssertEqual(ApprovalAttention.defaultSound, "Purr")
        XCTAssertTrue(ApprovalAttention.sounds.contains(ApprovalAttention.defaultSound))
        XCTAssertTrue(ApprovalAttention.notifyAfterChoices.contains { $0.seconds == ApprovalAttention.defaultNotifyAfter })
    }
}

/// Touch ID in the approval window (`ApprovalVerifier`): a failed touch offers Try again and never answers, a success
/// answers once with its method, a deny stops listening. The evaluator is a fake, so no test arms the real sensor.
@MainActor
final class ApprovalVerifierTests: XCTestCase {
    final class FakeEvaluator: ApprovalBiometricEvaluator {
        var unavailable: String?
        var biometricReplies: [@Sendable (Bool, Error?) -> Void] = []
        var passwordReplies: [@Sendable (Bool, Error?) -> Void] = []
        var passwordReasons: [String] = []

        func unavailableReason(_ context: LAContext) -> String? { unavailable }
        func evaluateBiometrics(_ context: LAContext, reason: String, reply: @escaping @Sendable (Bool, Error?) -> Void) {
            biometricReplies.append(reply)
        }
        func evaluatePassword(reason: String, reply: @escaping @Sendable (Bool, Error?) -> Void) {
            passwordReasons.append(reason)
            passwordReplies.append(reply)
        }
    }

    // The system dialog adds its own full stop: the rm window's title read "… from 1 request?." (2026-11-14).
    func testThePasswordDialogReasonEndsWithoutTheTitlesQuestionMark() {
        let fake = FakeEvaluator()
        let verifier = ApprovalVerifier(reason: "approve: Delete 1 item from 1 request?", evaluator: fake)
        verifier.usePassword()
        XCTAssertEqual(fake.passwordReasons, ["approve: Delete 1 item from 1 request"])
        XCTAssertEqual(ApprovalVerifier.systemReason("give “gh” the vault key."), "give “gh” the vault key")
        XCTAssertEqual(ApprovalVerifier.systemReason("allow “gh” to use the account shop"), "allow “gh” to use the account shop")
    }

    private func settle() {
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
    }

    func testAFailedTouchRetriesAndASuccessAnswersOnce() throws {
        let fake = FakeEvaluator()
        let verifier = ApprovalVerifier(reason: "approve: test", evaluator: fake)
        var answers: [String] = []
        verifier.onVerified = { answers.append($0) }

        verifier.begin(windowIsKey: false)
        XCTAssertEqual(verifier.state, .listening)
        verifier.evaluate(try XCTUnwrap(verifier.context))
        try XCTUnwrap(fake.biometricReplies.last)(false, LAError(.authenticationFailed))
        settle()
        XCTAssertEqual(verifier.state, .failed("Touch ID did not recognize the finger. Try again, or use your password."))
        XCTAssertTrue(answers.isEmpty)

        verifier.retry()
        XCTAssertEqual(verifier.state, .listening)
        XCTAssertEqual(verifier.attempt, 2)
        verifier.evaluate(try XCTUnwrap(verifier.context))
        try XCTUnwrap(fake.biometricReplies.last)(true, nil)
        settle()
        XCTAssertEqual(verifier.state, .verified)
        XCTAssertEqual(answers, ["touch-id"])

        // A late reply of the first context is stale and answers nothing.
        try XCTUnwrap(fake.biometricReplies.first)(true, nil)
        settle()
        XCTAssertEqual(answers, ["touch-id"])
    }

    func testWithoutTouchIDThePasswordAnswersAndACancelledPasswordWaitsAgain() throws {
        let fake = FakeEvaluator()
        fake.unavailable = "Touch ID is not available on this Mac. Use your password."
        let verifier = ApprovalVerifier(reason: "approve: test", evaluator: fake)
        var answers: [String] = []
        verifier.onVerified = { answers.append($0) }

        verifier.begin(windowIsKey: true)
        XCTAssertEqual(verifier.state, .unavailable("Touch ID is not available on this Mac. Use your password."))

        verifier.usePassword()
        XCTAssertEqual(verifier.state, .password)
        try XCTUnwrap(fake.passwordReplies.last)(false, LAError(.userCancel))
        settle()
        XCTAssertEqual(verifier.state, .unavailable("Touch ID is not available on this Mac. Use your password."))
        XCTAssertTrue(answers.isEmpty)

        verifier.usePassword()
        try XCTUnwrap(fake.passwordReplies.last)(true, nil)
        settle()
        XCTAssertEqual(answers, ["password"])
    }

    // A finger already on the sensor when the window appears must not approve a request nobody read (2026-11-02).
    func testATouchRightAsTheWindowOpensAsksOnceMoreAndApprovesOnlyOnTheClick() throws {
        let fake = FakeEvaluator()
        let verifier = ApprovalVerifier(reason: "approve: test", evaluator: fake)
        var answers: [String] = []
        let model = ApprovalDialogModel(title: "t", purpose: "p", symbol: "key.fill", facts: [], details: [], warning: nil,
                                        footnote: "f", rememberChoices: [], rememberNote: nil, allowTitle: "Use password…",
                                        deadline: nil, identifier: "test", verifier: verifier)
        model.onVerified = { method, _ in answers.append(method) }
        model.confirmWithin = 1
        model.shownAt = Date()

        verifier.begin(windowIsKey: false)
        XCTAssertTrue(model.offersPasswordFallback, "before the touch, the password is the other way")
        verifier.evaluate(try XCTUnwrap(verifier.context))
        try XCTUnwrap(fake.biometricReplies.last)(true, nil)
        settle()
        XCTAssertTrue(answers.isEmpty, "a touch within the first second must not approve by itself")
        XCTAssertEqual(model.pendingIntent, "touch-id")
        XCTAssertFalse(model.answered)
        XCTAssertFalse(model.offersPasswordFallback, "after the touch, Use password… would answer nothing")

        model.confirmIntent()
        XCTAssertEqual(answers, ["touch-id"])
        XCTAssertTrue(model.answered)
    }

    /// Two set-aside copies of one folder and the folder back in place are three checkboxes, each with its own label and
    /// identifier, so VoiceOver and an identifier-driven script can tell which copy a tick deletes.
    func testRowsOfOnePathHaveTheirOwnTickLabelAndIdentifier() {
        let rows = [
            ApprovalItem(path: "/w/F13", location: "/aside/1/F13", name: "F13", folder: "~/w", size: nil, reason: "r", gone: false,
                         aside: true, isFolder: true),
            ApprovalItem(path: "/w/F13", location: "/aside/2/F13", name: "F13", folder: "~/w", size: nil, reason: "r", gone: false,
                         aside: true, isFolder: true),
            ApprovalItem(path: "/w/F13", name: "F13", folder: "~/w", size: nil, reason: "r", gone: false, isFolder: true),
        ]
        XCTAssertEqual(rows.map(\.tickLabel), [
            "Delete F13, set aside at /aside/1/F13", "Delete F13, set aside at /aside/2/F13", "Delete F13 in ~/w",
        ])
        XCTAssertEqual(rows.map { $0.tickIdentifier(in: "rm-approve") }, [
            "rm-approve-tick-/aside/1/F13", "rm-approve-tick-/aside/2/F13", "rm-approve-tick-/w/F13",
        ])
    }

    // The vault window has no items and states "the caller has exited" in its summary (PR #507 review, 2026-11-13).
    @MainActor
    func testASummaryIsDrawnWhenTheRequestHasNoItems() throws {
        func height(summary: String?) throws -> CGFloat {
            let model = ApprovalDialogModel(title: "t", purpose: "p", symbol: "key.fill", facts: [], details: [],
                                            warning: nil, footnote: "f", rememberChoices: [], rememberNote: nil,
                                            allowTitle: "Allow", deadline: nil, identifier: "test", summary: summary)
            let renderer = ImageRenderer(content: ApprovalDialogView(model: model))
            return try XCTUnwrap(renderer.nsImage).size.height
        }

        let plain = try height(summary: nil)
        let explained = try height(summary: "The caller has exited; only a remembered approval still helps it.")
        XCTAssertGreaterThan(explained, plain + 8, "the summary must take room in a dialog of no items")
    }

    func testPendingIntentCannotApproveAnEmptySelection() {
        let item = ApprovalItem(path: "/tmp/example", name: "example", folder: "/tmp", size: nil,
                                reason: "test", gone: false, isFolder: false)
        let model = ApprovalDialogModel(title: "t", purpose: "p", symbol: "trash.fill", facts: [], details: [], warning: nil,
                                        footnote: "f", rememberChoices: [], rememberNote: nil, allowTitle: "Approve",
                                        deadline: nil, identifier: "test", items: [item], selectable: true)
        var answers: [String] = []
        model.onVerified = { method, _ in answers.append(method) }
        model.confirmWithin = 1
        model.shownAt = Date()
        model.verified(method: "touch-id")
        model.setSelected(item, false)
        model.confirmIntent()
        XCTAssertTrue(answers.isEmpty)
        XCTAssertFalse(model.answered)
        model.setSelected(item, true)
        model.confirmIntent()
        XCTAssertEqual(answers, ["touch-id"])
    }

    func testATouchAfterTheFirstSecondOrWithTheGuardOffApprovesAtOnce() throws {
        for (shownAgo, confirmWithin) in [(5.0, 1.0), (0.0, 0.0)] {
            let fake = FakeEvaluator()
            let verifier = ApprovalVerifier(reason: "approve: test", evaluator: fake)
            var answers: [String] = []
            let model = ApprovalDialogModel(title: "t", purpose: "p", symbol: "key.fill", facts: [], details: [], warning: nil,
                                            footnote: "f", rememberChoices: [], rememberNote: nil, allowTitle: "Use password…",
                                            deadline: nil, identifier: "test", verifier: verifier)
            model.onVerified = { method, _ in answers.append(method) }
            model.confirmWithin = confirmWithin
            model.shownAt = Date().addingTimeInterval(-shownAgo)

            verifier.begin(windowIsKey: false)
            verifier.evaluate(try XCTUnwrap(verifier.context))
            try XCTUnwrap(fake.biometricReplies.last)(true, nil)
            settle()
            XCTAssertEqual(answers, ["touch-id"], "shown \(shownAgo) s ago, guard \(confirmWithin) s")
            XCTAssertNil(model.pendingIntent)
        }
    }

    func testADenyStopsListeningAndALateTouchIsIgnored() throws {
        let fake = FakeEvaluator()
        let verifier = ApprovalVerifier(reason: "approve: test", evaluator: fake)
        var answers: [String] = []
        let model = ApprovalDialogModel(title: "t", purpose: "p", symbol: "trash.fill", facts: [], details: [], warning: nil,
                                        footnote: "f", rememberChoices: [], rememberNote: nil, allowTitle: "Use password…",
                                        deadline: nil, identifier: "test", verifier: verifier)
        var denied = 0
        model.onDeny = { denied += 1 }
        model.onVerified = { method, _ in answers.append(method) }

        verifier.begin(windowIsKey: false)
        verifier.evaluate(try XCTUnwrap(verifier.context))
        model.deny()
        try XCTUnwrap(fake.biometricReplies.last)(true, nil)
        settle()
        XCTAssertEqual(denied, 1)
        XCTAssertTrue(answers.isEmpty)
        XCTAssertNil(verifier.context)
    }

    func testTheDenyNotePausesTheSensorAndALateTouchApprovesNothing() throws {
        let fake = FakeEvaluator()
        let verifier = ApprovalVerifier(reason: "approve: test", evaluator: fake)
        var answers: [String] = []
        let model = ApprovalDialogModel(title: "t", purpose: "p", symbol: "trash.fill", facts: [], details: [], warning: nil,
                                        footnote: "f", rememberChoices: [], rememberNote: nil, allowTitle: "Use password…",
                                        deadline: nil, identifier: "test", verifier: verifier)
        model.onVerified = { method, _ in answers.append(method) }

        verifier.begin(windowIsKey: false)
        verifier.evaluate(try XCTUnwrap(verifier.context))
        model.denyWithNote()
        XCTAssertTrue(model.denying)
        XCTAssertEqual(verifier.state, .paused)
        try XCTUnwrap(fake.biometricReplies.last)(true, nil)
        settle()
        XCTAssertTrue(answers.isEmpty, "a touch while the deny note is open must not approve")
        XCTAssertFalse(model.answered)

        model.cancelDenyNote()
        XCTAssertEqual(verifier.state, .listening)
        verifier.evaluate(try XCTUnwrap(verifier.context))
        try XCTUnwrap(fake.biometricReplies.last)(true, nil)
        settle()
        XCTAssertEqual(answers, ["touch-id"])
    }
}
