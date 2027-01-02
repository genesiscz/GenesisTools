// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatFinds.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  ChatFinds.swift
//
//  The files and the people of the Mac that "@" offers. The search starts after the second letter, waits for the hand
//  to stop and ends when the list closes. The search itself is a value of the app: without one nothing is searched, and
//  nothing here asks macOS for the contacts.
//

import Combine
import Foundation
import GenesisKitAIBorder

nonisolated public struct FoundFile: Equatable, Sendable {
    public var url: URL
    public var lastUsed: Date?

    public init(url: URL, lastUsed: Date? = nil) {
        self.url = url
        self.lastUsed = lastUsed
    }
}

/// Spotlight, and a stand-in in the tests. A cancelled task stops the query and answers with what it had by then.
nonisolated public protocol ChatFileSearch: Sendable {
    /// With `usedSince`, only files that an application opened after that time.
    func files(named: String, usedSince: Date?) async -> [FoundFile]
}

nonisolated public enum ContactAccess: Sendable, Equatable { case notAsked, allowed, refused }

/// The Contacts of the Mac, and a stand-in in the tests. Only `ask` can make macOS ask the person.
nonisolated public protocol ChatContactSearch: Sendable {
    func access() -> ContactAccess
    func ask() async -> Bool
    func contacts(named: String) async -> [ChatContact]
}

/// What is never offered: the Library, what is hidden, the inside of a package and the history of the app.
nonisolated public enum ChatFileRules {
    public static let most = 5

    private static let packages: Set<String> = [
        "app", "bundle", "framework", "plugin", "kext", "xcodeproj", "xcworkspace", "playground", "photoslibrary",
        "musiclibrary", "tvlibrary", "imovielibrary", "rtfd", "pkg", "mpkg", "workflow", "appex", "dsym", "xcassets",
    ]

    public static func allows(_ url: URL, home: String, store: String?) -> Bool {
        let path = url.standardizedFileURL.path
        func inside(_ folder: String) -> Bool { path == folder || path.hasPrefix(folder + "/") }
        if inside(home + "/Library") || inside("/Library") || inside("/System") || inside("/private") { return false }
        if let store, inside(store) { return false }
        let parts = url.standardizedFileURL.pathComponents
        if parts.contains(where: { $0.hasPrefix(".") }) { return false }
        return !parts.contains { packages.contains(($0 as NSString).pathExtension.lowercased()) }
    }

    /// The ones that may be offered, the newest used first.
    public static func picked(_ files: [FoundFile], home: String, store: String?) -> [FoundFile] {
        Array(files.filter { allows($0.url, home: home, store: store) }
            .sorted { ($0.lastUsed ?? .distantPast) > ($1.lastUsed ?? .distantPast) }
            .prefix(most))
    }

    /// Names are compared without accents and case, as Spotlight compares them.
    public static func holds(_ name: String, _ typed: String) -> Bool {
        name.range(of: typed, options: [.caseInsensitive, .diacriticInsensitive]) != nil
    }
}

nonisolated public struct ChatFindSources: Sendable {
    public var files: (any ChatFileSearch)?
    public var contacts: (any ChatContactSearch)?
    /// What the chip of a person brings to the question. The app makes it. Nil: no person is offered.
    public var contactAttachment: (@Sendable (ChatContact) -> ChatAttachment)?
    public var home: String
    public var store: String?
    /// How long the hand must rest. The tests use none.
    public var pause: Duration
    /// How long the search of all files may run.
    public var limit: Duration
    /// A search of the app for things of its own. It is asked at each letter, from the first one, and its rows come
    /// first. It waits for `pause`, may run for `limit`, and an answer for words that are gone is dropped.
    public var things: (@Sendable (String) async -> [NamedThing])?

    public init(files: (any ChatFileSearch)? = nil, contacts: (any ChatContactSearch)? = nil,
                contactAttachment: (@Sendable (ChatContact) -> ChatAttachment)? = nil, home: String = NSHomeDirectory(),
                store: String? = nil, pause: Duration = .milliseconds(200), limit: Duration = .milliseconds(1_500),
                things: (@Sendable (String) async -> [NamedThing])? = nil) {
        self.files = files
        self.contacts = contacts
        self.contactAttachment = contactAttachment
        self.home = home
        self.store = store
        self.pause = pause
        self.limit = limit
        self.things = things
    }
}

/// What "@" found outside the chat, for the words that are typed now.
@MainActor
public final class ChatFinder: ObservableObject {
    public static let fewestLetters = 2
    /// From this many letters on, also files that no application opened are looked for.
    nonisolated public static let lettersForEveryFile = 4

    @Published public private(set) var found: [NamedThing] = []
    public var sources: ChatFindSources
    private var typed = ""
    private var search: Task<Void, Never>?

    public init(_ sources: ChatFindSources = ChatFindSources()) { self.sources = sources }

