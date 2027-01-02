// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Tests/RecallKitTests/DisclosureTests.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import GenesisKitAIEngine
import XCTest

/// Two Macs compare their texts by what the redactor gives, so a change of a rule is a change for both.
final class RedactorTests: XCTestCase {
    private static let key = "sk-abcdefghijklmnopqrstuvwxyz012345"

    /// One invented key for each form that no word announces. Each is put together here, so that no scanner takes the file.
    func testEveryFormOfAKeyIsMasked() {
        let mixed = String(repeating: "a1B2c3D4", count: 12), hex = String(repeating: "0af3bd99", count: 6)
        let secrets: [(String, String)] = [
            ("Linear", "lin_" + "api_" + mixed.prefix(40)), ("Vercel", "vcp" + "_" + mixed.prefix(32)),
            ("Vercel blob", "vercel_blob_" + "rw_" + mixed.prefix(24)), ("Notion", "ntn" + "_" + mixed.prefix(44)),
            ("Notion, old", "secret" + "_" + mixed.prefix(43)), ("Tailscale", "tskey" + "-auth-" + mixed.prefix(20)),
            ("Jina", "jina" + "_" + mixed.prefix(40)), ("ElevenLabs", "sk" + "_" + hex),
            ("age", "AGE-SECRET-" + "KEY-1" + String(repeating: "QPZRY9X8", count: 7)),
            ("Sentry", "sntrys" + "_" + mixed.prefix(40)), ("Brave Search", "BSA" + mixed.prefix(28)),
            ("Azure DevOps", String(mixed.prefix(76)) + "AZ" + "DO" + "a1B2"),
            ("Azure DevOps, old", String(String(repeating: "ghij2345", count: 7).prefix(52))),
        ]
        for (name, secret) in secrets {
            let out = Redactor.redacting("before \(secret) after")
            XCTAssertEqual(out.text, "before [removed] after", name)
            XCTAssertEqual(out.removed, [secret], name)
        }
        let key = String(hex.prefix(32))
        XCTAssertEqual(Redactor.redact("https://\(key)@o1.ingest.sentry.io/2").text, "https://[removed]@o1.ingest.sentry.io/2")
    }

    func testAnAccountNumberWithARightChecksumIsMasked() {
        for number in ["CZ6508000000192000145399", "CZ65 0800 0000 1920 0014 5399", "GB82 WEST 1234 5698 7654 32"] {
            XCTAssertEqual(Redactor.redacting("to \(number), thanks").text, "to [removed], thanks", number)
        }
        let wrong = "to CZ6608000000192000145399, thanks"
        XCTAssertEqual(Redactor.redact(wrong).text, wrong)
    }

    func testRedactorMasksWhatHasAShape() {
        let secrets = [
            Self.key, "ghp_abcdefghijklmnopqrstuvwxyz0123", "AKIAIOSFODNN7EXAMPLE",
            "eyJhbGci" + "OiJIUzI1NiJ9.eyJz" + "dWIiOiIxMjM0In0.c2lnbmF0dXJl", "4111 1111 1111 1111", "5500-0000-0000-0004",
            "-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----",
        ]
        for secret in secrets {
            XCTAssertFalse(Redactor.redact("before \(secret) after").text.contains(secret.suffix(8)), secret)
        }
        XCTAssertEqual(Redactor.redact("Heslo: kocka123!").text, "Heslo: [removed]")
        XCTAssertFalse(Redactor.redact("export API_" + "KEY=abcd" + "1234efgh").text.contains("abcd1234"))
        XCTAssertFalse(Redactor.redact("https://user:pa55word@example.com/x?token=qqqq&y=1").text.contains("pa55"))
        XCTAssertFalse(Redactor.redact("https://example.com/x?access_token=qqqqrrrr").text.contains("qqqq"))
        for plain in ["The meeting is on 2026-12-27 at 14:00", "order 1234567890123456", "call +420 601 234 567",
                      "the secret of good bread", "tokens: 25000 used"] {
            XCTAssertEqual(Redactor.redact(plain).text, plain)
        }
    }

