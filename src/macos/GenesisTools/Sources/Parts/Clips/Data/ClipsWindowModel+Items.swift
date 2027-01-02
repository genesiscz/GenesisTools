import Foundation

/// The kinds of a thing that a person can choose in a clip, beside the kinds of the edit's own elements ("text", "zoom" …).
enum ClipsKind {
    static let effect = "effect"
    /// A frame on the streamer's picture: his camera, the game.
    static let part = "part"
    /// A stretch of the clip with one layout.
    static let scene = "scene"
    static let word = "word"
    /// A text whose look is a note.
    static let note = "note"
    /// A rude word, hidden or heard.
    static let rude = "rude"
    /// The place where one piece goes over into the next. It has the id of the piece that starts there.
    static let join = "join"
    /// A stretch of the clip with a colour of its own.
    static let colour = "colour"
    /// What can be chosen although the service does not list it among the elements.
    static let unlisted: Set<String> = [part, scene, word, rude, colour]
}

// One selection for the clip, the stream, the lanes and the pages. A click on any thing chooses it and opens the tool that
// owns it; the tool stays when the playhead moves.
extension ClipsWindowModel {
    var chosen: ItemRef? {
        if let element { return element }
        return selectedProposal.map { ItemRef(kind: ClipsKind.effect, id: $0) }
    }

    func item(_ id: String) -> ClipsItem? { items.first { $0.id == id } }

    /// A note is a text in the look of a note, and it has a tool of its own.
    func ref(of item: ClipsItem) -> ItemRef {
        item.kind == "text" && item.look.map(noteLooks.contains) == true ? ItemRef(kind: ClipsKind.note, id: item.id) : item.ref
    }

    func isChosen(_ item: ClipsItem) -> Bool { element?.id == item.id }

    func tool(of proposal: ClipsProposal) -> EditorToolID {
        if Self.layoutEffects.contains(proposal.effect) { return .layout }
        if Self.warnings.contains(proposal.effect) { return .check }
        if proposal.effect == Self.hiddenWord { return .words }
        return proposal.effect == CaptionStyle.effect ? .captions : proposal.effect == Self.hookEffect ? .text : .effects
    }

    func choose(_ ref: ItemRef?) {
        // An effect is measured where it is picked.
        if ref?.kind != ClipsKind.effect { HubMainBusy.measure("clips.element.choose") }
        guard let ref else { return letGo() }
        switch ref.kind {
        case ClipsKind.effect: pick(proposal: ref.id)
        case ClipsKind.word:
            guard let word = clip.value?.words?.first(where: { String($0.index) == ref.id }) else { return }
            if !player.isPlaying || abs(player.second - word.fromSec) > 1 { show((word.fromSec + word.toSec) / 2) }
            take(ref)
            tool = .words
        case ClipsKind.rude:
            guard let word = rudeWord(ref.id) else { return }
            if !player.isPlaying || abs(player.second - word.fromSec) > 1 { show((word.fromSec + word.toSec) / 2) }
            take(ref)
            tool = .words
        case ClipsKind.part:
            take(ref)
            tool = .layout
        case ClipsKind.scene:
            guard let scene = scenes.first(where: { $0.id == ref.id }) else { return }
            if !scene.holds(player.second) { show(scene.atSec) }
            take(ref)
            tool = .layout
        case ClipsKind.join:
            if let piece = item(ref.id), !player.isPlaying { show(piece.fromSec) }
            take(ref)
            if let owner = toolTable.tool(owning: ref.kind) { tool = owner.id }
        default: choose(element: ref)
        }
    }

    /// An element that an effect made leads to its effect: only there it can be changed without a surprise.
    private func choose(element ref: ItemRef) {
        guard let item = item(ref.id) else { return take(ref) }
        if item.by.who == .effect, let id = item.by.proposal, let owner = clip.value?.proposals.first(where: { $0.id == id }) {
            if Self.layoutEffects.contains(owner.effect) { return choose(ItemRef(kind: ClipsKind.part, id: parts(with: item) ?? "camera")) }
            if item.kind == "caption" {
                if !item.holds(player.second) { show(item.fromSec + 0.05) }
                take(item.ref)
                tool = .captions
                return
            }
            return pick(proposal: id)
        }
        let own = self.ref(of: item)
        // In its first moment a text is still on its way in, and its frame would stand round nothing.
        let whole = item.fromSec + min(["text", "zoom"].contains(item.kind) ? 0.7 : 0.05, (item.toSec - item.fromSec) / 2)
        if !item.holds(player.second) || !player.isPlaying && player.second < whole, item.toSec > item.fromSec { show(whole) }
        take(own)
        if let owner = toolTable.tool(owning: own.kind) { tool = owner.id }
    }

    private func parts(with item: ClipsItem) -> String? {
        item.box.map { $0.y < 0.01 } == true ? layoutShown?.parts.first?.id : layoutShown?.parts.last?.id
    }

    /// It is chosen now, and nothing else is.
    private func take(_ ref: ItemRef) {
        edit.word = nil
        selectedProposal = nil
        // Another text was taken on the timeline while the page showed the hook, and the page stayed there.
        wantsHook = false
        passed = nil
        element = ref
        // The live picture shows its grips for the kinds that a shared tool owns.
        desk?.chosen = Self.deskKinds.contains(ref.kind) ? ref : nil
    }

