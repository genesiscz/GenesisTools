import SwiftUI
import XCTest
@testable import GenesisToolsClips

/// The last faults of the fourth function check (2026-12-28): what waits says why, and what is refused is said where a
/// person looks.
@MainActor
final class ClipsStoppedWorkTests: ClipsWindowCase {
    func testAListThatWasThrownAwayDuringASaveIsReadAgain() async throws {
        let backend = HeldSave(try fixture())
        let effects = EffectsModel(backend: backend)
        await effects.load(streamer: "alice")
        let row = try XCTUnwrap(effects.rows.value?.first)
        effects.set(row.id, on: !row.on)
        try await until("the save") { backend.release != nil }
        await effects.load(streamer: "bob")
        backend.release?.resume()
        try await until("the list of the streamer on screen") { backend.lists == ["alice", "bob", "bob"] }
    }

    private func change(_ backend: FixtureBackend, clip id: String, _ change: (inout [String: Any]) -> Void) throws {
        var clips = try XCTUnwrap(backend.data["clips"] as? [String: Any]), clip = try XCTUnwrap(clips[id] as? [String: Any])
        change(&clip)
        clips[id] = clip
        backend.data["clips"] = clips
    }

    /// B109: a layout on a clip that nobody had looked at waited without a word while all work was stopped.
    func testALayoutThatWaitsBecauseAllWorkIsStoppedSaysSoAndCanGoOn() async throws {
        let (shell, backend) = try await openShell()
        try change(backend, clip: "wrong-message") { clip in
            clip["facts"] = (clip["facts"] as? [String: Any] ?? [:]).merging(["scanned": false]) { _, new in new }
            clip["spans"] = [Any]()
        }
        shell.work.open(clip: "wrong-message")
        try await until("the clip") { shell.work.clip.value != nil }
        shell.work.openLayouts()
        XCTAssertNil(shell.work.notice?.link, "it only takes a minute")

        shell.activity = ClipsWork(running: 0, waiting: 1, needsYou: 0, say: "You stopped all work.", share: nil, paused: true)
        XCTAssertTrue(shell.work.isHeld)
        shell.work.openLayouts()
        XCTAssertTrue(shell.work.notice?.text.hasPrefix("You stopped all work.") ?? false)
        XCTAssertEqual(shell.work.notice?.link, .goOn)
        shell.follow(.goOn)
        try await until("the way on") { backend.calls.contains("queue.pause") }
    }

    /// B102: the settings are a window of their own, and the message stood in the one behind it.
    func testARefusedGoOnIsSaidInTheSettingsToo() async throws {
        let (shell, backend) = try await openShell()
        shell.activity = ClipsWork(running: 0, waiting: 1, needsYou: 0, say: "You stopped all work.", share: nil, paused: true)
        backend.failures["queue.pause"] = ClipsFailure(sentence: "Only you can let the work go on.", code: -32002)
        func height() -> CGFloat {
            let view = NSHostingView(rootView: ShellNotice(shell: shell).environment(\.clipsSkin, .cutouts))
            return view.fittingSize.height
        }
        XCTAssertEqual(height(), 0)
        shell.panel.pause(false)
        try await until("the refusal") { shell.work.notice?.isError == true }
        XCTAssertEqual(shell.work.notice?.text, "Only you can let the work go on.")
        XCTAssertEqual(height(), ShellNotice.height)
        XCTAssertTrue(shell.activity.paused)
    }

    /// B098: Looks played a clip without words and without captions, and nothing said why.
    func testAStyleSpeaksAnExampleInAClipWithoutWords() async throws {
        let backend = try fixture()
        backend.result = "/dev/null/example.mp4"
        var captions = try XCTUnwrap(backend.data["captions"] as? [String: Any])
        captions["example"] = "Wait, what? No way!"
        backend.data["captions"] = captions
        let gallery = StyleGallery(backend: backend)
        gallery.read("wrong-message")
        await gallery.reading?.value
        XCTAssertEqual(gallery.answer?.example, "Wait, what? No way!")
        gallery.rest(on: "candy")
        try await until("its movie without a pointer") { gallery.movies["candy"] != nil }

        // The next clip has its own words, so nothing is made for it until a person points.
        captions["example"] = nil
        backend.data["captions"] = captions
        gallery.read("the-bridge")
        XCTAssertNil(gallery.resting)
        await gallery.reading?.value
        XCTAssertTrue(gallery.movies.isEmpty)
        let asked = backend.calls.filter { $0 == "captions.preview" }.count
        gallery.point(at: "film")
        try await until("the one under the pointer") { gallery.movies["film"] != nil }
        XCTAssertEqual(backend.calls.filter { $0 == "captions.preview" }.count, asked + 1)
    }
}

/// The invented data with one call (the save of the effects, unless `holds` names another) that waits until the test
/// lets it go.
@MainActor
final class HeldSave: ClipsBackend {
    let inner: FixtureBackend
    var holds = "effects.set"
    private(set) var lists: [String] = []
    private(set) var release: CheckedContinuation<Void, Never>?

    init(_ inner: FixtureBackend) { self.inner = inner }

    var onSignal: ((ClipsSignal) -> Void)? {
        get { inner.onSignal }
        set { inner.onSignal = newValue }
    }
    var methods: Set<String> { inner.methods }
    func start() { inner.start() }
    func run(_ method: String, _ params: [String: ClipsJSON]) async throws { try await inner.run(method, params) }

    func call<M: ClipsMethod>(_ method: M.Type, _ params: M.Params) async throws -> M.Result {
        if M.name == "effects.list" {
            let asked = try JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any]
            lists.append(asked?["streamer"] as? String ?? "")
        }
        if M.name == holds { await withCheckedContinuation { release = $0 } }
        return try await inner.call(method, params)
    }
}
