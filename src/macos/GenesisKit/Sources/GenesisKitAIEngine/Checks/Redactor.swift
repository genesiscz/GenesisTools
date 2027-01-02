// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/RecallKit/Redactor.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import Foundation
import GenesisKitAIBorder

/// Masks secrets before text leaves the app. It finds keys and tokens with a known shape, values after a
/// word like "password", and card numbers that pass their checksum. It cannot find a secret without a shape,
/// a key that text recognition broke over two lines or misread, or a person's name.
public enum Redactor {
    public static let mark = RemovedMark.text

    /// The text alone, as a value that `covered(by:)` takes.
    public static func cover(_ text: String) -> String { redact(text).text }

    private struct Rule {
        let expression: NSRegularExpression
        /// What replaces a match. "$1" keeps the label.
        let template: String
        /// The rule runs only on a text that holds one of these, in any case. Without it a rule that matches
        /// rarely still costs a pass over every text. Empty: it always runs.
        let needs: [String]

        init(_ pattern: String, _ template: String = Redactor.mark, needs: [String] = []) {
            // The patterns are constants, and a test runs every one.
            expression = try! NSRegularExpression(pattern: pattern)
            self.template = template
            self.needs = needs
        }
    }

    /// A name that announces a secret. A count, a limit or the place of one is not the secret itself.
    private static let label = #"(?:password|passwd|pwd|heslo|secret|api[_\- ]?key|access[_\-]?key|token(?!s\b)"#
        + #"|client[_\-]?secret|session[_\-]?(?:id|key|token)|private[_\-]?key|passphrase|passcode)"#
        + #"(?![\w\-]{0,20}(?:count|limit|type|length|expir|ttl|url|uri|file|path|name))[\w\-]{0,20}(?:\\*["'])?\s*"#
    /// What code writes where a value will be: a type, an empty value or a variable of the environment.
    private static let placeholder = #"(?:(?:string|number|boolean|bool|int|str|null|undefined|nil|none|true|false)"#
        + #"(?=[\s"'&,;)\]}|<>?.]|$)|(?-i:\$\{?[A-Z_]+\}?(?![A-Za-z0-9]))|process\.env|os\.environ)"#

    /// The words after which a sentence or a label gives a password. "secret" and "token" are too common.
    private static let passwordWord = #"(?:password|passwd|heslo|passcode|passphrase)"#
    /// A word that can be a password: four characters or more with a digit or a sign inside. Not an address,
    /// an email, a path, a date or a time, and not the full stop after it.
    private static let secretWord = #"(?![\w.+\-]+@[\w\-]+\.|https?:|www\.|/|~/|[0-9]{4}-[0-9]{2}|[0-9]{1,2}[./:][0-9])"#
        + #"(?=[^\s"'“”„,;]{4})(?=[^\s"'“”„,;]*?(?:[0-9]|[!@#$%^&*+=|~](?=[\p{L}0-9!@#$%^&*])))"#
        + #"[^\s"'“”„,;]*[^\s"'“”„,;.?)]"#

    /// Every rule with a name of a secret starts from one of these.
    private static let labelNeeds = ["pass", "pwd", "heslo", "secret", "api", "access", "token", "client", "session", "private"]

