import Foundation

/// The answers of the service about the channels of Twitch and Kick (src/clips/lib/service/areas/browse/protocol.ts).
enum BrowseSite: String, Codable, CaseIterable {
    case kick, twitch

    var title: String { self == .kick ? "Kick" : "Twitch" }
}

struct BrowseChannelRef: Codable, Hashable {
    let site: BrowseSite
    let channel: String
}

struct BrowseKnownStreamer: Decodable, Equatable, Identifiable {
    let slug: String
    let name: String
    let picture: String?
    let channels: [BrowseChannelRef]
    var id: String { slug }
}

struct BrowseHead: Decodable, Equatable, Identifiable {
    let site: BrowseSite
    let channel: String
    let name: String
    let picture: String?
    let followers: Int?
    let live: Bool
    let url: String
    var id: String { "\(site.rawValue)/\(channel)" }
    var ref: BrowseChannelRef { BrowseChannelRef(site: site, channel: channel) }
}

struct BrowseClip: Decodable, Equatable, Identifiable {
    let site: BrowseSite
    let id: String
    let url: String
    let title: String
    let thumbnail: String?
    let durationSec: Double
    let views: Int
    let createdAt: String
    let creator: String?
    let category: String?
    let mature: Bool
    let play: String?
    var clipId: String?
}

struct BrowseStream: Decodable, Equatable, Identifiable {
    let site: BrowseSite
    let id: String
    let url: String
    let title: String
    let startedAt: String
    let durationSec: Double
    let live: Bool
    var locked: String?
    let expiresAt: String?
    let here: Bool
}

struct BrowseAddress: Decodable, Equatable, Identifiable {
    let kind: String
    let url: String
    let title: String
    let thumbnail: String?
    let durationSec: Double?
    let clipId: String?
    let locked: String?
    var id: String { url }
    var isStream: Bool { kind == "stream" }
}

struct BrowseFound: Decodable, Equatable {
    struct Missing: Decodable, Equatable { let site: BrowseSite; let why: String }
    struct Refused: Decodable, Equatable { let line: String; let why: String }
    let typed: String
    let found: [BrowseHead]
    let missing: [Missing]
    let open: BrowseChannelRef?
    let addresses: [BrowseAddress]
    let refused: [Refused]
}

struct BrowseTake: Decodable, Equatable, Identifiable {
    struct Item: Decodable, Equatable, Identifiable {
        let key: String
        let url: String
        let title: String
        let state: String
        let clipId: String?
        let error: String?
        var id: String { key }
    }
    let id: String
    let want: String
    let title: String?
    let video: String?
    let items: [Item]
}

struct BrowseWanted: Encodable, Equatable {
    let url: String
    let title: String
    var fromSec: Double?
    var toSec: Double?
}

extension ClipsAPI {
    enum BrowseKnown: ClipsMethod {
        static let name = "browse.known"
        typealias Params = None
        struct Result: Decodable { let streamers: [BrowseKnownStreamer] }
    }

    enum BrowseFind: ClipsMethod {
        static let name = "browse.find"
        struct Params: Encodable { let input: String }
        typealias Result = BrowseFound
    }

    enum BrowseClips: ClipsMethod {
        static let name = "browse.clips"
        struct Params: Encodable { let site: BrowseSite; let channel: String; let range: String; let sort: String; var cursor: String? }
        struct Result: Decodable { let head: BrowseHead?; let clips: [BrowseClip]; let next: String?; let partial: Int? }
    }

    enum BrowseStreams: ClipsMethod {
        static let name = "browse.streams"
        typealias Params = BrowseChannelRef
        struct Result: Decodable { let head: BrowseHead?; let streams: [BrowseStream] }
    }

    enum BrowseLocked: ClipsMethod {
        static let name = "browse.locked"
        struct Params: Encodable { let site: BrowseSite; let id: String }
        struct Result: Decodable { let locked: String? }
    }

    enum BrowsePlay: ClipsMethod {
        static let name = "browse.play"
        struct Params: Encodable { let site: BrowseSite; let id: String }
        struct Result: Decodable { let url: String }
    }

    enum BrowseTakeIt: ClipsMethod {
        static let name = "browse.take"
        struct Params: Encodable { let want: String; let items: [BrowseWanted] }
        struct Result: Decodable { let takeId: String?; let jobs: [ClipsJob] }
    }

    enum BrowseTakes: ClipsMethod {
        static let name = "browse.takes"
        typealias Params = None
        struct Result: Decodable { let takes: [BrowseTake] }
    }

    enum BrowseRetry: ClipsMethod {
        static let name = "browse.retry"
        struct Params: Encodable { let takeId: String; let key: String }
        typealias Result = JobAnswer
    }

    enum BrowseWatch: ClipsMethod {
        static let name = "browse.watch"
        typealias Params = BrowseChannelRef
        struct Result: Decodable { let slug: String }
    }
}