    /// The words after the "@". Nil when the list is closed.
    public func type(_ words: String?) {
        let words = words?.trimmingCharacters(in: .whitespaces) ?? ""
        guard words != typed else { return }
        typed = words
        search?.cancel()
        search = nil
        guard words.count >= Self.fewestLetters || (sources.things != nil && !words.isEmpty) else {
            if !found.isEmpty { found = [] }
            return
        }
        // What does not hold the new words goes at once. The rest stays, so that the list does not blink.
        let kept = found.filter { $0.id == NamedThing.lookInContactsID || ChatFileRules.holds($0.title, words) }
        if kept != found { found = kept }
        run(words)
    }

    private func run(_ words: String) {
        let sources = sources
        let pause = sources.pause
        search = Task { [weak self] in
            try? await Task.sleep(for: pause)
            guard !Task.isCancelled else { return }
            async let own = Self.own(words, sources)
            // The files and the people of the Mac start after the second letter.
            let isLong = words.count >= Self.fewestLetters
            async let files = isLong ? Self.files(words, sources) : []
            async let people = isLong ? Self.people(words, sources) : []
            let all = await own + files + people
            guard !Task.isCancelled, let self, self.typed == words else { return }
            self.found = all
        }
    }

    /// The press of "Look in Contacts…". Only this asks macOS.
    public func lookInContacts() async {
        guard let contacts = sources.contacts else { return }
        // After a no the words are searched again too, so that the row goes away.
        _ = await contacts.ask()
        let words = typed
        guard words.count >= Self.fewestLetters else { return }
        search?.cancel()
        run(words)
        await search?.value
    }

    /// For a test: what the last keys asked for is done.
    public func settle() async { await search?.value }

    private nonisolated static func files(_ words: String, _ sources: ChatFindSources) async -> [NamedThing] {
        guard let search = sources.files else { return [] }
        // Two letters match half a million files, so only those used in the last year are asked for first.
        let yearAgo = Date(timeIntervalSinceNow: -365 * 86_400)
        var picked = ChatFileRules.picked(await search.files(named: words, usedSince: yearAgo),
                                          home: sources.home, store: sources.store)
        // A file that a command made or that was only downloaded has no such date.
        if words.count >= lettersForEveryFile, picked.count < ChatFileRules.most, !Task.isCancelled {
            let every = await bounded(sources.limit) { await search.files(named: words, usedSince: nil) }
            let known = Set(picked.map(\.url))
            picked += ChatFileRules.picked(every.filter { !known.contains($0.url) }, home: sources.home, store: sources.store)
                .prefix(ChatFileRules.most - picked.count)
        }
        return picked.map { NamedThing(file: $0.url, home: sources.home) }
    }

    private nonisolated static func own(_ words: String, _ sources: ChatFindSources) async -> [NamedThing] {
        guard let things = sources.things else { return [] }
        return await bounded(sources.limit) { await things(words) }.map { thing in
            var thing = thing
            thing.isFound = true
            return thing
        }
    }

    /// Cancels the search after the limit and takes what it had.
    private nonisolated static func bounded<Found: Sendable>(
        _ limit: Duration, _ search: @escaping @Sendable () async -> [Found]
    ) async -> [Found] {
        await withTaskGroup(of: [Found]?.self) { group in
            group.addTask { await search() }
            group.addTask {
                try? await Task.sleep(for: limit)
                return nil
            }
            var found: [Found] = []
            while let next = await group.next() {
                group.cancelAll()
                if let next { found = next }
            }
            return found
        }
    }

    private nonisolated static func people(_ words: String, _ sources: ChatFindSources) async -> [NamedThing] {
        guard let contacts = sources.contacts, let attachment = sources.contactAttachment else { return [] }
        switch contacts.access() {
        case .notAsked: return [NamedThing.lookInContacts]
        case .refused: return []
        case .allowed: break
        }
        return await contacts.contacts(named: words).prefix(ChatFileRules.most).map { NamedThing(contact: $0, attachment: attachment($0)) }
    }
}

nonisolated extension NamedThing {
    /// The row that only asks for the contacts. It brings no chip.
    public static let lookInContactsID = "contacts.ask"

    public init(file url: URL, home: String) {
        let name = url.lastPathComponent.precomposedStringWithCanonicalMapping
        var folder = url.deletingLastPathComponent().path
        if folder == home || folder.hasPrefix(home + "/") { folder = "~" + folder.dropFirst(home.count) }
        self.init(id: url.path, symbol: "doc", title: name, detail: folder,
                  chip: ChatChip(.file(AttachedFile(name: name, text: "", url: url)), label: name, symbol: "doc"))
        isFound = true
    }

    public init(contact: ChatContact, attachment: ChatAttachment) {
        let detail = String(localized: "Contact")
        self.init(id: detail + " " + contact.name, symbol: "person", title: contact.name, detail: detail,
                  chip: ChatChip(attachment, label: contact.name, symbol: "person"))
        isFound = true
    }

    public static var lookInContacts: NamedThing {
        var row = NamedThing(id: lookInContactsID, symbol: "person.crop.circle.badge.questionmark",
                             title: String(localized: "Look in Contacts…"), detail: String(localized: "Contact"))
        row.isFound = true
        return row
    }
}
