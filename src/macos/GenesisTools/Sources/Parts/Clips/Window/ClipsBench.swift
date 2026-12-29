import AppKit
import SwiftUI

// GenesisTools --clips --bench <out.json> [--only open,pages,…] [--width <pt>] [--height <pt>] [--clip <id>]
//   Opens the real window off screen (alpha 0, never active, no sound) on the real service and the home that
//   GENESIS_TOOLS_HOME names, does what a person does, writes what each act costs the main thread, and exits. It works on
//   a scratch copy of the settings. A scenario that edits a clip takes its changes back with ⌘Z at its end.
//   Scenarios: open, pages, clips, tools, elements, idle, play, scrub, hover, point, drag, slider, zoom, type, undo,
//   lists, resize.
//   An accessibility client is on, as the owner's Mac always has one; GENESIS_BENCH_AX=0 leaves it off.

func runClipsBench(_ request: ClipsRequest, to output: String) -> Never {
    MainActor.assumeIsolated {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        Task {
            let bench = ClipsBench(request, output: output)
            await bench.run()
        }
        app.run()
    }
    exit(0)
}

@MainActor
private final class ClipsBench {
    private let request: ClipsRequest
    private let bench: BenchRun
    private let shell: ShellModel
    private var model: ClipsWindowModel { shell.work }
    private var window: NSWindow?
    /// The clip that the scenarios of the editor work on.
    private var editing: String?

    init(_ request: ClipsRequest, output: String) {
        self.request = request
        bench = BenchRun(output: output, only: request.only)
        // A path as the name: a suite with a new name for each run would stay in ~/Library/Preferences for ever.
        let suite = FileManager.default.temporaryDirectory.appendingPathComponent("clips-bench-\(UUID().uuidString)").path
        let defaults = UserDefaults(suiteName: suite) ?? .standard
        for (key, value) in UserDefaults.standard.dictionaryRepresentation() where ["clips.", "featureSettings.appearance."].contains(where: key.hasPrefix) {
            defaults.set(value, forKey: key)
        }
        defaults.set(false, forKey: ClipsPreferences.playOnSelect.key)
        bench.atEnd = { defaults.removePersistentDomain(forName: suite) }
        let work = ClipsWindowModel(backend: ClipsService(), player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults)
        shell = ShellModel(work: work)
    }

    func run() async {
        await open()
        await pages()
        await clips()
        await tools()
        await elements()
        await idle()
        await play()
        await scrub()
        await hover()
        await point()
        await drag()
        await slider()
        await zoom()
        await type()
        await undo()
        await lists()
        await resize()
        bench.finish()
    }

    // MARK: Helpers

    private func wait(_ seconds: Double, until ready: () -> Bool) async -> Bool {
        let end = Date(timeIntervalSinceNow: seconds)
        while !ready(), Date() < end { try? await Task.sleep(for: .milliseconds(30)) }
        return ready()
    }

    /// The changes of the edit that are on their way have arrived.
    private func rest() async {
        await model.changing?.value
        _ = await wait(10) { !model.edit.isBusy }
    }

    private func isThere(_ id: String) -> Bool {
        model.clip.value?.clip.id == id && model.player.status == .ready && (model.isLive || model.preview.shown != nil || model.edit.picture != nil)
    }

    /// Clips that can be opened, in the order of the wall.
    private func openable() async -> [ClipCard] {
        shell.go(.clips)
        _ = await wait(15) { shell.clips.value != nil }
        return shell.shownClips.filter { $0.ready && $0.gone == nil }
    }