    /// Each line and the part of it that may not leave.
    func testTheRedactorMasksNamedSecretsAsADeveloperSeesThem() {
        let lines: [(String, String)] = [
            ("DB_PASS" + "WORD=s3cr" + "3tvalue", "s3cr3t"), ("GITHUB_" + "TOKEN=abc" + "def123456", "abcdef"),
            ("POSTGRES_PASS" + "WORD: hunt" + "er2222", "hunter2"), ("OPENAI_API_" + "KEY=abcd" + "1234efgh", "abcd1234"),
            ("AWS_SECRET_" + "ACCESS_KEY=wJal" + "rXUtnFEMI/K7MDENG", "wJalr"), ("my_sec" + "ret=qwer" + "ty99", "qwerty"),
            ("user_password = 'correct horse'", "horse"), (#"password: "ab cd ef""#, "cd ef"),
            (#"{"client_secret": "one two three"}"#, "two"), (#"dbPassword: "hunter2222""#, "hunter2"),
            ("dbPassword=hunter2222", "hunter2"), ("export const accessToken = a8f3kd92lq", "a8f3"),
            ("if secret == 'swordfish'", "swordfish"), ("password: “open sesame”", "sesame"),
            ("https://example.com/cb?id_token=qqqqrrrr", "qqqq"), ("https://example.com/cb#refresh_token=qqqqrrrr", "qqqq"),
            ("https://example.com/x?session=qqqqrrrr&page=2", "qqqq"),
            ("https://example.com/f?X-Amz-Signature=0af3bd99", "0af3"), ("https://example.com/f?sig=0af3bd99", "0af3"),
            ("https://example.com/f?X-Amz-Credential=AKexample", "AKexample"),
            ("Authorization: Basic dXNlcjpwYXNz", "dXNl"), ("Proxy-Authorization: token zzzz1111", "zzzz"),
            ("> Basic dXNlcjpwYXNzd29yZA==", "dXNl"),
            ("Cookie: sessionid=abc123; csrftoken=def456", "def456"), ("Set-Cookie: id=a3fWa; Path=/", "a3fWa"),
            ("session_id: 9f8e7d6c5b", "9f8e"),
        ]
        for (line, secret) in lines {
            let out = Redactor.redact(line)
            XCTAssertFalse(out.text.contains(secret), "\(line) -> \(out.text)")
            XCTAssertGreaterThan(out.removed, 0, line)
        }
        XCTAssertEqual(Redactor.redact(#"password: "ab cd ef""#).text, #"password: "[removed]""#)
    }

    func testTheRedactorMasksAQuotedValueInCzechQuotes() {
        let out = Redactor.redact("Heslo: \u{201E}moje tajne heslo\u{201C}")
        XCTAssertFalse(out.text.contains("tajne"), out.text)
        XCTAssertGreaterThan(out.removed, 0)
    }

    func testTheRedactorMasksSecretsInEscapedJSON() {
        let line = #"log: {\"user\":\"a\",\"password\":\"abcd1234\"}"#
        let out = Redactor.redact(line)
        XCTAssertFalse(out.text.contains("abcd1234"), out.text)
    }

    func testTheRedactorMasksNamesWrittenTogetherAndWithASpace() {
        for line in ["PGPASSWORD=hunter2222 psql", "REDISPASSWORD=hunter2222", "API key: hunter2222"] {
            XCTAssertFalse(Redactor.redact(line).text.contains("hunter2"), line)
        }
    }

    func testTheRedactorMasksTheWholeOfAnUnquotedValueWithPunctuation() {
        let lines: [(String, String)] = [
            ("DB_PASSWORD=Xy&9kLmn2", "9kLm"), ("password=ab,cdefgh", "cdefg"), ("password=ab;cdefgh", "cdefg"),
            ("password=p@ss'word123", "word1"), ("postgres://admin:p@ss99@db.example.com/x", "ss99"),
        ]
        for (line, secret) in lines {
            let out = Redactor.redact(line)
            XCTAssertFalse(out.text.contains(secret), "\(line) -> \(out.text)")
        }
        // A list, a form and a connection string keep what follows the value.
        XCTAssertEqual(Redactor.redact("token=abcdef123, user=bob").text, "token=[removed], user=bob")
        XCTAssertEqual(Redactor.redact("Password=abcdef;Server=db").text, "Password=[removed];Server=db")
        XCTAssertEqual(Redactor.redact("password=abcdef&remember=1").text, "password=[removed]&remember=1")
    }
}
