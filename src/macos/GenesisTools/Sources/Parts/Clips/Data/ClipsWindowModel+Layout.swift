import Foundation

// The chooser of the layouts. A scene is a stretch in which the streamer's picture is arranged in one way; most clips
// have one. Every choice is a change of the clip like any other: at once, with a name, and ⌘Z takes it back.
extension ClipsWindowModel {
    var scenes: [ClipsScene] { clip.value?.spans ?? [] }
    var canChooseLayouts: Bool { !scenes.isEmpty }

    var layoutInClip: ClipsProposal? { clip.value?.proposals.first(where: \.isLayoutInClip) }

    /// The scene that the chooser looks at.
    var scene: ClipsScene? { scenes.first { $0.holds(layout.second) } ?? scenes.last }

    /// The layout of the scene, with what a hand moves now.
    var layoutShown: ClipsLayout? {
        guard let scene, let base = layout.layouts.first(where: { $0.id == layout.hand.layout ?? scene.layout }) else { return nil }
        return follow(base)
    }

    /// What the result shows: a layout that still waits for its frame has no picture, so the one of now stays.
    var layoutResult: ClipsLayout? {
        guard let shown = layoutShown, shown.parts.isEmpty else { return layoutShown }
        return layout.layouts.first { $0.id == scene?.layout }
    }

    /// Any layout with the boxes that a hand moves now, so that every small picture moves with it.
    func follow(_ base: ClipsLayout) -> ClipsLayout {
        let isShown = base.id == layout.hand.layout ?? scene?.layout
        return base.following(boxes: layout.hand.boxes, values: isShown ? layout.hand.values : [:], in: scene?.boxes ?? [:], source: sourceShape, canvas: Double(stageShape))
    }

    /// Width over height of the streamer's picture.
    var sourceShape: Double { layout.frame.map { Double($0.width) / Double(max(1, $0.height)) } ?? 16.0 / 9 }

    /// Where a part stands in the source, or where the hand has it.
    func box(_ part: String) -> ClipsBox? { layout.hand.boxes[part] ?? scene?.box(part) }

    // MARK: The stream on the desk

    /// The streamer's picture stands beside the clip while a clip is open: its frame at this second, and the parts of it that the
    /// clip shows there.
    func openStream() {
        guard let detail = clip.value else { return }
        if layout.isOpen, layout.shows(detail) { layout.follow(scenes) } else { layout.open(detail, scenes: scenes, at: player.second) }
        readLayouts()
    }

    /// The second on screen changed. A new scene has other frames.
    func followStream(_ second: Double) {
        guard layout.isOpen, abs(layout.second - second) > 0.01 else { return }
        let before = scene?.id
        layout.show(second)
        guard scene?.id != before else { return }
        layout.release()
        readLayouts()
    }

    /// The parts of the stream that the clip shows at this second, from the top of the clip to its foot.
    var streamParts: [String] {
        if let layout = layoutShown { return layout.needs }
        guard let scene else { return [] }
        let known = ["camera-full": ["camera"], "camera-wide": ["camera"], "game-full": ["game"], "whole": [], "two-people": ["camera-person", "camera-person-2"], "speaker": ["camera-person", "camera-person-2"],
                     "two-cameras": ["camera", "camera-2"], "two-games": ["game", "game-2"], "detail": ["detail"]][scene.layout] ?? ["camera", "game"]
        return known.filter { scene.box($0) != nil }
    }

    /// The frame that a person took on the stream, or the one that his layout has.
    var chosenPart: String? {
        guard let element, element.kind == ClipsKind.part else { return nil }
        return streamParts.contains(element.id) ? element.id : streamParts.first
    }

    // MARK: Open and close

    /// The layouts were chosen scene by scene on the page of all layouts, so none of the three pictures is the clip.
    var isLayoutByHand: Bool { look.map { $0.layout.value == nil } ?? false }

    /// The layout of the clip by the name that its picture or its row in the list has.
    var layoutName: String {
        if let value = look?.layout.value { return look?.layout.options.first { $0.id == (value == "moving" ? "steady" : value) }?.title ?? ClipsWords.layout(value) }
        let layouts = Set((clip.value?.spans ?? []).map(\.layout))
        return layouts.count > 1 ? "\(layouts.count) different ones" : layouts.first.map(ClipsWords.layout) ?? "by hand"
    }

