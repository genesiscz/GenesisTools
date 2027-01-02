// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/CommandFacts.swift at 2027-01-02T02:56:57+01:00 at commit hash 45d6f8b1210f89907a29fdd771a34c03596e70bb
import GenesisKitAIBorder
import Foundation

/// How a target is made from the facts of a source, and what makes one worth a second look.
public enum CommandFacts {
    /// The address that the app gave for a source. Never one that stands in its text.
    public static func address(of item: SourceItem) -> String? { item.fact("address") ?? item.address?.absoluteString }

    /// A path that an app read from a text, with "~" for the home folder. Nil when a secret in it was masked, when it is
    /// not absolute or when it climbs with "..". A folder with a dot, such as ".github", is a folder as every other.
    public static func path(_ text: String?) -> String? {
        guard var text, !text.isEmpty, !text.contains(RemovedMark.text) else { return nil }
        if text == "~" || text.hasPrefix("~/") { text = NSHomeDirectory() + text.dropFirst() }
        return text.hasPrefix("/") && !text.split(separator: "/").contains("..") ? text : nil
    }

    public static func folder(at text: String?) -> URL? {
        path(text).map { URL(fileURLWithPath: $0, isDirectory: true) }
    }

    /// A file by its whole path, or by its place below a folder.
    public static func file(at text: String?, in folder: URL?) -> URL? {
        guard let text, !text.isEmpty else { return nil }
        if text.hasPrefix("/") || text.hasPrefix("~") { return path(text).map { URL(fileURLWithPath: $0) } }
        guard let folder = plain(folder), !text.contains(RemovedMark.text), !text.split(separator: "/").contains("..") else { return nil }
        return folder.appendingPathComponent(text)
    }

    /// The file or folder of a source as a command takes it: on this Mac, with no ".." and no masked secret in its path.
    static func plain(_ url: URL?) -> URL? {
        guard let url, url.isFileURL, !url.pathComponents.contains(".."), !url.path.contains(RemovedMark.text) else { return nil }
        return url
    }

    /// Only http and https with a host.
    public static func page(_ address: String?) -> URL? {
        guard let address, let url = URL(string: address), ["http", "https"].contains(url.scheme?.lowercased()),
              let host = url.host(), !host.isEmpty else { return nil }
        return url
    }

    /// Why an address is always asked about. Nil for most.
    public static func warning(_ url: URL, recorded: String) -> String? {
        if recorded.contains(RemovedMark.text) || url.absoluteString.contains("%5Bremoved%5D") {
            return String(localized: "Part of this address was hidden, so it may not open as it was.")
        }
        if url.user() != nil || url.password() != nil {
            return String(localized: "This address holds a user name or a password.")
        }
        let signs: Set<String> = ["login", "logon", "signin", "logout", "signout", "oauth", "oauth2", "sso", "auth", "authorize",
                                  "authorise", "reset", "unsubscribe", "verify", "confirm", "invite", "magic", "activate"]
        // Some sites keep the page, or a key, behind the "#". A name there that is no path is only a place on the page.
        let fragment = url.fragment(percentEncoded: false) ?? ""
        let pieces = fragment.split { "?&".contains($0) }
        let route = fragment.hasPrefix("/") || fragment.hasPrefix("!") ? pieces.first.map(String.init) ?? "" : ""
        var parts = (url.path(percentEncoded: false) + " " + route).lowercased()
            .split { !$0.isLetter && !$0.isNumber }.map(String.init)
        for (one, two) in zip(parts, parts.dropFirst()) where ["log", "sign"].contains(one) { parts.append(one + two) }
        let secrets: Set<String> = ["token", "access_token", "id_token", "refresh_token", "key", "api_key", "apikey", "sig",
                                    "signature", "auth", "code", "session", "sessionid", "sid", "password", "pwd", "secret",
                                    "ticket", "jwt"]
        let names = (URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []).map(\.name)
            + pieces.filter { $0.contains("=") }.map { String($0.prefix { $0 != "=" }) }
        if names.contains(where: { secrets.contains($0.lowercased()) }) {
            return String(localized: "This address carries a key, so opening it can act for you.")
        }
        guard parts.contains(where: signs.contains) else { return nil }
        return String(localized: "This address can sign you in or out, or change something.")
    }

    public static let browsers: Set<String> = ["brave browser", "safari", "google chrome", "chrome", "arc", "firefox",
                                              "microsoft edge", "dia", "comet", "orion", "vivaldi", "opera"]
    public static let editors: Set<String> = ["cursor", "code", "visual studio code", "xcode", "zed", "intellij idea", "webstorm",
                                       "sublime text", "nova"]

    /// The application that a typed name means, as the sources name it, else its usual name.
    public static func application(_ typed: String, recorded: [String]) -> String {
        let names = ["brave": "Brave Browser", "safari": "Safari", "chrome": "Google Chrome", "firefox": "Firefox",
                     "arc": "Arc", "edge": "Microsoft Edge", "dia": "Dia", "orion": "Orion", "vivaldi": "Vivaldi",
                     "opera": "Opera", "comet": "Comet", "cursor": "Cursor", "code": "Visual Studio Code", "xcode": "Xcode",
                     "zed": "Zed", "intellij": "IntelliJ IDEA", "webstorm": "WebStorm"]
        let wanted = WordRules.fold(typed)
        if let exact = recorded.first(where: { WordRules.fold($0) == wanted }) { return exact }
        let like = recorded.first { name in
            let folded = WordRules.fold(name)
            return folded.split(separator: " ").contains(Substring(wanted)) || wanted == "code" && folded == "code"
        }
        return like ?? names[wanted] ?? typed
    }

    /// "Brave Browser" is "Brave" in a sentence.
    public static func shortName(_ app: String) -> String {
        app.replacingOccurrences(of: " Browser", with: "").replacingOccurrences(of: "Google ", with: "")
    }

    /// A target of a source, with what every card shows of it.
    public static func target(_ item: SourceItem, number: Int, detail: String, action: CommandAction,
                       warning: String? = nil, title: String? = nil) -> CommandTarget {
        CommandTarget(number: number, source: item.ref, seen: item.time, place: item.place,
                      title: title ?? item.fact("headline") ?? detail, detail: detail, action: action, warning: warning)
    }
}