    /// The editor with a clip in it, or false with the reason on the scenario.
    private func openEditor(_ scenario: BenchScenario) async -> Bool {
        if editing == nil {
            var wanted: String?
            if case .clip(let id) = request.place { wanted = id }
            if wanted == nil { wanted = await openable().first?.id }
            editing = wanted
        }
        guard let id = editing else {
            scenario.skip("this home has no clip that can be opened")
            return false
        }
        if shell.inner != .clip(id) || model.clipID != id { shell.open(clip: id) }
        guard await wait(15, until: { isThere(id) }) else {
            scenario.skip("the clip \(id) did not open within 15 s")
            return false
        }
        _ = await wait(5) { !model.items.isEmpty }
        model.player.pause()
        try? await Task.sleep(for: .milliseconds(500))
        return true
    }

    /// The steps of ⌘Z that belong to the open clip.
    private func steps() -> Int {
        model.steps.count { step in
            switch step {
            case .edit(let clip, _), .dropped(let clip, _, _): clip == editing
            }
        }
    }

    /// ⌘Z until the clip is as it was when the scenario began.
    private func restore(to before: Int, _ scenario: BenchScenario) async {
        await rest()
        var tries = 0
        while steps() > before, tries < 40 {
            model.undo()
            await rest()
            tries += 1
        }
        scenario.value("stepsLeftToUndo", Double(max(0, steps() - before)))
    }

    /// A text of a person on the clip; one is added when there is none, and ⌘Z takes it out again.
    private func text() async -> ClipsItem? {
        @MainActor func own() -> ClipsItem? { model.items.first { $0.kind == "text" && $0.by.who != .effect } }
        if own() == nil {
            model.add(.text, named: "Bench text")
            await rest()
            _ = await wait(5) { own() != nil }
        }
        return own()
    }

    // MARK: Scenarios

    /// SwiftUI keeps accessibility nodes from the first read on, so the client is there before the first act.
    private func startClient() {
        if ProcessInfo.processInfo.environment["GENESIS_BENCH_AX"] != "0" {
            bench.note("accessibilityElements", "\(BenchAccessibilityClient.start())")
        }
    }

    private func open() async {
        @MainActor func bringUp() {
            let window = ClipsWindow.makeWindow(shell: shell, size: request.size)
            window.appearance = NSAppearance(named: request.isLight ? .aqua : .darkAqua)
            window.orderInForSnapshot()
            self.window = window
            shell.attention.pretend()
            startClient()
            shell.start()
        }
        await bench.run("open") { scenario in
            await scenario.settle(cap: 30, until: { shell.today.value != nil || shell.today.failure != nil }) { bringUp() }
        }
        if window == nil {
            bringUp()
            _ = await wait(30) { shell.today.value != nil || shell.today.failure != nil }
        }
        _ = await wait(15) { model.overview.value != nil || model.overview.failure != nil }
        // Once more with the page filled, so that the whole tree has been read once.
        startClient()
        if let window { bench.note("window", "\(Int(window.frame.width))x\(Int(window.frame.height))") }
    }

    private func pages() async {
        await bench.run("pages") { scenario in
            var places = Array(ShellModel.Place.fixed.dropFirst())
            if let streamer = shell.streamers.first { places.append(.streamer(streamer.slug)) }
            // Today is what the window opened with, so it comes last and is measured as a change of page too.
            places.append(.today)
            for round in ["cold", "warm"] {
                for place in places {
                    let name = if case .streamer = place { "streamer" } else { place.title }
                    let busy = await scenario.settle(round, cap: 10, until: { place != .clips || shell.clips.value != nil }) { shell.go(place) }
                    scenario.sample("busyMs.\(name)", busy, group: round)
                }
            }
        }
    }

    private func clips() async {
        await bench.run("clips") { scenario in
            let cards = await openable().prefix(8)
            guard !cards.isEmpty else { return scenario.skip("this home has no clip that can be opened") }
            scenario.value("clips", Double(cards.count))
            for card in cards {
                await scenario.settle(named: card.id, cap: 8, until: { isThere(card.id) }) { shell.open(clip: card.id) }
            }
            // The way of a person: back to the wall, and from there into the next clip.
            for card in cards {
                await scenario.settle("back", named: card.id, cap: 3) { shell.close() }
                await scenario.settle("fromWall", named: card.id, cap: 8, until: { isThere(card.id) }) { shell.open(clip: card.id) }
            }
        }
    }

