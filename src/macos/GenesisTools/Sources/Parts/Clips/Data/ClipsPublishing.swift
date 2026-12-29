import Foundation

// Where a clip can go: the Swift mirror of src/clips/lib/publishers/ and of the `publisher.*` and `post.*` methods.

/// One way to post: a site's own door, or a person by hand.
struct ClipsPublisher: Decodable, Equatable, Identifiable {
    struct Capabilities: Decodable, Equatable {
        /// False: a person finishes the post on the site's page.
        let posts: Bool
        /// What the site must approve before a post can be public.
        let review: String?
    }

    struct Method: Decodable, Equatable, Identifiable {
        struct Field: Decodable, Equatable, Identifiable {
            let id: String
            let label: String
            let secret: Bool
            let optional: Bool
            let ofApp: Bool
            let help: String?
        }

        let id: String
        let title: String
        let about: String
        let redirectUrl: String?
        let fields: [Field]
    }

    struct Connection: Decodable, Equatable { let channelId: String; let platform: String; let name: String; let handle: String? }

    let id: String
    let title: String
    let platforms: [String]
    let capabilities: Capabilities
    let connectMethods: [Method]
    /// What only the owner of the account can do at the site, in order.
    let setup: [String]
    /// Fields of the app that the vault has already.
    let savedAppFields: [String]
    let connections: [Connection]

    var isByHand: Bool { connectMethods.isEmpty }
}

/// Exactly what one post would send. Reading it sends nothing.
struct ClipsPostPreview: Decodable, Equatable {
    struct Account: Decodable, Equatable { let name: String; let handle: String? }

    struct Field: Decodable, Equatable, Identifiable {
        struct Option: Decodable, Equatable, Identifiable { let id: String; let label: String; let blocked: String? }
        let id: String
        let label: String
        let help: String?
        let options: [Option]
        /// nil: a person must choose.
        let value: String?
    }

    /// The version of the clip that a stricter account gets.
    struct Version: Decodable, Equatable {
        let level: String
        let title: String
        /// What is hidden in it and not in the clip.
        let say: String
        let isMade: Bool
    }

    let platform: String
    let publisher: String
    let publisherTitle: String
    /// Nil: the clip's own movie goes out.
    let version: Version?
    let posts: Bool
    let picture: String
    let account: Account?
    /// How much of a limit of the site the words use.
    struct Counter: Decodable, Equatable { let field: String; let used: Int; let max: Int; let unit: String }
    struct Cost: Decodable, Equatable { let usd: Double; let why: String }
    struct Label: Decodable, Equatable { let made: Bool; let reason: String? }

    let caption: String
    /// Sent only to a site that has a title of its own.
    let title: String?
    let tags: [String]?
    let hashtags: [String]?
    let counters: [Counter]?
    /// Who keeps a post with a time: "site", or "mac" (then this Mac must be awake).
    let waits: String?
    let madeByAi: Label?
    /// What the site takes for it, before the click.
    let cost: Cost?
    let disclosure: String?
    let fields: [Field]
    let findings: [ClipsCheck.Finding]
    /// False while something stops it.
    let ready: Bool
    let consent: [String]
    let afterwards: [String]
    /// Names the shown post; another one is refused.
    let fingerprint: String
}

/// What happened to a post.
struct ClipsPostRecord: Decodable, Equatable {
    let clipId: String
    let channelId: String
    let platform: String
    /// "uploading", "processing", "needs-person", "published", "failed" or "unknown".
    let state: String
    let message: String?
    let url: String?
    let afterwards: [String]
    /// The sentence, the page to look at and the keys, as the plan has them. Nil from an older service.
    var title: String?
    var look: String?
    var acts: [String]?

    func can(_ act: ClipsPostAct) -> Bool {
        guard let acts else { return state == "unknown" ? act == .done || act == .gone : state == "needs-person" && act == .done }
        return acts.contains(act.rawValue)
    }
    /// Nothing of it is public, and a new click sends it.
    var canGoAgain: Bool { state == "failed" || can(.now) || can(.retry) }
}

/// What a post is asked with, for the look at it and for the post itself.
struct ClipsPostRequest: Encodable {
    let clipId: String
    let channelId: String
    let platform: String
    var publisher: String?
    var caption: String?
    var title: String?
    var tags: [String]?
    var madeByAi: MadeByAi?
    /// The time of the post with its offset; nil is now.
    var at: String?
    var disclosure: String?
    var settings: [String: String] = [:]

    struct MadeByAi: Encodable { let made: Bool; let reason: String? }

    /// Both only with a person's click on Post.
    var fingerprint: String?
    var confirmed: Bool?
}

extension ClipsAPI {
    enum Disconnect: ClipsMethod {
        static let name = "publisher.disconnect"
        struct Params: Encodable { let channelId: String; let platform: String }
        struct Result: Decodable { let removed: Bool }
    }

    enum Publishers: ClipsMethod {
        static let name = "publisher.list"
        typealias Params = None
        struct Result: Decodable { let publishers: [ClipsPublisher] }
    }

    /// A job that waits for the person in the browser. The login goes into the vault.
    enum Connect: ClipsMethod {
        static let name = "publisher.connect"
        struct Params: Encodable { let publisher: String; let channelId: String; let platform: String; let method: String; let values: [String: String] }
        typealias Result = JobAnswer
    }

    enum PreviewPost: ClipsMethod {
        static let name = "post.preview"
        typealias Params = ClipsPostRequest
        struct Result: Decodable { let preview: ClipsPostPreview }
    }

    enum StartPost: ClipsMethod {
        static let name = "post.start"
        typealias Params = ClipsPostRequest
        typealias Result = JobAnswer
    }

    enum PostStatus: ClipsMethod {
        static let name = "post.status"
        /// `ask` asks the sites too, and is only ever true or left out.
        struct Params: Encodable { let clipId: String; var ask: Bool? }
        struct Result: Decodable { let posts: [ClipsPostRecord] }
    }

    /// The person posted it by hand.
    enum FinishPost: ClipsMethod {
        static let name = "post.finish"
        struct Params: Encodable {
            let clipId: String
            let platform: String
            let url: String?

            private enum Keys: String, CodingKey { case clipId, platform, url }

            func encode(to encoder: Encoder) throws {
                var fields = encoder.container(keyedBy: Keys.self)
                try fields.encode(clipId, forKey: .clipId)
                try fields.encode(platform, forKey: .platform)
                try fields.encode(url, forKey: .url)
            }
        }
        struct Result: Decodable { let post: ClipsPostRecord }
    }

    /// The person looked: it is not on the site, so it may be posted again.
    enum ForgetPost: ClipsMethod {
        static let name = "post.forget"
        struct Params: Encodable { let clipId: String; let platform: String }
        struct Result: Decodable { let post: ClipsPostRecord }
    }
}
