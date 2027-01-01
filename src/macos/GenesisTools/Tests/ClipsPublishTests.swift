import AppKit
import XCTest
@testable import GenesisToolsClips

/// The Publish sheet: nothing goes out without the click, and only what was shown.
@MainActor
final class ClipsPublishTests: ClipsWindowCase {
    private func openSheet(_ backend: FixtureBackend) async throws -> (ClipsWindowModel, PublishModel) {
        let model = try await openWindow(backend, clip: "the-bridge")
        var asked: String?
        model.goToPost = { asked = $0 }
        model.publish()
        XCTAssertEqual(asked, "the-bridge")
        let overview = try XCTUnwrap(model.overview.value), row = overview.clips.first { $0.id == "the-bridge" }
        let publish = PublishModel(backend: backend, clip: "the-bridge", title: row?.title ?? "", poster: nil, streamer: row?.streamer, channels: overview.channels)
        model.isHeardByPage = { publish.hear($0) }
        publish.load()
        // The clip has no finished movie, so the page makes one before it looks at the post.
        try await until("the export") { backend.calls.contains("clip.export") }
        let done = try JSONDecoder().decode(ClipsJob.self, from: Data(#"{"id":"job-e","kind":"clip.export","label":"Exporting","state":"done","target":{"clipId":"the-bridge"}}"#.utf8))
        try await until("the refusal of the invented export") { if case .failed = publish.movie { true } else { false } }
        publish.hear(done, isExport: true)
        try await until("the looks") { publish.active.count == 2 && publish.active.allSatisfy { !$0.isStale } }
        return (model, publish)
    }

    func testTheStreamersChannelAndItsSitesAreChosen() async throws {
        let (_, publish) = try await openSheet(try fixture())
        XCTAssertEqual(publish.channel, "alice-clips")
        XCTAssertEqual(publish.sites.map(\.platform), ["tiktok", "instagram"])
        XCTAssertEqual(publish.connection("tiktok")?.handle, "alice.clips")
        XCTAssertNil(publish.connection("instagram"))
        XCTAssertEqual(publish.ways("tiktok").map(\.id), ["tiktok", "manual"])
        XCTAssertEqual(publish.ways("instagram").map(\.id), ["manual"])
        XCTAssertTrue(publish.caption.hasPrefix("He never saw the bridge"))
    }

    func testAPaidClipNeedsALabelBeforeItCanGo() async throws {
        let backend = try fixture()
        let (_, publish) = try await openSheet(backend)
        XCTAssertTrue(publish.asksForLabel)
        XCTAssertFalse(publish.canPost)
        publish.post()
        XCTAssertFalse(publish.isSent)
        publish.set(label: "paid")
        XCTAssertFalse(publish.canPost, "the look on screen is older than the choice")
        try await until("the new looks") { publish.canPost }
        XCTAssertTrue(backend.sent.isEmpty)
    }

    func testPostSendsExactlyTheShownPostsAndThenTellsWhatIsLeft() async throws {
        let backend = try fixture()
        let (_, publish) = try await openSheet(backend)
        publish.set(label: "own-brand")
        publish.type(caption: "My own words")
        try await until("the looks with the new words") { publish.canPost && publish.active.allSatisfy { $0.preview.value?.caption == "My own words" } }
        let shown = publish.active.compactMap { $0.preview.value?.fingerprint }
        publish.post()
        publish.post()
        try await until("the answers") { publish.active.allSatisfy { $0.record != nil } }
        XCTAssertEqual(Set(backend.sent), Set(shown))
        XCTAssertEqual(backend.sent.count, 2, "a second click sends nothing")
        let tiktok = try XCTUnwrap(publish.sites.first { $0.platform == "tiktok" }?.record)
        XCTAssertEqual(tiktok.state, "needs-person")
        XCTAssertEqual(tiktok.afterwards.count, 2)
    }

    func testCancelIsHisClickAndTheServiceNamesTheKeysOfAPost() throws {
        let sent = try JSONSerialization.jsonObject(with: JSONEncoder().encode(ClipsAPI.CancelPost.Params(clipId: "a", platform: "x"))) as? [String: Any]
        XCTAssertEqual(sent?["confirmed"] as? Bool, true, "the service takes a cancel only with it")
        func record(_ more: String) throws -> ClipsPostRecord {
            try JSONDecoder().decode(ClipsPostRecord.self, from: Data(#"{"clipId":"a","channelId":"c","platform":"tiktok","message":null,"url":null,"afterwards":[],\#(more)}"#.utf8))
        }
        let silent = try record(#""state":"unknown","title":"The site has it, but does not answer.","look":"https://example.com/a","acts":["open","done","gone","ask"]"#)
        XCTAssertTrue([ClipsPostAct.open, .done, .gone, .ask].allSatisfy(silent.can))
        XCTAssertFalse(silent.canGoAgain, "only after he said that it is not there")
        XCTAssertTrue(try record(#""state":"uploading","acts":["now","letgo"]"#).canGoAgain)
        let older = try record(#""state":"needs-person""#)
        XCTAssertTrue(older.can(.done), "a service without the keys")
        XCTAssertFalse(older.can(.gone))
    }

    func testAnAnswerThatSendsOpensThePageAndTheQuestionStays() async throws {
        let ask: [String: Any] = ["key": "post:the-bridge:x", "text": "It was due at 18:00. Nothing was sent.", "costs": NSNull(), "about": ["clipId": "the-bridge"],
                                  "answers": [["label": "Send now", "method": "post.start", "params": ["clipId": "the-bridge", "platform": "x"]] as [String: Any]]]
        var today = ClipsShellTests.today([ClipsShellTests.card("the-bridge")])
        today["asks"] = [ask]
        let backend = try fixture()
        backend.pages = try pages(["today.get": today])
        let shell = ShellModel(work: ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults))
        shell.start()
        try await until("the question") { shell.today.value?.asks.count == 1 }
        let shown = try XCTUnwrap(shell.today.value?.asks.first)
        shell.answer(shown, try XCTUnwrap(shown.answers.first))
        XCTAssertEqual(shell.text?.clip, "the-bridge")
        XCTAssertEqual(shell.today.value?.asks.count, 1)
        XCTAssertFalse(backend.calls.contains("post.start"))
    }

    func testTheSignInFormAsksOnlyForWhatIsMissing() async throws {
        let (_, publish) = try await openSheet(try fixture())
        publish.startSignIn("tiktok")
        let saved = try XCTUnwrap(publish.signIn)
        XCTAssertTrue(saved.isComplete, "the app's key and secret are in the vault already")
        publish.startSignIn("instagram")
        XCTAssertEqual(publish.signIn?.isComplete, false)
        publish.signIn?.values["accessToken"] = "typed"
        XCTAssertEqual(publish.signIn?.isComplete, true)
        publish.cancelSignIn()
        XCTAssertNil(publish.signIn)
    }
}