    private func tools() async {
        await bench.run("tools") { scenario in
            guard await openEditor(scenario) else { return }
            let tools = model.toolTable.tools.filter { $0.id != .export && $0.isShown(model.context) }
            scenario.value("tools", Double(tools.count))
            for _ in 0..<2 {
                for tool in tools {
                    await scenario.settle(named: tool.id.rawValue, cap: 3) { model.tool = tool.id }
                }
                await scenario.settle(named: "all", cap: 3) { model.tool = nil }
            }
            model.tool = .clip
        }
    }

    private func elements() async {
        await bench.run("elements") { scenario in
            guard await openEditor(scenario) else { return }
            let items = model.items
            guard !items.isEmpty else { return scenario.skip("the clip has no element") }
            scenario.value("elements", Double(items.count))
            for index in 0..<20 {
                await scenario.settle(named: items[index % items.count].kind, cap: 2) { model.choose(model.ref(of: items[index % items.count])) }
            }
            model.letGo()
            model.tool = .clip
        }
    }

    private func idle() async {
        await bench.run("idle") { scenario in
            guard await openEditor(scenario) else { return }
            try? await Task.sleep(for: .seconds(3))
            await BenchRun.rest(scenario)
        }
    }

    private func play() async {
        await bench.run("play") { scenario in
            guard await openEditor(scenario) else { return }
            model.player.seek(0)
            model.player.play()
            await BenchRun.rest(scenario)
            scenario.value("secondPlayedTo", model.player.second)
            model.player.pause()
        }
    }

    private func scrub() async {
        await bench.run("scrub") { scenario in
            guard await openEditor(scenario), let seconds = model.clip.value?.clip.durationSec else { return }
            for index in 0..<120 {
                await scenario.step(delay: 0.016) { model.player.seek(seconds * Double(index) / 119) }
            }
            model.player.seek(0)
        }
    }

    /// The pointer moved over the timeline with no button held.
    private func hover() async {
        await bench.run("hover") { scenario in
            guard await openEditor(scenario), let window, let plot = BenchRun.views(TimelinePlotView.self, in: window.contentView).first else {
                return scenario.skip("no timeline on screen")
            }
            func event(_ point: CGPoint) -> NSEvent? {
                NSEvent.mouseEvent(with: .mouseMoved, location: plot.convert(point, to: nil), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                   windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 0, pressure: 0)
            }
            let width = plot.bounds.width - TimelineLayout.labels - TimelineLayout.trailing
            for index in 0..<60 {
                // Across the whole plot, and down through its rows and back.
                let at = CGPoint(x: TimelineLayout.labels + width * CGFloat(index) / 59, y: plot.bounds.height * CGFloat(index % 20) / 20)
                guard let move = event(at) else { continue }
                await scenario.step(delay: 0.016) { plot.mouseMoved(with: move) }
            }
            if let out = event(.zero) { plot.mouseExited(with: out) }
        }
    }

    /// The pointer over ten clips of the wall, with the setting on that lets the pointed one play (silently). It goes
    /// through `ShellModel.pointed`, the hook of a measurement: a real pointer is known to its cell alone, so this can
    /// cost more than a hand does when other cells read the hook.
    private func point() async {
        await bench.run("point") { scenario in
            let cards = await openable().prefix(10)
            guard !cards.isEmpty else { return scenario.skip("this home has no clip on the wall") }
            let key = ClipsPreferences.playOnSelect.key
            shell.work.defaults.set(true, forKey: key)
            try? await Task.sleep(for: .seconds(1))
            for card in cards {
                await scenario.step(delay: 0.3) { shell.pointed = card.id }
            }
            shell.pointed = nil
            shell.work.defaults.set(false, forKey: key)
            scenario.value("cells", Double(cards.count))
        }
    }