    func openLayouts(at second: Double? = nil) {
        guard let detail = clip.value else { return }
        guard let first = scenes.first else {
            guard !detail.facts.scanned else { return }
            // Where he is in the picture is not known yet, so the window looks for him and opens the page after it.
            afterScan[detail.clip.id] = .layouts(at: second ?? player.second)
            look(at: detail.clip.id)
            notice = isHeld ? Notice(text: "You stopped all work. The app has to look for his face first, then all layouts show.", link: .goOn, stays: true)
                : Notice(text: "Looks for his face first, about a minute. Then all layouts show.", stays: true)
            return
        }
        leaveSource()
        tool = .layout
        let at = second ?? player.second
        look(at: scenes.contains { $0.holds(at) } ? at : first.atSec)
        readLayouts()
    }

    /// Every layout for the scene of now, while a person chooses one. Else nobody looks at them, and the service rests.
    func readLayouts() {
        guard layout.isOpen, let detail = clip.value, let scene else { return }
        // The first page of a clip in a video has them, too: the few looks of an upright clip mean nothing there.
        guard tool == .layout || shape != nil && tool == .clip else { return layout.forget(unless: scenes) }
        layout.readMoments(scenes)
        layout.read(detail.clip.id, scene.id, of: scenes)
    }

    /// Another moment of the clip, perhaps of another scene.
    func look(at second: Double) {
        layout.release()
        show(second)
        followStream(second)
    }

    // MARK: Changes

    private func set(_ name: String, _ change: @escaping (_ clip: String, _ scene: String) -> ClipsAPI.SetLayout.Params) {
        guard let scene else { return }
        let sent = layout.hand
        let call: (String, Bool?) async throws -> ClipsAPI.EditAnswer = { [backend] id, replace in
            var asked = change(id, scene.id)
            asked.replace = replace
            return try await backend.call(ClipsAPI.SetLayout.self, asked)
        }
        self.change(name, then: { [weak self] in
            await self?.layout.reading?.value
            self?.layout.release(sent)
        }, over: { try await call($0, true) }) { try await call($0, nil) }
    }

    func choose(layout next: ClipsLayout) {
        guard let scene, next.id != scene.layout || layout.hand.layout != nil || layout.takesAll || clip.value?.isLayoutIdea == true else { return }
        guard next.blocked == nil else { return draw(for: next) }
        layout.release()
        let isAll = layout.takesAll && scenes.count > 1
        if var shown = clip.value {
            // The tile answers in the same frame.
            for index in shown.spans?.indices ?? 0..<0 where isAll || shown.spans?[index].id == scene.id { shown.spans?[index].layout = next.id }
            clip = .loaded(shown)
        }
        set("Layout: \(next.title)") { .init(clipId: $0, span: isAll ? ClipsAPI.SetLayout.all : $1, layout: next.id) }
    }

    /// A layout that misses a part: a frame to pull over that part, and the layout comes when the hand lets go.
    private func draw(for next: ClipsLayout) {
        layout.release()
        guard let missing = next.needs.first(where: { box($0) == nil }) else { return notice = Notice(text: next.blocked ?? "") }
        layout.want(next.id)
        layout.hold(missing, ClipsBox(x: 0.36, y: 0.32, width: 0.28, height: 0.36))
    }

    func settle(box part: String) {
        guard let now = layout.hand.boxes[part] else { return }
        let old = scene?.box(part), wanted = layout.hand.layout, title = ClipsPart.title(part)
        guard old != now else { return layout.release() }
        let grown = old.map { now.width * now.height - $0.width * $0.height } ?? 0
        let name = old == nil ? "Draw the \(title)" : abs(grown) > 0.001 ? "\(title) \(grown > 0 ? "Wider" : "Closer")"
            : "\(title) \(Self.direction(now.x - (old?.x ?? 0), now.y - (old?.y ?? 0)))"
        set(name) { .init(clipId: $0, span: $1, layout: wanted, boxes: [part: now]) }
    }

    /// Back to the box that was found, or away: the part is not in the picture here.
    func set(_ part: String, to box: ClipsBox?) {
        set(box == nil ? "No \(ClipsPart.title(part)) Here" : "\(ClipsPart.title(part)) as Found") { .init(clipId: $0, span: $1, boxes: [part: box]) }
    }

