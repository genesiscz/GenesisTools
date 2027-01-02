import AppKit
import GenesisKitTestSupport
import SwiftUI
import Vision
import XCTest
@testable import GenesisToolsClips

/// The faults of the second function check (2026-12-28), each one so that it cannot come back.
@MainActor
final class ClipsCheckTests: ClipsWindowCase {
    /// What a person reads in a view. A SwiftUI view in a test has no accessibility tree, so its picture is read.
    private func words(_ view: some View, width: CGFloat = 700) throws -> String {
        let renderer = ImageRenderer(content: view.environment(\.clipsSkin, .cutouts).environment(\.colorScheme, .dark).frame(width: width).background(.black))
        renderer.scale = 2
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: try XCTUnwrap(renderer.cgImage), with: request)
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " | ")
    }

    /// F1: Today said "You watch nobody yet" while it made the first clips.
    func testTodaySaysThatTheFirstClipsAreOnTheirWay() async throws {
        let work: [String: Any] = ["running": 1, "waiting": 0, "needsYou": 0, "say": "Making 5 clips of Alice Live", "share": 0.2, "paused": false, "stopping": false]
        let (shell, _) = try await openShell([], more: ["work.get": work])
        try await until("the work") { shell.activity.running == 1 }
        let said = try words(TodayEmpty(shell: shell, today: try XCTUnwrap(shell.today.value)))
        XCTAssertTrue(said.contains("Making 5 clips of Alice Live"), said)
        XCTAssertFalse(said.contains("You watch nobody"), said)
    }

    /// F8, F9: a second A took the keep away without a word.
    func testASecondAKeepsItAndUndoIsTheWayBack() async throws {
        let (shell, _) = try await openShell()
        shell.decideChosen(.kept)
        shell.following?.cancel()
        shell.decideChosen(.kept)
        XCTAssertEqual(shell.card("laugh").map(shell.stage), .kept)
        XCTAssertEqual(shell.undoTitle, "Undo Keep")
        let head = try words(TodayHead(shell: shell, today: try XCTUnwrap(shell.today.value), width: 700))
        XCTAssertTrue(head.contains("Undo Keep"), head)
        shell.undo()
        XCTAssertEqual(shell.card("laugh").map(shell.stage), .new)
    }

    /// F11: the clip that the search took off the wall stayed on the stage, with Keep and Drop.
    func testTheStageFollowsTheSearch() async throws {
        let (shell, _) = try await openShell()
        shell.go(.clips)
        try await until("the wall") { shell.chosen == "laugh" }
        shell.query = "shout"
        XCTAssertEqual(shell.chosen, "shout")
        shell.query = "nothing has this name"
        XCTAssertNil(shell.onStage)
        XCTAssertFalse(ShellKey.keep.run(on: shell), "there is nothing to keep")
        shell.query = ""
        shell.filter = .reason(.game)
        XCTAssertNil(shell.onStage)
    }

    /// F10, F21: a clip that was cut by hand, from YouTube or in the Studio had no picture, and its stage was black.
    func testAClipWithoutAPosterShowsAFrameOfItsMovie() async throws {
        let (shell, _) = try await openShell([ClipsShellTests.card("the-bridge", origin: "person")])
        let movie = try XCTUnwrap(shell.work.overview.value?.clips.first { $0.id == "the-bridge" }?.movie)
        XCTAssertEqual(shell.onStage?.still, movie)
        XCTAssertEqual(shell.onStage?.plays, movie)
    }

    /// F15: four sites stood switched on, and nothing said that no account is connected.
    func testASiteWithoutAnAccountIsOffAndSaysSo() async throws {
        let model = try await openWindow(try fixture()), channels = try XCTUnwrap(model.overview.value?.channels)
        let bare = ClipsChannel(id: "nobody", name: "Nobody", scope: .init(kind: "mixed", slug: nil, agreement: nil), accounts: [])
        let post = PublishModel(backend: model.backend, clip: "the-bridge", title: "", poster: nil, streamer: nil, channels: [bare])
        await post.readPublishers()
        post.channel = nil
        post.channel = "nobody"
        XCTAssertFalse(post.sites.isEmpty)
        XCTAssertTrue(post.active.isEmpty, "\(post.active.map(\.platform))")
        let said = try words(SiteColumn(post: post))
        XCTAssertTrue(said.contains("No account is connected"), said)
        XCTAssertTrue(said.contains("Connect"), said)
        let own = PublishModel(backend: model.backend, clip: "the-bridge", title: "", poster: nil, streamer: "alice-live", channels: channels)
        await own.readPublishers()
        let mine = own.channel
        own.channel = nil
        own.channel = mine
        XCTAssertFalse(own.active.isEmpty, "a site that was named for the account stays on")
    }

    /// F20: the page said "Cutting" while a person had stopped all work.
    func testACutThatWaitsForGoOnSaysSo() async throws {
        let work: [String: Any] = ["running": 0, "waiting": 1, "needsYou": 0, "say": "You stopped all work", "share": NSNull(), "paused": true, "stopping": false]
        // The job itself says nothing while it waits. The reason stands in the list of all work.
        let job: [String: Any] = ["id": "cut-1", "kind": "clip.cut", "label": "Cutting a clip", "state": "queued", "message": NSNull(), "target": ["vodId": "rec-1"]]
        let row: [String: Any] = ["job": job, "by": ["kind": "person", "name": NSNull()], "first": false, "idle": false, "waits": ["code": "paused", "say": "It waits, because you stopped all work. It starts when you press Go on."]]
        let list: [String: Any] = ["paused": true, "stopping": false, "rows": [row], "asks": [Any]()]
        let (shell, _) = try await openShell(more: ["work.get": work, "work.list": list, "clip.cut": ["job": job], "recording.activity": ClipsRecordingTests.activity([ClipsRecordingTests.spike(1, 9000, score: 9)])])
        shell.open(recording: "rec-1", at: 9000)
        let recording = try XCTUnwrap(shell.recording)
        try await until("the moment") { recording.moment != nil && shell.activity.paused }
        recording.cut()
        XCTAssertTrue(recording.isCutting)
        try await until("the reason of the service") { recording.waits?.contains("stopped") == true }
        let said = try words(RecordingPanel(shell: shell, model: recording, activity: try XCTUnwrap(recording.activity.value)).frame(height: 186))
        XCTAssertTrue(said.contains("because you stopped all work."), said)
        XCTAssertTrue(said.contains("Go on"), said)
    }

    /// F22: the label said 41 people and the text 30.
    func testAMomentHasOneNumber() throws {
        var spike = ClipsRecordingTests.spike(1, 600, score: 9)
        (spike["summary"], spike["reasons"]) = ("chat +176 %, 41 people laughed", ["30 people laughed and 44 wrote, against 14"])
        let read = try JSONDecoder().decode(ClipsActivity.Spike.self, from: JSONSerialization.data(withJSONObject: spike))
        XCTAssertEqual(read.says, "30 people laughed and 44 wrote, against 14")
    }

    /// F23: Posting, Accounts had no key to sign in.
    func testAnAccountCanBeConnected() async throws {
        let (shell, _) = try await openShell()
        await shell.posting.readAccounts()
        let account = try XCTUnwrap(shell.work.overview.value?.channels.first)
        let site = try XCTUnwrap(shell.posting.publishers.value?.first { !$0.isByHand }?.platforms.first)
        shell.posting.connect(site, of: account)
        try await until("the sign-in") { shell.posting.door?.signIn != nil }
        XCTAssertEqual(shell.posting.door?.channel, account.id)
    }

    /// Paths, commands and codes stood in messages and under "At work".
    func testAPersonReadsOnePlainSentence() {
        let raw = [
            "Run: tools clips scan /tmp/home/clips/a/movie.mp4", "ExportError 3: /Users/alice/.genesis-tools/clips/a/movie.part.mp4 exists already", "ENOENT: no such file or directory, open '~/clips/a.json'",
            "exit code 137", "TypeError: undefined is not an object\n    at run (/x/y.ts:3:4)",
        ]
        for text in raw {
            let told = PlainWords(text, instead: "The export did not work.")
            XCTAssertEqual(told.sentence, "The export did not work.", text)
            XCTAssertEqual(told.detail, text)
        }
        let half = PlainWords("The movie of this clip was deleted or moved: /tmp/a/b.mp4", instead: "No.")
        XCTAssertEqual(half.sentence, "The movie of this clip was deleted or moved.")
        XCTAssertNotNil(half.detail)
        for text in ["He streams on Kick and Twitch.", "Kick did not answer for 2 minutes.", "The clip “and/or” is cut.", "Works from 23:00 to 8:00."] {
            XCTAssertEqual(PlainWords(text, instead: "No."), PlainWords(text, instead: "Other."), text)
            XCTAssertNil(PlainWords(text, instead: "No.").detail, text)
        }
    }

    /// The service says a sentence and beside it the words of the program. Only the sentence is read at once.
    func testTheWordsOfTheProgramStandBehindTheDetails() throws {
        let job = try JSONDecoder().decode(ClipsJob.self, from: Data(#"{"id":"1","kind":"clip.export","label":"Bridge","state":"failed","message":"The export did not work.","details":"ExportError 3\nbecause: AVFoundation -11800","target":{}}"#.utf8))
        XCTAssertEqual(PlainWords.failed(job).sentence, "The export did not work.")
        XCTAssertEqual(PlainWords.failed(job).detail, "ExportError 3\nbecause: AVFoundation -11800")
        let remote = JSONRPCSocketClient.RemoteError(code: -32003, message: "The clip was not scanned yet.", data: Data(#"{"details":"Run: tools clips scan /tmp/a/movie.mp4"}"#.utf8))
        let failure = ClipsService.failure(remote, of: "clip.look")
        XCTAssertEqual(failure.sentence, "The clip was not scanned yet.")
        XCTAssertTrue(failure.detail.hasPrefix("Run: tools clips scan /tmp/a/movie.mp4\n"), failure.detail)
        let notice = ClipsWindowModel.Notice(failure)
        XCTAssertEqual(notice.text, "The clip was not scanned yet.")
        XCTAssertEqual(notice.detail, failure.detail)
    }

    /// A message lay over the keys of the page and stayed.
    func testAMessageTakesItsOwnRoomAndLeaves() {
        let layout = ShellLayout(size: CGSize(width: 1440, height: 900))
        XCTAssertEqual(layout.room(withMessage: true) + ShellNotice.height, layout.room(withMessage: false), "the page ends where the message begins")
        XCTAssertEqual(ShellNotice.stays, .seconds(6))
    }

    /// A wide movie made the stage 1202 points wide, and it took the clicks of the cards beside it.
    func testAWidePictureStaysInItsPlace() throws {
        let context = try XCTUnwrap(CGContext(data: nil, width: 1920, height: 1080, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        let wide = try XCTUnwrap(context.makeImage())
        let renderer = ImageRenderer(content: ZStack { FilledPicture(image: wide) })
        renderer.proposedSize = ProposedViewSize(width: 90, height: 160)
        let drawn = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual([drawn.width, drawn.height], [90, 160])
    }

    /// The chosen effect stands on the clip of the stage, and an effect that cannot stand there says why.
    func testAnEffectIsSeenOnTheClipOrSaysWhyNot() async throws {
        let rows: [[String: Any]] = [("behind", "words", true), ("bell", "sound", false)].map { id, group, always in
            ["id": id, "title": id.capitalized, "about": "Invented.", "group": group, "on": true, "comes": "when-it-fits", "mayAlways": always, "offAtFirst": false, "whyOff": NSNull(), "learned": NSNull(), "silent": false]
        }
        let still: [String: Any] = ["path": "/dev/null/still.jpg", "width": 720, "height": 1280, "atSec": 4.5, "marks": [Any]()]
        let (shell, backend) = try await openShell(more: ["effects.list": ["effects": rows], "effects.fit": ["fits": 2, "of": 3, "unknown": 1], "proposal.still": still])
        await shell.looks.effects.reload()
        let seen = shell.looks.seen, all = try XCTUnwrap(shell.looks.effects.rows.value), card = try XCTUnwrap(shell.order.first)
        XCTAssertEqual(all.map(\.choices), [[.never, .fits, .always], [.never, .fits]], "always only where the service allows it")
        seen.look(at: all[0], on: card)
        try await until("the picture") { seen.picture == .shown(path: "/dev/null/still.jpg", atSec: 4.5) }
        try await until("the number") { seen.fit != nil }
        XCTAssertEqual(seen.fit.map(EffectSeen.says), "Fits 2 of your 3 clips. 1 is not read yet.")
        let other = try XCTUnwrap(shell.order.first { $0.id != card.id }), added = backend.calls.count { $0 == "effect.add" }
        seen.look(at: all[0], on: other)
        XCTAssertNil(seen.second, "the second of the clip before is not the one of this clip")
        shell.put(effect: "behind", into: other.id)
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(backend.calls.count { $0 == "effect.add" }, added, "nothing goes in before its picture is there")
        seen.look(at: all[0], on: card)
        try await until("the picture again") { seen.second == 4.5 }
        XCTAssertEqual(shell.player.second, 0)
        shell.put(effect: "behind", into: card.id)
        try await until("the effect") { backend.asked["effect.add"] != nil }
        XCTAssertEqual(backend.asked["effect.add"]?["atSec"] as? Double, 4.5, "it goes in at the second that the picture shows")
        XCTAssertNil(seen.refusal)
        backend.failures["proposal.still"] = ClipsFailure(sentence: "“Behind” cannot stand there: this clip has no words")
        seen.again()
        try await until("the reason") { seen.refusal == "“Behind” cannot stand there: this clip has no words" }
        let asked = backend.calls.count { $0 == "proposal.still" }
        seen.look(at: all[1], on: card)
        XCTAssertEqual(seen.picture, .none, "a sound has nothing to see")
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(backend.calls.count { $0 == "proposal.still" }, asked)
        for (fits, of, unknown, words) in [(0, 0, 0, "You have no clips yet."), (0, 0, 4, "The app has not looked at your clips yet."), (3, 3, 0, "Fits all of your 3 clips."), (0, 8, 2, "Fits none of your 8 clips. 2 are not read yet."), (1, 1, 0, "Fits your one clip.")] {
            XCTAssertEqual(EffectSeen.says(.init(fits: fits, of: of, unknown: unknown)), words)
        }
    }

    /// An example over the finished poster could not be read: his captions and his hook were under it.
    func testTheExamplesStandOnAClipWithoutItsCaptions() async throws {
        let (shell, backend) = try await openShell(more: ["proposal.still": ["path": "/dev/null/bare.jpg", "marks": [Any]()]])
        let bare = shell.looks.bare, card = try XCTUnwrap(shell.order.first)
        bare.ask(card.id)
        bare.ask(card.id)
        try await until("the picture") { backend.calls.contains("proposal.still") }
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertEqual(backend.calls.count { $0 == "proposal.still" }, 1, "each clip is drawn once")
        func effect(_ id: String) throws -> ClipsEffect {
            let raw: [String: Any] = ["id": id, "title": id, "about": "Invented.", "group": "words", "on": true, "comes": "when-it-fits", "mayAlways": false, "offAtFirst": false, "whyOff": NSNull(), "learned": NSNull(), "silent": false]
            return try JSONDecoder().decode(ClipsEffect.self, from: JSONSerialization.data(withJSONObject: raw))
        }
        XCTAssertTrue(EffectPicture.needsClip(try effect("said-before"), card))
        XCTAssertFalse(EffectPicture.needsClip(try effect("emote-rain"), card), "a colour stands behind it")
    }

    /// Looks began with an effect that the clip cannot show, and a large hand was the first thing on the page.
    func testThePageOfTheLooksBeginsWithAnEffectThatTheClipCanShow() async throws {
        let rows: [[String: Any]] = ["one", "two", "three"].map { ["id": $0, "title": $0, "about": "Invented.", "group": "words", "on": $0 != "two", "comes": "when-it-fits", "mayAlways": false, "offAtFirst": false, "whyOff": NSNull(), "learned": NSNull(), "silent": false] }
        let start: [String: Any] = ["effect": "one", "params": [Any](), "all": [String: Any](), "streamer": [String: Any]()]
        let (shell, backend) = try await openShell(more: ["effects.list": ["effects": rows], "effect.defaults": start, "proposal.still": ["path": "/dev/null/still.jpg", "marks": [Any]()]])
        let looks = shell.looks, card = try XCTUnwrap(shell.order.first)
        backend.failures["proposal.still"] = ClipsFailure(sentence: "“one” cannot stand there")
        looks.tab = .effects
        await looks.read()
        XCTAssertEqual(looks.chosen, "one")
        looks.seen.look(at: looks.effect, on: card)
        try await until("the next one") { looks.chosen == "three" }
        // A service that explains the clip says it at once.
        let (told, _) = try await openShell(more: ["effects.list": ["effects": rows], "effect.defaults": start, "clip.explain": ["effects": rows.map { ["effect": $0["id"] ?? "", "came": false, "notByHand": $0["id"] as? String == "three" ? NSNull() : "no words"] as [String: Any] }]])
        told.looks.tab = .effects
        await told.looks.read()
        XCTAssertEqual(told.looks.chosen, "one")
        await told.looks.explain("laugh")
        XCTAssertEqual(told.looks.chosen, "three")
        told.looks.choose("one")
        await told.looks.explain("shout")
        XCTAssertEqual(told.looks.chosen, "one", "what a person chose stays")

        backend.failures["proposal.still"] = nil
        looks.seen.look(at: looks.effect, on: card)
        try await until("its picture") { if case .shown = looks.seen.picture { true } else { false } }
        backend.failures["proposal.still"] = ClipsFailure(sentence: "“one” cannot stand there")
        looks.choose("one")
        looks.seen.look(at: looks.effect, on: card)
        try await until("the reason") { if case .refused = looks.seen.picture { true } else { false } }
        XCTAssertEqual(looks.chosen, "one", "a person asked for this one, so it stays and says why")
    }

    /// "Change" did nothing on a clip whose making was stopped, and no key of the stage said why (function check 3).
    func testAStoppedClipSaysHowItGoesOn() async throws {
        var stopped = ClipsShellTests.card("half")
        (stopped["ready"], stopped["step"]) = (false, "It was stopped before it got its effects.")
        let (shell, backend) = try await openShell([ClipsShellTests.card("a"), stopped])
        shell.go(.clips)
        try await until("the wall") { shell.clips.value != nil && shell.chosen != nil }
        shell.choose("half", plays: false)
        let card = try XCTUnwrap(shell.onStage)
        XCTAssertTrue(try words(UnmadeKeys(shell: shell, card: card), width: 460).contains("Make it ready"))
        shell.decideChosen(.kept)
        XCTAssertEqual(shell.work.notice?.text, "This clip is not ready yet, so it cannot be kept. It was stopped before it got its effects.")
        shell.finish(card)
        try await until("the preparation") { backend.calls.contains("prepare.start") }
        shell.open(clip: "half")
        XCTAssertEqual(shell.inner, .clip("half"))
    }

    /// A video that is let go anywhere over the window becomes a clip, and anything else is refused with its name.
    func testAVideoIsDroppedAnywhereAndATextIsNot() async throws {
        let job: [String: Any] = ["id": "add-1", "kind": "clip.add", "label": "Adding holiday.mp4", "state": "queued", "target": ["url": "/invented/holiday.mp4"]]
        let (shell, backend) = try await openShell(more: ["clip.add": ["job": job]])
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 300), styleMask: [.titled], backing: .buffered, defer: true)
        let target = MovieDrop.Target(frame: NSRect(x: 0, y: 0, width: 400, height: 300))
        window.contentView?.addSubview(target)
        XCTAssertNil(target.hitTest(NSPoint(x: 100, y: 100)), "every click goes through it")
        XCTAssertTrue(target.registeredDraggedTypes.contains(.fileURL))
        shell.drop([URL(fileURLWithPath: "/invented/notes.txt")])
        XCTAssertEqual(shell.work.notice?.text, "“notes.txt” is not a video.")
        XCTAssertFalse(backend.calls.contains("clip.add"))
        shell.drop([URL(fileURLWithPath: "/invented/holiday.mp4"), URL(fileURLWithPath: "/invented/notes.txt")])
        try await until("the sentence") { shell.work.notice?.text.hasPrefix("“holiday.mp4” becomes a clip. One file is not a video and stays out.") == true }
        XCTAssertEqual(backend.calls.count { $0 == "clip.add" }, 1)
        let sent = try JSONSerialization.jsonObject(with: JSONEncoder().encode(ClipsAPI.AddClip.Params(path: "/invented/holiday.mp4", streamer: nil))) as? [String: String]
        XCTAssertEqual(sent, ["path": "/invented/holiday.mp4"], "the service refuses a file beside an address")
    }

    /// One file that the service refuses does not stop the ones after it, and the sentence says which of them it was.
    func testADropGoesOnAfterAFileThatIsRefused() async throws {
        let fixtures = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../../src/clips/lib/service/areas/compilation/fixture.json").standardizedFileURL
        let videos = try VideosFake(file: fixtures)
        videos.failures["clip.add"] = ClipsFailure(sentence: "The disk is full.")
        let shell = ShellModel(work: ClipsWindowModel(backend: videos, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults))
        shell.drop([URL(fileURLWithPath: "/invented/one.mp4"), URL(fileURLWithPath: "/invented/two.mp4")])
        try await until("the sentence") { shell.work.notice != nil }
        XCTAssertEqual(videos.named("clip.add").count, 2)
        XCTAssertEqual(shell.work.notice?.text, "“one.mp4” was not added: The disk is full. “two.mp4” was not added: The disk is full.")
        XCTAssertEqual(shell.work.notice?.isError, true)
    }

    /// "Who does what" and "Disk" on the invented answers of the service.
    func testMoneyIsNeverChosenByOneClick() async throws {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../../src/clips/lib/service/areas/settings/fixture.json").standardizedFileURL
        let (shell, backend) = try await openShell()
        backend.pages?.add(try PagesFixture(file: file))
        let model = WhoModel(backend: shell.backend)
        await model.read()
        let who = try XCTUnwrap(model.who.value)
        for row in who.rows { XCTAssertNotNil(WhoSettings.words[row.job], "\(row.job) has its words") }
        XCTAssertEqual(who.rows.filter(\.isOpen).map(\.job), ["titles", "voice", "pictures"], "one choice is no menu")
        let paid = try XCTUnwrap(who.rows.flatMap(\.choices).first { $0.costs == .money })
        model.choose(paid, for: "voice")
        XCTAssertEqual(model.asked?.choice, paid)
        XCTAssertFalse(backend.calls.contains("who.set"), "a click asks and sends nothing")
        model.confirm()
        try await until("the choice") { backend.calls.contains("who.set") }
        let nobody = try JSONSerialization.jsonObject(with: JSONEncoder().encode(ClipsAPI.WhoSet.Params(job: "pictures", choice: nil))) as? [String: Any]
        XCTAssertTrue(nobody?["choice"] is NSNull)
        XCTAssertNil(nobody?["confirmed"])
        for (typed, amount) in [("5", 5.0), ("$2.50", 2.5), ("2,5", 2.5), ("0", 0)] { XCTAssertEqual(WhoModel.dollars(typed), amount, typed) }
        XCTAssertEqual([0, 5, 2.5].map(WhoModel.said), ["$0", "$5", "$2.50"])
        for typed in ["", "five", "-1", "1e9", "1001", "5 5"] { XCTAssertNil(WhoModel.dollars(typed), typed) }
        let disk = try await shell.backend.call(ClipsAPI.DiskGet.self, .init())
        XCTAssertEqual(ClipsDisk.size(disk.streamers[0].bytes), "4.5 GB")
        XCTAssertEqual(ClipsDisk.size(212e9), "212 GB", "a large number has no digit after the point")
        func says(_ on: Bool, _ count: Int) -> String { ClipsDisk.OldMovies(on: on, count: count, bytes: 1.8e9, dropDays: 7, outDays: 14).says }
        XCTAssertTrue(says(false, 12).hasSuffix("12 movies would go now and free 1.8 GB."), says(false, 12))
        XCTAssertTrue(says(true, 12).hasSuffix("12 movies go in the next run and free 1.8 GB."), says(true, 12))
        XCTAssertTrue(says(true, 1).hasSuffix("1 movie goes in the next run and frees 1.8 GB."), says(true, 1))
    }

    func testOneIsNotCalledPeaks() {
        let line = RecordingLine(title: "KEKW", picture: nil, reason: .laugh, groups: [], says: "peaks in the chat")
        XCTAssertEqual(line.counted(1), "1 peak in the chat")
        XCTAssertEqual(line.counted(4), "4 peaks in the chat")
        XCTAssertEqual(RecordingLine(title: "", picture: nil, reason: .laugh, groups: [], says: "people laughed at once").counted(1), "1 person laughed at once")
    }
}