    private func drag() async {
        await bench.run("drag") { scenario in
            guard await openEditor(scenario) else { return }
            let before = steps()
            await dragOnStage(scenario)
            await rest()
            await dragOnTimeline(scenario)
            await restore(to: before, scenario)
        }
    }

    /// A text on the picture: the calls of `ElementHands` while a hand holds it, and when it lets go.
    private func dragOnStage(_ scenario: BenchScenario) async {
        guard let item = await text() else { return scenario.skip("no text on the picture, and none could be added", group: "stage") }
        let second = item.fromSec + min(1, (item.toSec - item.fromSec) / 2)
        model.player.seek(second)
        model.choose(model.ref(of: item))
        try? await Task.sleep(for: .milliseconds(800))
        let values = await model.values(of: item)
        let x = values?["x"]?.amount ?? 0.5, y = values?["y"]?.amount ?? 0.5
        for index in 1...60 {
            let move = Double(index) / 600
            await scenario.step("stage", delay: 0.016) { model.edit.hold(item.id, ["x": .number(x + move), "y": .number(y - move)], at: second) }
        }
        let before = steps()
        await scenario.settle("stage.release", cap: 6, until: { steps() > before && !model.edit.isBusy }) {
            model.set(item, ["x": .number(x + 0.1), "y": .number(y - 0.1)], named: "Move \(item.id)")
        }
    }

    /// A block of the timeline: real pointer events on the drawn view, so that it goes the way of the hand.
    private func dragOnTimeline(_ scenario: BenchScenario) async {
        model.tool = .clip
        model.letGo()
        try? await Task.sleep(for: .milliseconds(600))
        guard let window, let plot = BenchRun.views(TimelinePlotView.self, in: window.contentView).first, let content = plot.content else {
            return scenario.skip("no timeline on screen", group: "timeline")
        }
        let layout = TimelineLayout(size: plot.bounds.size, content: content)
        let frames = content.bars.filter(\.moves).map { layout.barFrame($0, scale: plot.scale) }.filter { $0.width > 12 }
        guard let frame = frames.first else { return scenario.skip("the timeline has no block that moves", group: "timeline") }
        let start = CGPoint(x: TimelineLayout.labels + frame.midX, y: frame.midY)
        // A block near the right end is pulled to the left.
        let way: CGFloat = frame.midX > (plot.bounds.width - TimelineLayout.labels) / 2 ? -1 : 1
        @MainActor func event(_ kind: NSEvent.EventType, _ by: CGFloat) -> NSEvent? {
            NSEvent.mouseEvent(with: kind, location: plot.convert(CGPoint(x: start.x + by * way, y: start.y), to: nil),
                               // ⌘ lets go of the snapping, so every step really moves the block.
                               modifierFlags: kind == .leftMouseDragged ? .command : [], timestamp: ProcessInfo.processInfo.systemUptime,
                               windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: kind == .leftMouseUp ? 0 : 1)
        }
        if let down = event(.leftMouseDown, 0) { plot.mouseDown(with: down) }
        try? await Task.sleep(for: .milliseconds(500))
        var held = false
        for index in 1...60 {
            guard let drag = event(.leftMouseDragged, CGFloat(index)) else { continue }
            await scenario.step("timeline", delay: 0.016) { plot.mouseDragged(with: drag) }
            held = held || plot.isDragging
        }
        if !held { scenario.skip("the block did not take the pointer", group: "timeline") }
        let before = steps()
        guard let up = event(.leftMouseUp, 60) else { return }
        await scenario.settle("timeline.release", cap: 6, until: { !held || steps() > before && !model.edit.isBusy }) { plot.mouseUp(with: up) }
    }

    private func slider() async {
        await bench.run("slider") { scenario in
            guard await openEditor(scenario) else { return }
            let before = steps()
            await effectSlider(scenario)
            await rest()
            await lookSlider(scenario)
            await restore(to: before, scenario)
        }
    }

