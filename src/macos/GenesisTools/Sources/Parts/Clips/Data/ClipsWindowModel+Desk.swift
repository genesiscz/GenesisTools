import Foundation

// The live edit of the open clip. The recorder part draws it and changes it with the shared tools; the clips service changes it
// with the tools of a clip. Both write one file: the desk writes before the service does, and reads what the service wrote.
extension ClipsWindowModel {
    /// The kinds that the live picture has grips for.
    static let deskKinds: Set<String> = ["text", ClipsKind.note, "zoom", "layer", "shape", "redaction", ClipsKind.colour]

    /// The live picture is in front. An idea that is not in the clip yet is no part of the edit, so the service draws that one,
    /// and the wide source has a player of its own.
    var isLive: Bool { player.desk != nil }

    func openDesk(_ detail: ClipsDetail, turn: Int) {
        guard let open = EditorParts.openDesk else { return }
        isDeskComing = true
        Task { [weak self] in
            defer { if let self, self.isStill(turn) { self.isDeskComing = false } }
            do {
                let desk = try await open(detail.shape?.edit ?? detail.clip.movie)
                guard let self, self.isStill(turn) else { return desk.close() }
                desk.onChange = { [weak self] name in self?.deskChanged(name) }
                desk.onWords = { [weak self] fix in self?.correct(fix) }
                desk.copyPanel = { [weak self] ref, close in self.flatMap { model in model.item(ref.id).map { model.copyPanel(for: $0, close: close) } } }
                desk.onClick = { [weak self] point, size in self?.click(at: point, in: size) ?? false }
                // What was chosen while the edit was read is chosen there, too.
                if let element = self.element, Self.deskKinds.contains(element.kind) { desk.chosen = element }
                self.desk = desk
                self.tellWords()
                self.toolTable = ClipTools.table(self, shared: desk.tools)
                // The still of the service stands there until the live picture is drawn.
                for _ in 0..<200 where !desk.isDrawn && self.isStill(turn) { try? await Task.sleep(for: .milliseconds(30)) }
                if self.isStill(turn) { self.chooseStage() }
            } catch {
                if let self, self.isStill(turn) {
                    self.isDeskComing = false
                    // No tool of the desk before stands for one that never comes.
                    self.toolTable = ClipTools.table(self, shared: [])
                    self.askPreview()
                }
                HubPerf.log("clips: the live edit did not open: \(error.localizedDescription)")
            }
        }
    }

    func closeDesk() {
        guard let desk else { return }
        let waiting = ClipTools.waiting(self)
        player.put(desk: nil)
        desk.close()
        self.desk = nil
        isDeskComing = false
        toolTable = ClipTools.table(self, shared: waiting)
    }

    /// Which picture is in front: the live edit, or one that the service or the site gives.
    func chooseStage() {
        // In another shape an idea is a still over the live picture: the service has a movie of the upright clip alone.
        edit.look(at: shape != nil && isIdea ? proposal.map(reference) : nil, second: proposal?.seenAtSec ?? player.second)
        player.put(desk: preview.picture == .source || isPointing || shape == nil && isIdea || desk?.isDrawn == false ? nil : desk)
    }

    private var isIdea: Bool { proposal.map { !isIn($0) || variant(of: $0) != $0.variant } ?? false }

    /// A rendered preview is only for what the live picture cannot show.
    func askPreview(plays: Bool = false, after rest: Duration = .milliseconds(200)) {
        guard clipID != nil else { return }
        if isLive {
            if plays { player.play() }
            return
        }
        // The service renders the upright clip, and that is not what stands here.
        guard shape == nil else { return }
        // A rendered movie of the whole clip would be done long after the live one is there.
        guard !isDeskComing && desk == nil || isIdea else { return }
        // Only an idea has a "Without": an effect that is in the clip is part of the edit as it is.
        preview.compares = isIdea
        preview.ask(for: proposal.map(reference), plays: plays, after: rest)
    }

    /// The service has written the edit. The still lies over the live picture until the desk has read it, too.
    func deskReads() {
        guard let desk else { return }
        Task { [weak self] in
            do { try await desk.readAgain() } catch {
                // The still shows the edit as it is, so it stays.
                return HubPerf.log("clips: the live edit could not read the change: \(error)")
            }
            self?.edit.movieIsThere()
        }
    }

    /// A shared tool changed the edit: one more step of this clip, and its effects are read again.
    private func deskChanged(_ name: String) {
        guard let id = clipID else { return }
        HubMainBusy.measure("clips.edit.desk")
        steps.append(.edit(clip: id, name: name))
        undone = []
        let before = changing, desk = desk
        changing = Task { [weak self, backend] in
            await before?.value
            await desk?.saved()
            // The step gets its name in the clip, so that ⌘Z still says it when the clip is opened again. In another shape a cut
            // goes into the clip itself.
            let answer = try? await backend.call(ClipsAPI.Settle.self, .init(clipId: id, name: name))
            guard let self, self.clipID == id else { return }
            guard let detail = answer?.detail else { return await self.refreshClip(id) }
            self.took(detail)
            await self.readWords(id)
            if self.shape != nil { self.deskReads() }
        }
    }

    /// Something was taken or let go on the live picture or on a page of a shared tool.
    func follow(desk next: ItemRef?) {
        guard let next else {
            if let element, Self.deskKinds.contains(element.kind) { self.element = nil }
            return
        }
        guard element?.id != next.id else { return }
        guard let item = item(next.id) else {
            // It was added a moment ago, and the list of the elements is still on its way.
            element = next
            if let owner = toolTable.tool(owning: next.kind) { tool = owner.id }
            return
        }
        choose(item.ref)
    }

    /// A click on the clip that hit nothing with a frame of its own: it takes the part of the stream that shows there.
    func press(x: Double, y: Double) {
        let point = ClipsPoint(x: x, y: y), second = player.second
        func holds(_ box: ClipsBox) -> Bool { box.x <= point.x && point.x <= box.x + box.width && box.y <= point.y && point.y <= box.y + box.height }
        // What has a frame takes the click itself.
        if marks.contains(where: { holds($0.box) }) { return }
        if let line = captionItems.first(where: { $0.holds(second) && $0.box.map(holds) == true }) { return choose(line.ref) }
        if !player.isPlaying, !things(at: CGPoint(x: x, y: y)).isEmpty { return }
        guard let part = partAt(point) else { return player.toggle() }
        choose(ItemRef(kind: ClipsKind.part, id: part))
    }

    private func partAt(_ point: ClipsPoint) -> String? {
        guard let cut = stripCuts.last(where: { $0.from <= player.second }) ?? stripCuts.first, let index = cut.parts.firstIndex(where: { $0.place.contains(CGPoint(x: point.x, y: point.y)) }) else { return nil }
        let parts = streamParts
        guard cut.parts.count > 1, parts.count > 1 else { return parts.first }
        // The small pictures know the places from the top down, and the layout names its parts from the camera on.
        let source = cut.parts[index].source
        return parts.min { a, b in Self.distance(box(a), source) < Self.distance(box(b), source) }
    }

    private static func distance(_ box: ClipsBox?, _ rect: CGRect) -> Double { box.map { abs($0.x - rect.minX) + abs($0.y - rect.minY) + abs($0.width - rect.width) + abs($0.height - rect.height) } ?? 9 }
}