    /// The sides of the box go to the nearest clear edges of the picture.
    func snap(_ part: String) {
        guard let detail = clip.value, let scene, let box = box(part) else { return }
        Task {
            do {
                let answer = try await backend.call(ClipsAPI.SnapBox.self, .init(clipId: detail.clip.id, span: scene.id, box: box))
                guard self.scene?.id == scene.id else { return }
                guard answer.found else { return notice = Notice(text: "No clear border stands near this frame.") }
                guard answer.box != box else { return notice = Notice(text: "The frame stands on the border already.") }
                layout.hold(part, answer.box)
                settle(box: part)
            } catch {
                fail(error, "layout.snap")
            }
        }
    }

    func handle(_ param: ClipsParam, of layout: ClipsLayout) -> ParamHandle {
        ParamHandle(param: param, value: layout.value(param.id) ?? param.default,
                    move: { [weak self] in self?.layout.hold([param.id: $0]) },
                    settle: { [weak self] value in
                        guard let self else { return }
                        self.layout.hold([param.id: value])
                        self.settle(param, value)
                    })
    }

    func settle(_ param: ClipsParam, _ value: ClipsValue) {
        let words = value.number.map(param.words) ?? value.flag.map { $0 ? "On" : "Off" } ?? "Moved"
        set("\(param.label) \(words)") { .init(clipId: $0, span: $1, values: [param.id: value]) }
    }

    /// A hand on the picture itself changed the parts of this scene.
    func settle(_ name: String, values: [String: ClipsValue]? = nil, boxes: [String: ClipsBox]? = nil) {
        layout.hold(values ?? [:])
        set(name) { .init(clipId: $0, span: $1, boxes: boxes, values: values) }
    }

    func resetLayout() { change("Reset the Layout", then: release) { [backend, scene] id in try await backend.call(ClipsAPI.ResetLayout.self, .init(clipId: id, span: scene?.id ?? ClipsAPI.SetLayout.all)) } }

    private func release() async {
        await layout.reading?.value
        layout.release()
    }

    // MARK: Where a scene starts

    /// A border was dragged on the timeline.
    func move(border id: String, to second: Double) {
        change("Move the Change of the Scene") { [backend] clip in
            try await backend.call(ClipsAPI.SetLayout.self, .init(clipId: clip, span: id, fromSec: second))
        }
    }

    /// The scene changes at this second, or it goes on.
    func setBorder(at second: Double, there: Bool) {
        change(there ? "New Scene at \(ClipsTime.fine(second))" : "Join the Scenes", then: release) { [backend] id in
            try await backend.call(ClipsAPI.SetBorder.self, .init(clipId: id, atSec: second, there: there))
        }
    }

    /// A person has looked: the camera stands where the finder has it.
    func confirm(_ scene: ClipsScene) {
        change("The Camera Stands Here", then: release) { [backend] id in
            try await backend.call(ClipsAPI.SetLayout.self, .init(clipId: id, span: scene.id, boxes: ["camera": scene.box("camera")]))
        }
    }

    // MARK: The next clips

    /// New clips of this streamer start as this one stands now. A change here is a change of this clip alone until he says so:
    /// Undo takes back what he did to a clip and never what is remembered for the next ones.
    var areScenesKept: Bool { keptScenes == scenes || scenes.allSatisfy { $0.known != nil && $0.by != .hand } }

    /// Every stretch of this clip becomes a picture that is known: a new clip that is arranged like one of them starts with
    /// its frames and its layout.
    func useLayoutForAll(_ on: Bool) {
        guard let detail = clip.value, let streamer = detail.clip.streamer else { return }
        let id = detail.clip.id
        Task {
            do {
                for scene in scenes where on ? scene.known == nil || scene.by == .hand : scene.known != nil {
                    if on {
                        _ = try await backend.call(ClipsAPI.SetLayout.self, .init(clipId: id, span: scene.id, remember: true))
                    } else if let known = scene.known {
                        _ = try await backend.call(ClipsAPI.KnownScenes.self, .init(streamer: streamer, forget: known.id))
                    }
                }
                await refreshClip(id)
                keptScenes = on ? scenes : nil
                if on {
                    notice = Notice(text: "New clips of \(streamerName(streamer)) start like this when his picture is arranged like here.")
                }
            } catch {
                fail(error, "layout.scenes")
                await refreshClip(id)
            }
        }
    }

}