    /// Nothing is chosen. The tool stays open, as in every editor.
    func letGo() {
        element = nil
        edit.word = nil
        edit.holdsMark = false
        selectedProposal = nil
        selectedAbsent = nil
        (timeline.range, timeline.taken) = (nil, nil)
        desk?.chosen = nil
        askPreview()
    }

    /// Another tool was opened. What another tool owns is not chosen any more.
    func toolChanged() {
        if tool != nil, tool != .layout { layout.release() }
        // The question over the stream makes room for the page that was asked for.
        if showsSource, !isAskingOnStream { leaveSource() }
        guard isClip, let tool else { return }
        if let element, toolTable.tool(owning: element.kind)?.id != tool { self.element = nil }
        if let proposal, self.tool(of: proposal) != tool { selectedProposal = nil }
        if tool != .words, tool != .captions { edit.word = nil }
        if tool != .effects { selectedAbsent = nil }
        // Only words that stand in the clip: an idea on the picture would look like the hook.
        if tool == .text, element == nil, clip.value?.hook != nil, !player.isPlaying, let hook = clip.value?.hook, !(hook.fromSec...hook.toSec).contains(player.second) { show(hookSecond) }
        if tool == .layout { readLayouts() }
        chooseHere()
        if tool == .captions, element == nil, let captions = clip.value?.captions, captions.state == .accepted { selectedProposal = captions.id }
    }

    // MARK: The elements

    /// Its block was dragged on the timeline.
    func move(element id: String, from: Double, to: Double) {
        guard let item = item(id), abs(from - item.fromSec) > 0.01 || abs(to - item.toSec) > 0.01 else { return }
        let length = to - from, before = item.toSec - item.fromSec
        let values: [String: ClipsJSON] = item.kind == "voiceover" ? ["at": .number(from)] : ["from": .number(from), "to": .number(to)]
        set(item, values, named: "\(abs(length - before) < 0.02 ? "Move" : length > before ? "Longer" : "Shorter") \(item.title)")
    }


    func readItems() {
        guard let id = clipID, reachesItems else { return }
        itemsWork?.cancel()
        itemsWork = Task { [weak self, backend] in
            guard let read = try? await backend.call(ClipsAPI.Items.self, .init(clipId: id)), !Task.isCancelled else { return }
            self?.took(read.items, of: id)
        }
    }

    func took(_ next: [ClipsItem], of id: String) {
        guard clipID == id else { return }
        if items != next { items = next }
        if let element, !ClipsKind.unlisted.contains(element.kind), !next.contains(where: { $0.id == element.id }) { self.element = nil }
    }

    func add(_ kind: ClipsAdded, _ values: [String: ClipsJSON] = [:], for seconds: Double? = nil, named name: String) {
        let second = player.second
        player.pause()
        change("Add \(name)") { [weak self, backend] id in
            let answer = try await backend.call(ClipsAPI.AddItem.self, .init(clipId: id, kind: kind, atSec: second, toSec: seconds.map { second + $0 }, values: values))
            if let items = answer.items { self?.took(items, of: id) }
            // At its first second a text is still on its way in, and a person would look at an empty frame.
            if kind == .text, let new = answer.items?.first(where: { $0.id == answer.made }) { self?.show(new.fromSec + min(1, (new.toSec - new.fromSec) / 2)) }
            return answer
        }
    }

    func set(_ item: ClipsItem, _ values: [String: ClipsJSON], named name: String) {
        change(name) { [weak self, backend] id in
            let answer = try await backend.call(ClipsAPI.SetItem.self, .init(clipId: id, id: item.id, values: values))
            if let items = answer.items { self?.took(items, of: id) }
            return answer
        }
    }

    func remove(_ item: ClipsItem) {
        if isChosen(item) { element = nil }
        change("Remove \(item.title)") { [weak self, backend] id in
            let answer = try await backend.call(ClipsAPI.RemoveItem.self, .init(clipId: id, id: item.id))
            if let items = answer.items { self?.took(items, of: id) }
            return answer
        }
    }

    func duplicate(_ item: ClipsItem) {
        change("Copy \(item.title)") { [backend] id in try await backend.call(ClipsAPI.DuplicateItem.self, .init(clipId: id, id: item.id)) }
    }

    /// Its parts become elements of their own. The first of them is chosen, so a person sees at once what he has now.
    func takeApart(_ proposal: ClipsProposal) {
        change("Take \(title(ofEffect: proposal.effect)) Apart", then: { [weak self] in
            guard let self else { return }
            await self.itemsWork?.value
            self.notice = Notice(text: "Its parts are yours now. Each one opens in its own tool, and the director never moves them again.", link: .undo)
        }) { [backend] id in try await backend.call(ClipsAPI.TakeApart.self, .init(clipId: id, id: proposal.id)) }
    }

    /// What an effect put into the clip, or what was made of it when a person took it apart.
    func items(of proposal: ClipsProposal) -> [ClipsItem] { items.filter { $0.by.proposal == proposal.id || $0.by.from == proposal.id }.sorted { $0.fromSec < $1.fromSec } }
}