    private func effectSlider(_ scenario: BenchScenario) async {
        let found = model.clip.value?.proposals.lazy.compactMap { proposal -> (ClipsProposal, ClipsParam)? in
            guard proposal.state == .accepted, let param = proposal.params?.first(where: { $0.kind == .number }) else { return nil }
            return (proposal, param)
        }.first
        guard let (proposal, param) = found else { return scenario.skip("no effect of the clip has a number", group: "effect") }
        model.choose(ItemRef(kind: ClipsKind.effect, id: proposal.id))
        try? await Task.sleep(for: .milliseconds(800))
        for index in 1...60 {
            let value = param.fitted(param.range.lowerBound + (param.range.upperBound - param.range.lowerBound) * Double(index) / 60)
            await scenario.step("effect", delay: 0.016) { model.move(param, to: .number(value), of: proposal) }
        }
        let before = steps()
        await scenario.settle("effect.release", cap: 6, until: { steps() > before && !model.edit.isBusy }) { model.settle("Bench number") }
    }

    private func lookSlider(_ scenario: BenchScenario) async {
        model.tool = .captions
        model.letGo()
        try? await Task.sleep(for: .milliseconds(1000))
        let shelf = model.captionShelf
        guard await wait(5, until: { shelf.look != nil }), let look = shelf.look, let size = look["type.size"]?.number else {
            return scenario.skip("the clip has no captions with a look", group: "look")
        }
        @MainActor func change(_ value: Double, held: Bool) {
            shelf.change(LookChange(path: "type.size", value: .number(value), look: look.setting("type.size", to: .number(value)), name: "Size", isHeld: held))
        }
        for index in 1...60 {
            await scenario.step("look", delay: 0.016) { change(size * (1 + Double(index) / 200), held: true) }
        }
        let before = steps()
        await scenario.settle("look.release", cap: 8, until: { steps() > before && !model.edit.isBusy }) { change(size * 1.3, held: false) }
    }

    private func zoom() async {
        await bench.run("zoom") { scenario in
            guard await openEditor(scenario), let seconds = model.clip.value?.clip.durationSec else { return }
            model.tool = .clip
            let timeline = model.timeline
            for _ in 0..<10 {
                await scenario.step("in", delay: 0.03) { timeline.zoom(by: 1.3, around: seconds / 2) }
            }
            for _ in 0..<10 {
                await scenario.step("out", delay: 0.03) { timeline.zoom(by: 1 / 1.3, around: seconds / 2) }
            }
            timeline.zoom(by: 8, around: 0)
            timeline.setStart(0)
            for index in 1...30 {
                await scenario.step("scroll", delay: 0.016) { timeline.setStart(seconds * Double(index) / 30) }
            }
            timeline.zoom(by: 0.001, around: 0)
        }
    }

    private func type() async {
        await bench.run("type") { scenario in
            guard await openEditor(scenario), let window else { return }
            let before = steps()
            if let item = await text() {
                model.choose(model.ref(of: item))
                try? await Task.sleep(for: .milliseconds(1200))
                let written = await model.values(of: item)?["text"]?.string
                await type(into: { $0 == written || $0 == item.title }, window, scenario, group: "element")
            } else {
                scenario.skip("no text in the clip", group: "element")
            }
            await rest()
            model.letGo()
            model.tool = .captions
            try? await Task.sleep(for: .milliseconds(1500))
            // A caption line is a field with words in it; the field of "Find" above the lines is empty.
            scenario.value("captionLines", Double(model.captionItems.count))
            await type(into: { !$0.isEmpty }, window, scenario, group: "captionLine")
            try? await Task.sleep(for: .milliseconds(1500))
            await restore(to: before, scenario)
        }
    }