    private static let rules: [Rule] = [
        // Keys that their own start or length gives away, without a word such as "token:" before them.
        // Linear
        Rule(#"\blin_(?:api|oauth)_[A-Za-z0-9]{32,}"#, needs: ["lin_"]),
        // Vercel, the keys with a prefix. An older one is 24 plain characters, which nothing tells from a word.
        Rule(#"\b(?:vc[apcikr]_[A-Za-z0-9_\-]{24,}|vercel_blob_rw_[A-Za-z0-9_]{20,})"#,
             needs: ["vca_", "vcp_", "vcc_", "vci_", "vck_", "vcr_", "vercel_blob_rw_"]),
        // Notion
        Rule(#"\b(?:secret|ntn)_[A-Za-z0-9]{40,}"#, needs: ["secret_", "ntn_"]),
        // Tailscale
        Rule(#"\btskey-[A-Za-z0-9\-]{16,}"#, needs: ["tskey-"]),
        // Jina
        Rule(#"\bjina_[A-Za-z0-9_\-]{32,}"#, needs: ["jina_"]),
        // ElevenLabs
        Rule(#"\bsk_[a-f0-9]{48}\b"#, needs: ["sk_"]),
        // age
        Rule(#"\bAGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{50,}"#, needs: ["age-secret-key-1"]),
        // Sentry: a token, and the key in the address of a project.
        Rule(#"\bsntry[suao]_[A-Za-z0-9_\-=+/.]{32,}"#, needs: ["sntry"]),
        Rule(#"(://)[a-f0-9]{32}(?=@[\w.\-]*sentry\.io)"#, "$1" + mark, needs: ["sentry.io"]),
        // Brave Search
        Rule(#"\bBSA[A-Za-z0-9_\-]{24,}"#, needs: ["bsa"]),
        // Azure DevOps: the new form carries "AZDO", the old one is 52 characters of base32.
        Rule(#"\b[A-Za-z0-9]{76}AZDO[A-Za-z0-9]{4}\b"#, needs: ["azdo"]),
        Rule(#"\b(?=[a-z2-7]*[2-7])(?=[a-z2-7]*[g-z])[a-z2-7]{52}\b"#),
        Rule(#"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|\z)"#, needs: ["-----BEGIN"]),
        Rule(#"\b(?:sk-[A-Za-z0-9_\-]{16,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{20,}"#
             + #"|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_\-]{16,}|xox[abposr]-[A-Za-z0-9\-]{10,}"#
             + #"|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_\-]{30,}|ya29\.[0-9A-Za-z_\-]{20,}|npm_[A-Za-z0-9]{30,}"#
             + #"|hf_[A-Za-z0-9]{30,}|(?:xai-|gsk_)[A-Za-z0-9]{20,})"#,
             needs: ["sk-", "sk_", "rk_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "glpat-", "xox", "akia", "asia",
                     "aiza", "ya29.", "npm_", "hf_", "xai-", "gsk_"]),
        Rule(#"\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{5,}"#, needs: ["eyj"]),
        // A header that names its scheme, and one with no scheme but a value that is no word.
        Rule(#"(?i)(authorization["']?\s*[:=]\s*["']?(?:bearer|basic|token|apikey)\s+)[A-Za-z0-9._\-+/=]{6,}"#,
             "$1" + mark, needs: ["authorization"]),
        Rule(#"(?i)(authorization["']?\s*[:=]\s*["']?)(?=[A-Za-z._\-+/=]*[0-9])[A-Za-z0-9._\-+/=]{16,}"#, "$1" + mark,
             needs: ["authorization"]),
        Rule(#"(?i)\b(bearer\s+)[A-Za-z0-9._\-+/=]{16,}"#, "$1" + mark, needs: ["bearer"]),
        Rule(#"(?i)\b(basic\s+)(?=[A-Za-z]*[0-9+/=])[A-Za-z0-9+/]{16,}={0,2}"#, "$1" + mark, needs: ["basic"]),
        Rule(#"(?i)(cookie["']?\s*:\s*["']?)(?=[\w\-.]+=[^\s;"'\[])[\w\-.]+=[^\s;"']*"#
             + #"(?:;[ \t]*[\w\-.]+(?:=[^\s;"']*)?)*"#, "$1" + mark, needs: ["cookie"]),
        Rule(#"(?i)([?&#](?:[\w\-.]*(?:token|secret|signature|session|password|passwd|credential|auth(?!or)"#
             + #"|api[_\-]?key|access[_\-]?key)[\w\-.]*|(?:[\w\-.]*[_\-])?sig|key|code|jwt)=)(?!\[removed\])[^&#\s"']+"#,
             "$1" + mark, needs: ["?", "&", "#"]),
        // Command lines. A value after \`--password\` must look like one, or end the command, so that help text
        // such as "--password to set it" stays. \`-p\` is a password only after the programs that take it so.
        Rule(#"(?im)((?<![\w\-])--(?:password|passwd|secret|token|api[_\-]key|client-secret|access-token|auth-token)(?:[ \t]+|=)["']?)"#
             + #"(?![\-<\[$\{"'])(?:(?<=["'])[^"'\n]+(?=["'])|(?=[^\s"']*[0-9!@#$%^&*+]|[^\s"']+["']?[ \t]*(?:$|-))[^\s"']+)"#,
             "$1" + mark, needs: ["--"]),
        Rule(#"(\b(?:mysql|mysqldump|mysqladmin|mariadb|sshpass|mongo|mongosh|(?:docker|podman)[ \t]+login)(?![\w.\-])"#
             + #"[^\n|;&]{0,160}?[ \t]-p[ \t]*["']?)(?![\-$"'\[<{ \t])(?:(?<=["'])[^"'\n]+(?=["'])|[^\s"'|;&<>]+)"#,
             "$1" + mark, needs: ["mysql", "mariadb", "sshpass", "mongo", "login"]),
        Rule(#"(\bcurl\b(?:\\\r?\n|[^\n]){0,300}?[ \t](?:-u|--user)(?:[ \t]+|=)?["']?[^\s:"']+:)(?![$\[])"#
             + #"(?:(?<=["'][^\s:"']{1,64}:)[^"'\n]+(?=["'])|[^\s"']+)"#, "$1" + mark, needs: ["curl"]),
        // In quotes, everything up to the closing quote, whatever the name is joined to (`dbPassword`).
        Rule("(?i)(" + label + #"(?::=|=>|={1,3}|:)\s*(\\*["']))(?!\[removed\])(?:(?!\2)(?:\\.|[^\\\n])){4,}(?=\2)"#,
             "$1" + mark, needs: labelNeeds),
        Rule("(?i)(" + label + #"(?::=|=>|={1,3}|:)\s*[“„])(?!\[removed\])[^”“\n]{4,}(?=[”“])"#, "$1" + mark,
             needs: labelNeeds),
        // A line that starts with the label is a field: everything after it is the password. Not an instruction
        // such as "Password: must contain a digit".
        Rule(#"(?im)^([ \t]*"# + passwordWord + #"[ \t]*:[ \t]*)(?![\["'“„]|(?:must|should|required|enter|your|the|at|is|not|min|minimum|optional|forgot|reset|show|hide|musí|zadejte|alespoň|nesmí)\b|"#
             + placeholder + #")[^\s]+(?:[ \t]+[^\s]+)+"#, "$1" + mark, needs: ["password", "passwd", "heslo", "passcode", "passphrase"]),
        // Without quotes, one word. The name may not be the end of a longer word, but may follow `_`, or start
        // with a capital inside a joined name (`dbPassword`).
        Rule("(?i)(?:(?<![A-Za-z0-9])|(?-i:(?<=[a-z0-9])(?=[A-Z]))|(?-i:(?<=[A-Z])(?=PASSWORD|PASSWD|SECRET|TOKEN|APIKEY)))(" + label + #"[:=]\s*["'“„]?)(?!\[removed\]|"# + placeholder + #")(?:(?!\\+["'])(?:[^\s"'&,;]|[&,;](?!\s|$|[\w.\-]+=)|(?<=\w)'(?=\w))){4,}"#,
             "$1" + mark, needs: labelNeeds),
        // Inside a sentence: "Heslo je …", "password is …", or up to three words before the colon.
        Rule(#"(?i)((?<![\p{L}0-9])"# + passwordWord
             + #"(?:(?:[ \t]+[\p{L}\-]+){0,3}[ \t]+(?:is|je|zní)(?:[ \t]*:)?[ \t]+|(?:[ \t]+[\p{L}\-]+){1,3}[ \t]*:[ \t]*)["'“„]?)"# + secretWord,
             "$1" + mark, needs: ["password", "passwd", "heslo", "passcode", "passphrase"]),
        // Fewer than four characters, only after a clear label with a separator and at the end of its line or
        // field, so that "password: a new one" stays.
        Rule(#"(?im)((?<![a-z0-9])(?:password|passwd|pwd|heslo|passcode|passphrase)["']?[ \t]*[:=][ \t]*(["']?))"#
             + #"(?!(?:no|yes|ok|set|off|on|n/a|ne|ano|new|any|nil|--?)(?![\w]))(?!\$)[^\s"'&,;(){}\[\]<>]{1,3}"#
             + #"(?=\2[ \t]*(?:$|[,;&}\]]))"#, "$1" + mark, needs: ["password", "passwd", "pwd", "heslo", "passcode", "passphrase"]),
        // A password with a slash in an address. Not a port: "localhost:3000/users/@me" holds none.
        Rule(#"(://[^/\s:@]+:)(?![0-9]*/)[^\s@?#"']*/[^\s@?#"']*(?=@[\w\-]+\.[\w\-])"#, "$1" + mark, needs: ["://"]),
        // A PIN is digits. Without a separator only "PIN" in capitals and four digits or more.
        Rule(#"(?i)((?<![\p{L}0-9])pin(?:[ \t]+k[óo]d)?(?:["']?[ \t]*[:=][ \t]*["']?|[ \t]+(?:is|je|zní)[ \t]+))"#
             + #"[0-9]{3,8}(?![0-9]|[.:/\-][0-9])"#, "$1" + mark, needs: ["pin"]),
        Rule(#"((?<![\p{L}0-9])PIN[ \t]+)[0-9]{4,8}(?![0-9]|[.:/\-][0-9])"#, "$1" + mark, needs: ["pin"]),
        // "kód" also means an error code or a product code: only directly before the separator, and not after
        // a word that says it is one of those.
        Rule(#"(?i)((?<!chybový )(?<!stavový )(?<!návratový )(?<![\p{L}0-9_])kód["']?[ \t]*[:=][ \t]*["']?)"#
             + #"(?=[\w!@#$%^&*\-]{0,32}?[0-9])(?![0-9]{1,3}(?![\w\-]))[\w!@#$%^&*\-]{4,}"#, "$1" + mark, needs: ["kód"]),
        Rule(#"(://[^/\s:@]+:)[^/\s@]+(?:@[^/\s@?#]*(?=@))*(?=@)"#, "$1" + mark, needs: ["://"]),
    ]

    private static let digits = try! NSRegularExpression(pattern: #"(?<![\d])\d(?:[ \-]?\d){12,18}(?![\d])"#)

    public static func redact(_ text: String) -> (text: String, removed: Int) {
        let result = run(text, collecting: false)
        return (result.text, result.count)
    }

    /// The same, and what was taken out, for a caller that keeps the same words in a second place.
    public static func redacting(_ text: String) -> (text: String, removed: [String]) {
        let result = run(text, collecting: true)
        return (result.text, result.values)
    }

    private static func run(_ text: String, collecting: Bool) -> (text: String, count: Int, values: [String]) {
        var result = text
        var removed = 0
        var values: [String] = []
        // Looked at once, in small letters. A search that ignores the case itself costs more than the rules do.
        // What a rule takes out puts no new word in, so the first look holds for every rule.
        let small = ContiguousArray(text.lowercased().utf8)
        // Before the card rule, which would eat the digits of an account number and leave its start.
        for range in accountRanges(in: result).reversed() {
            removed += 1
            if collecting { values.append(String(result[range])) }
            result.replaceSubrange(range, with: mark)
        }
        for rule in rules {
            if !rule.needs.isEmpty, !rule.needs.contains(where: { holds(small, $0) }) { continue }
            let range = NSRange(result.startIndex..., in: result)
            var count = 0
            if collecting {
                let source = result as NSString
                for match in rule.expression.matches(in: result, range: range) {
                    count += 1
                    // A rule that keeps its label takes out what follows the first group.
                    let start = rule.template == mark ? match.range.location : NSMaxRange(match.range(at: 1))
                    values.append(source.substring(with: NSRange(location: start, length: NSMaxRange(match.range) - start)))
                }
            } else {
                count = rule.expression.numberOfMatches(in: result, range: range)
            }
            guard count > 0 else { continue }
            removed += count
            result = rule.expression.stringByReplacingMatches(in: result, range: range, withTemplate: rule.template)
        }
        // A card number has thirteen digits at least.
        if result.utf8.lazy.filter({ $0 >= 48 && $0 <= 57 }).prefix(13).count == 13 {
            for match in digits.matches(in: result, range: NSRange(result.startIndex..., in: result)).reversed() {
                guard let range = Range(match.range, in: result), isCard(result[range]) else { continue }
                removed += 1
                if collecting { values.append(String(result[range])) }
                result.replaceSubrange(range, with: mark)
            }
        }
        return (result, removed, values)
    }

    // MARK: - Account numbers (IBAN)

    /// The length of an account number with its country code.
    private static let lengths: [String: Int] = [
        "AD": 24, "AE": 23, "AL": 28, "AT": 20, "AZ": 28, "BA": 20, "BE": 16, "BG": 22, "BH": 22, "BR": 29, "BY": 28,
        "CH": 21, "CR": 22, "CY": 28, "CZ": 24, "DE": 22, "DK": 18, "DO": 28, "EE": 20, "EG": 29, "ES": 24, "FI": 18,
        "FO": 18, "FR": 27, "GB": 22, "GE": 22, "GI": 23, "GL": 18, "GR": 27, "GT": 28, "HR": 21, "HU": 28, "IE": 22,
        "IL": 23, "IQ": 23, "IS": 26, "IT": 27, "JO": 30, "KW": 30, "KZ": 20, "LB": 28, "LC": 32, "LI": 21, "LT": 20,
        "LU": 20, "LV": 21, "MC": 27, "MD": 24, "ME": 22, "MK": 19, "MR": 27, "MT": 31, "MU": 30, "NL": 18, "NO": 15,
        "PK": 24, "PL": 28, "PS": 29, "PT": 25, "QA": 29, "RO": 24, "RS": 22, "SA": 24, "SE": 24, "SI": 19, "SK": 24,
        "SM": 27, "TN": 24, "TR": 26, "UA": 29, "VA": 22, "VG": 24, "XK": 20,
    ]

    private static let accountStart = try! NSRegularExpression(pattern: #"(?<![A-Za-z0-9])[A-Z]{2}[0-9]{2}"#)

    /// Only a number with the length of its country and a right checksum, written in one piece or in groups.
    private static func accountRanges(in text: String) -> [Range<String.Index>] {
        accountStart.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap { match in
            guard let start = Range(match.range, in: text), let length = lengths[String(text[start].prefix(2))],
                  let end = accountEnd(in: text, from: start.lowerBound, length: length) else { return nil }
            return start.lowerBound..<end
        }
    }

    private static func accountEnd(in text: String, from start: String.Index, length: Int) -> String.Index? {
        var number = ""
        var index = start
        while number.count < length, index < text.endIndex {
            let character = text[index]
            if character.isASCII, character.isLetter && character.isUppercase || character.isNumber {
                number.append(character)
            } else if character == " " || character == "\u{a0}" {
                // One space between two groups, never two.
                let next = text.index(after: index)
                guard next < text.endIndex, text[next] != " ", text[next] != "\u{a0}" else { return nil }
            } else {
                return nil
            }
            index = text.index(after: index)
        }
        guard number.count == length, index == text.endIndex || !(text[index].isLetter || text[index].isNumber),
              hasRightChecksum(number) else { return nil }
        return index
    }

    /// ISO 13616: the first four characters go to the end, letters count from 10, and the rest by 97 is 1.
    private static func hasRightChecksum(_ number: String) -> Bool {
        var remainder = 0
        for character in number.dropFirst(4) + number.prefix(4) {
            guard let value = Int(String(character), radix: 36) else { return false }
            remainder = (remainder * (value > 9 ? 100 : 10) + value) % 97
        }
        return remainder == 1
    }

    /// `word` is in small letters.
    private static func holds(_ text: ContiguousArray<UInt8>, _ word: String) -> Bool {
        var word = word.lowercased()
        return word.withUTF8 { needle in
            text.withUnsafeBufferPointer { memmem($0.baseAddress, $0.count, needle.baseAddress, needle.count) != nil }
        }
    }

    /// The Luhn checksum, and a first digit that card networks use.
    private static func isCard(_ text: Substring) -> Bool {
        let numbers = text.compactMap(\.wholeNumberValue)
        guard (13...19).contains(numbers.count), let first = numbers.first, (2...6).contains(first) else { return false }
        let sum = numbers.reversed().enumerated().reduce(0) { total, next in
            let doubled = next.offset % 2 == 1 ? next.element * 2 : next.element
            return total + (doubled > 9 ? doubled - 9 : doubled)
        }
        return sum % 10 == 0
    }
}