    /// Thirty letters into the first field whose words fit, one per 60 ms, the way keys come from the keyboard.
    private func type(into fits: (String) -> Bool, _ window: NSWindow, _ scenario: BenchScenario, group: String) async {
        let fields = BenchRun.views(NSView.self, in: window.contentView).filter { view in
            if let field = view as? NSTextField { return field.isEditable && !field.isHiddenOrHasHiddenAncestor && fits(field.stringValue) }
            if let text = view as? NSTextView { return text.isEditable && !text.isHiddenOrHasHiddenAncestor && fits(text.string) }
            return false
        }
        guard let field = fields.first, window.makeFirstResponder(field) else {
            let all = BenchRun.views(NSTextField.self, in: window.contentView).count { $0.isEditable }
            return scenario.skip("no field with these words is on screen (\(all) editable fields there)", group: group)
        }
        (window.firstResponder as? NSText)?.moveToEndOfDocument(nil)
        for letter in " abcdefghij klmnopqrs tuvwxyz " {
            await scenario.step(group, delay: 0.06) {
                guard let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                   windowNumber: window.windowNumber, context: nil, characters: String(letter),
                                                   charactersIgnoringModifiers: String(letter), isARepeat: false, keyCode: 0) else { return }
                window.sendEvent(event)
            }
        }
        window.makeFirstResponder(nil)
    }

    private func undo() async {
        await bench.run("undo") { scenario in
            guard await openEditor(scenario) else { return }
            let before = steps()
            guard let item = await text() else { return scenario.skip("no text in the clip, and none could be added") }
            let start = steps()
            let x = await model.values(of: item)?["x"]?.amount ?? 0.5
            for index in 1...10 {
                if let now = model.item(item.id) { model.set(now, ["x": .number(x + Double(index) / 100)], named: "Move \(item.id)") }
                await rest()
            }
            let made = steps() - start
            guard made > 0 else { return scenario.skip("the ten changes made no step to take back") }
            scenario.value("steps", Double(made))
            for _ in 0..<min(10, made) {
                let now = steps()
                await scenario.settle("undo", cap: 6, until: { steps() < now && !model.edit.isBusy }) { model.undo() }
            }
            for _ in 0..<min(10, made) {
                let now = steps()
                await scenario.settle("redo", cap: 6, until: { steps() > now && !model.edit.isBusy }) { model.redo() }
            }
            await restore(to: before, scenario)
        }
    }

    private func lists() async {
        await bench.run("lists") { scenario in
            guard let window else { return }
            @MainActor func sweep(_ name: String) async {
                try? await Task.sleep(for: .milliseconds(1500))
                if await !BenchRun.scroll(scenario, name, in: window) {
                    scenario.skip("nothing to scroll: the list fits the window or is empty", group: name)
                }
            }
            shell.go(.clips)
            await sweep("clips")
            shell.go(.browse)
            await sweep("browse")
            if let recording = model.overview.value?.recordings.first {
                shell.go(.today)
                shell.open(recording: recording.id)
                await sweep("recording")
            } else {
                scenario.skip("this home has no recording", group: "recording")
            }
            shell.go(.compilations)
            _ = await wait(8) { shell.compilations.list.value != nil }
            if let video = shell.compilations.list.value?.compilations.first {
                shell.compilations.open(video.id)
                await sweep("fullVideo")
            } else {
                scenario.skip("this home has no full video", group: "fullVideo")
            }
            shell.go(.studio)
            await sweep("studio")
        }
    }

    private func resize() async {
        await bench.run("resize") { scenario in
            guard let window else { return }
            shell.go(.clips)
            try? await Task.sleep(for: .seconds(1))
            let frame = window.frame, smallest = ClipsWindow.minimumSize.width
            for index in 1...60 {
                let share = CGFloat(index <= 30 ? index : 60 - index) / 30
                await scenario.step(delay: 0.016) {
                    var next = frame
                    next.size.width = frame.width - (frame.width - smallest) * share
                    window.setFrame(next, display: true)
                }
            }
            scenario.value("fromWidth", frame.width)
            scenario.value("toWidth", smallest)
        }
    }
}
