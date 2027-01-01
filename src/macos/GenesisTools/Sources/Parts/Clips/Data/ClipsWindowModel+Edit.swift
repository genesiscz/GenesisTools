import Foundation

// Every change of the clip that is open: one gesture is one change of the edit, one name in the Undo menu, and one call
// of the service. The calls go one after the other, so an undo never overtakes the change it takes back.
extension ClipsWindowModel {
    /// The clip that the four choices change: the open one, or the draft on screen.
    var look: ClipsLook? { clip.value?.look }

    /// What the window makes of the answer: the captions as one of their styles, and what is said as words.
    func filled(_ detail: ClipsDetail) -> ClipsDetail {
        var detail = detail
        // The reasons of before stay until the new ones are read.
        if detail.effects == nil, clip.value?.clip.id == detail.clip.id { detail.effects = clip.value?.effects }
        if let said, said.clip == detail.clip.id { detail.words = HubPerf.measure("clips.clip.words", "\(said.lines.count) lines") { ClipsSpoken.words(of: said.lines) } }
        guard let captions = detail.proposals.first(where: { $0.effect == CaptionStyle.effect }) else { return detail }
        // Until the words are read, the lines of the captions stand for them.
        if detail.words == nil { detail.words = ClipsSpoken.words(of: captions.lines) }
        if let choice = detail.look?.captions, let styled = captionChoice(choice, of: captions) { detail.look?.captions = styled }
        return detail
    }

    /// A control that does nothing before another one was changed waits until then, and one of another version for that one.
    func waits(_ param: ClipsParam, in proposal: ClipsProposal) -> Bool {
        if let versions = param.versions, let chosen = variant(of: proposal), !versions.contains(chosen) { return true }
        guard let first = param.after else { return false }
        let moved = edit.draft?.proposal == proposal.id && edit.draft?.values[first] != nil
        return !moved && (proposal.tuned?[first] ?? nil) == nil
    }

    func param(_ kind: ClipsParam.Kind, of proposal: ClipsProposal) -> ClipsParam? { proposal.params?.first { $0.kind == kind } }

    /// Whether the row of an effect says that it is in the clip.
    func isIn(_ proposal: ClipsProposal) -> Bool { proposal.state == .accepted }

    /// What a hand can take at this second. While it moves something, the newest still knows better than the clip.
    var marks: [ClipsMark] {
        if edit.draft != nil, edit.marksSecond >= 0 { return edit.marks }
        let second = player.second
        return (clip.value?.proposals ?? []).filter { isIn($0) }.flatMap { proposal in
            (proposal.handles ?? []).filter { $0.fromSec <= second && second < $0.toSec }.map { ClipsMark(proposal: proposal.id, handle: followed($0, of: proposal)) }
        }
    }

    /// Until the first still is there, a handle stands where the hand put it, so that it never goes away in between.
    private func followed(_ handle: ClipsHandle, of proposal: ClipsProposal) -> ClipsHandle {
        guard edit.draft?.proposal == proposal.id, let param = proposal.param(handle.place) ?? proposal.placeParam, let value = edit.value(param, of: proposal),
              let box = value.place.map(handle.box.around) ?? value.box else { return handle }
        return ClipsHandle(fromSec: handle.fromSec, toSec: handle.toSec, box: box, text: handle.text, place: handle.place, size: handle.size, words: handle.words)
    }

    /// The selected effect when it shows parts of the source, which can be chosen there.
    var sourceProposal: ClipsProposal? {
        proposal.flatMap { $0.params?.contains { $0.kind == .box && $0.of == .source } == true ? $0 : nil }
    }

    /// Where a person draws the parts that an effect shows: the layout has its own place for that.
    func chooseInSource(_ param: ClipsParam) {
        if canChooseLayouts, param.part != nil { openLayouts() } else { preview.picture = .source }
    }

    // MARK: One change

    /// Runs after the changes before it. `call` answers the clip as it is then, so the window needs no second question.
    /// `then` runs when the clip on screen is the changed one, or the old one again. `over` is the same change for a person
    /// who says yes to writing over what he changed by hand; without it the same calls go out again with that yes in them, so
    /// no change of this window is refused without a key.
    func change(_ name: String, sent: ClipEdit.Draft? = nil, then: (@MainActor () async -> Void)? = nil,
                over: (@MainActor (String) async throws -> ClipsAPI.EditAnswer)? = nil,
                _ call: @escaping @MainActor (String) async throws -> ClipsAPI.EditAnswer) {
        guard let id = clip.value?.clip.id else { return }
        HubMainBusy.measure("clips.edit.change")
        edit.began()
        if notice?.link == .writeOver { (notice, writeOver) = (nil, nil) }
        let before = changing
        changing = Task { [weak self] in
            await before?.value
            // What a hand did with a shared tool is in the file before the service writes the next change.
            await self?.desk?.saved()
            guard let self else { return }
            do {
                let answer = try await call(id)
                if let job = answer.job, job.kind == "clip.scan" {
                    // Nobody looked at this clip yet. The service does that first and puts the change in after it.
                    self.proposeAfterScan.insert(id)
                    self.afterScan[id] = .change(name)
                    self.heard(job)
                    if let detail = answer.detail { self.took(detail) }
                    self.edit.ended(sent)
                    self.notice = Notice(text: "\(job.label). Then this goes in: \(name)", stays: true)
                    return
                }
                self.steps.append(.edit(clip: id, name: name))
                self.undone = []
                if let job = answer.job { self.heard(job) }
                if let detail = answer.detail { self.took(detail) } else { await self.refreshClip(id) }
                if let items = answer.items { self.took(items, of: id) }
                if let made = answer.made { self.choose(made: made) }
                self.edit.ended(sent)
                self.deskReads()
                if let warning = answer.warnings.first { self.notice = Notice(text: warning) } else if self.notice?.isError == true { self.notice = nil }
            } catch {
                self.edit.ended(sent, failed: true)
                if ClipsService.failure(error, of: name).code == Self.changedByHand {
                    let again = over ?? { id in try await ShapedBackend.$writesOver.withValue(true) { try await call(id) } }
                    self.writeOver = { [weak self] in self?.change(name, then: then, again) }
                    self.notice = Notice(text: "You changed this by hand. \(name) writes over it.", link: .writeOver, stays: true)
                } else {
                    self.fail(error, name)
                }
                await self.refreshClip(id)
            }
            await then?()
        }
    }

    /// The code of the service for a change that would write over the hand of a person (CLIPS_ERRORS.changedInEditor).
    static let changedByHand = -32004

    /// What a change added is chosen, and its page is open.
    private func choose(made id: String) {
        if let proposal = clip.value?.proposals.first(where: { $0.id == id }) {
            selectedProposal = id
            tool = tool(of: proposal)
        } else if let item = item(id) {
            choose(ref(of: item))
        }
    }

    // MARK: The four choices

    /// One of the choices for a clip, with all its changes as one step.
    func choose(_ part: ClipsLook.Part, _ value: String, for id: String) async throws -> ClipsAPI.EditAnswer {
        if part == .captions, gallery.style(value) != nil {
            return try await backend.call(ClipsAPI.SetCaptions.self, .init(clipId: id, styleId: value))
        }
        return try await backend.call(ClipsAPI.SetLook.self, .init(clipId: id, look: [part.rawValue: ClipsLook.wire(value)]))
    }

    func set(_ part: ClipsLook.Part, to value: String) {
        // Before a scan the clip has its first values and shows none of them: a press on one of them starts the scan.
        guard var shown = clip.value, let choice = shown.look?[part], choice.value != value || part == .layout && !shown.facts.scanned,
              let option = choice.options.first(where: { $0.id == value }), option.blocked == nil else { return }
        // The tile answers in the same frame; the picture follows as soon as the service has it.
        shown.look?[part].value = value
        clip = .loaded(shown)
        player.pause()
        change("\(part.title): \(option.title)") { [weak self] id in
            guard let self else { throw CancellationError() }
            return try await self.choose(part, value, for: id)
        }
    }

    // MARK: The choices without a pointer

    /// The six looks beside the layouts. The chosen one is always among them.
    var captionLooks: [ClipsLook.Option] {
        let all = (look?.captions.options ?? []).filter { $0.id != "off" }
        var shown = Array(all.prefix(6))
        if let value = look?.captions.value, !shown.contains(where: { $0.id == value }), let chosen = all.first(where: { $0.id == value }), !shown.isEmpty { shown[shown.count - 1] = chosen }
        return shown
    }

    func stepStyle(_ by: Int) -> Bool {
        guard wordsQuestion == nil else { return false }
        return step(.captions, over: captionLooks, from: look?.captions.value, by)
    }

    func stepLayout(_ by: Int) -> Bool {
        let value = look?.layout.value
        return step(.layout, over: (look?.layout.options ?? []).filter { $0.id != "moving" }, from: value == "moving" ? "steady" : value, by)
    }

    /// The next one that this clip can have, round and round.
    private func step(_ part: ClipsLook.Part, over all: [ClipsLook.Option], from now: String?, _ by: Int) -> Bool {
        let can = all.filter { $0.blocked == nil }
        guard isClip, let first = can.first else { return false }
        let next = can.firstIndex { $0.id == now }.map { can[($0 + by + can.count) % can.count] } ?? first
        if next.id != now { set(part, to: next.id) }
        return true
    }

    /// The word that is said at the playhead, else the next one, opens to be typed.
    func typeWord() -> Bool {
        let words = clip.value?.words ?? [], second = player.second
        guard let word = words.first(where: { $0.toSec > second }) ?? words.last else { return false }
        choose(ItemRef(kind: ClipsKind.word, id: String(word.index)))
        typesWord = true
        return true
    }

    /// How the next clips start: like this one.
    func keepLook(for scope: ClipsAPI.Scope) {
        guard let detail = clip.value, let look = detail.look else { return }
        let streamer = detail.clip.streamer
        var wire = [ClipsLook.Part.layout, .zooms, .chat, .mode].reduce(into: [String: ClipsValue]()) { $0[$1.rawValue] = look[$1].value.map(ClipsLook.wire) }
        wire["captions"] = .flag(look.captions.value != "off")
        if let audience = detail.audience { wire["audience"] = .text(audience.level) }
        Task {
            // The style of a moment ago may still be on its way.
            await changing?.value
            await gallery.reading?.value
            // Of a clip that is not open any more the gallery holds nothing, and its style alone is known.
            let chosen = clipID == detail.clip.id ? gallery.answer?.chosen : nil
            do {
                let name = scope == .streamer ? streamer : nil
                _ = try await backend.call(ClipsAPI.LookDefaults.self, .init(scope: scope, streamer: name, look: wire))
                if let style = chosen?.styleId ?? look.captions.value.flatMap({ gallery.style($0)?.id }) {
                    _ = try await backend.call(ClipsAPI.SetCaptions.self, .init(clipId: detail.clip.id, styleId: style, follow: chosen?.follow,
                                                                               changes: chosen?.changes.compactMapValues { $0 }, remember: scope == .streamer ? .creator : .all))
                }
                notice = Notice(text: "Every new clip\(name.map { " of \(streamerName($0))" } ?? "") starts like this one.")
            } catch {
                fail(error, "look.defaults")
            }
        }
    }

    // MARK: The controls of an effect

    /// A control moves: the picture shows it, nothing is saved.
    func move(_ param: ClipsParam, to value: ClipsValue, of proposal: ClipsProposal) {
        player.pause()
        edit.set([param.id: value], of: proposal.id, at: player.second)
    }

    /// The hand rests: what moved becomes one change with a name.
    func settle(_ name: String) {
        guard let sent = edit.draft else { return }
        change(name, sent: sent, over: { [backend] id in
            try await backend.call(ClipsAPI.Tune.self, .init(clipId: id, id: sent.proposal, values: sent.values, replace: true))
        }) { [backend] id in
            try await backend.call(ClipsAPI.Tune.self, .init(clipId: id, id: sent.proposal, values: sent.values))
        }
    }

    func set(_ proposal: ClipsProposal, on: Bool) {
        guard on != isIn(proposal), var shown = clip.value, let index = shown.proposals.firstIndex(where: { $0.id == proposal.id }) else { return }
        let name = "\(on ? "Add" : "Remove") \(title(ofEffect: proposal.effect))"
        let reference = on ? reference(proposal) : proposal.id
        shown.proposals[index].state = on ? .accepted : .proposed
        clip = .loaded(shown)
        change(name) { [backend] id in
            try await backend.call(ClipsAPI.SetProposals.self, .init(clipId: id, ids: [reference], state: on ? .accepted : .proposed))
        }
    }

    /// The key ⌫: takes the selected effect out of the clip, or drops an idea that is not in it.
    func removeSelected() -> Bool {
        guard isClip else { return false }
        if removeTaken() { return true }
        if !chosenWords.isEmpty {
            cutChosenWords()
            return true
        }
        if let element, let item = item(element.id) {
            remove(item)
            return true
        }
        // The layout and the captions are no things that a key takes away by accident.
        guard let proposal, tool(of: proposal) != .layout, tool(of: proposal) != .captions else { return false }
        if isIn(proposal) { set(proposal, on: false) } else if proposal.state == .proposed { decide(proposal: proposal.id, accept: false) } else { return false }
        return true
    }

    func reset(_ proposal: ClipsProposal) {
        change("Reset \(title(ofEffect: proposal.effect))") { [backend] id in
            try await backend.call(ClipsAPI.ResetProposal.self, .init(clipId: id, id: proposal.id))
        }
    }

    /// These values from now on: in every clip, or in every clip of this streamer. The clips that are made stay.
    func keep(_ proposal: ClipsProposal, for scope: ClipsAPI.Scope) {
        let streamer = clip.value?.clip.streamer, title = title(ofEffect: proposal.effect)
        // A place in time belongs to this clip alone.
        let kept = (proposal.params ?? []).filter { ![.span, .text, .lines].contains($0.kind) }
        let values = kept.reduce(into: [String: ClipsValue]()) { $0[$1.id] = edit.value($1, of: proposal) }
        Task {
            do {
                _ = try await backend.call(ClipsAPI.EffectDefaults.self, .init(effect: proposal.effect, scope: scope, streamer: scope == .streamer ? streamer : nil, values: values))
                notice = Notice(text: scope == .all ? "\(title) starts like this in every new clip." : "\(title) starts like this in every new clip of \(streamer.map(streamerName) ?? "").")
            } catch {
                fail(error, "effect.defaults")
            }
        }
    }

    // MARK: When an effect comes

    /// The service answers one question after the other, so what a person sees first is asked first: the clip on the stage,
    /// then the three layouts, and the reasons of sixty effects at the end. Whoever opens the effects waits for nothing.
    func pictures(andLayouts: Bool = true, within most: Duration) async {
        let end = ContinuousClock.now + most
        while !Task.isCancelled, ContinuousClock.now < end, !edit.isWithoutStills, tool != .effects,
              !isLive && edit.picture == nil && !preview.isResult || andLayouts && edit.tilesSecond == nil { try? await Task.sleep(for: .milliseconds(80)) }
    }

    /// Why each effect came or not. The newest question wins, and a hand that goes on changing things asks once.
    func readChances(after wait: Duration = .zero) {
        chancesWork?.cancel()
        guard let id = clipID, backend.methods.contains(ClipsAPI.Chances.name) else { return }
        chancesWork = Task { [weak self, backend] in
            try? await Task.sleep(for: wait)
            await self?.pictures(within: .seconds(6))
            guard !Task.isCancelled, let read = try? await backend.call(ClipsAPI.Chances.self, .init(clipId: id)),
                  !Task.isCancelled, let self, var detail = self.clip.value, detail.clip.id == id else { return }
            detail.effects = read.effects
            self.clip = .loaded(detail)
        }
    }

    func chance(of effect: String) -> ClipsChance? { clip.value?.effects?.first { $0.effect == effect } }

    /// Why a person cannot put an effect in here; nil when he can.
    func whyNotByHand(_ effect: String) -> String? {
        chance(of: effect)?.notByHand ?? (Self.warnings.contains(effect) ? "It only warns, so there is nothing to put in" : nil)
    }

    /// The effects that are not in the clip and are no idea for it either.
    var absent: [ClipsChance] {
        let there = Set((clip.value?.proposals ?? []).map(\.effect))
        // The layout and the captions have questions of their own, and only one layout can stand in a clip.
        return (clip.value?.effects ?? []).filter { !there.contains($0.effect) && !Self.asked.contains($0.effect) }
    }

    /// The moments that the timeline marks: of the condition in the hand, else of the effect whose "When" is open. Without that
    /// question nobody knows what the marks want.
    var marked: [ClipsMoment] {
        if let trial = edit.trial, let moments = trial.moments { return moments }
        guard let effect = proposal.flatMap({ edit.opened.contains($0.effect + ".when") ? $0.effect : nil }) ?? (proposal == nil ? selectedAbsent : nil) else { return [] }
        return chance(of: effect)?.moments ?? []
    }

    func settleWhen(_ name: String) {
        guard let trial = edit.trial else { return }
        change(name) { [weak self, backend] id in
            let answer = try await backend.call(ClipsAPI.SetWhen.self, .init(clipId: id, effect: trial.effect, values: trial.values))
            // The counted sentence stays until the clip has the new one.
            if let detail = answer.detail { self?.took(detail) }
            if self?.edit.trial?.values == trial.values { self?.edit.leaveTrial() }
            return answer
        }
    }

    func add(_ effect: String, at second: Double? = nil, like values: [String: ClipsValue]? = nil) {
        let second = second ?? player.second
        change("\(values == nil ? "Add" : "Copy") \(title(ofEffect: effect))") { [backend] id in
            try await backend.call(ClipsAPI.AddEffect.self, .init(clipId: id, effect: effect, atSec: second, values: values))
        }
    }

    // MARK: Time

    /// A block of the timeline was dragged.
    func place(_ id: String, from: Double, to: Double, copy: Bool) {
        guard let proposal = clip.value?.proposals.first(where: { $0.id == id }), let span = param(.span, of: proposal) else { return }
        let title = title(ofEffect: proposal.effect)
        if copy {
            var values = (proposal.values ?? [:]).compactMapValues { $0 }
            values[span.id] = .times(.init(fromSec: from, toSec: to))
            return add(proposal.effect, at: from, like: values)
        }
        let length = to - from, before = proposal.toSec - proposal.atSec
        player.seek(from)
        move(span, to: .times(.init(fromSec: from, toSec: to)), of: proposal)
        settle(abs(length - before) < 0.02 ? "Move \(title)" : length > before ? "Longer \(title)" : "Shorter \(title)")
    }

    func duplicateAtPlayhead(_ proposal: ClipsProposal) {
        place(proposal.id, from: player.second, to: player.second + proposal.toSec - proposal.atSec, copy: true)
    }

    /// The first or the last second that plays. Outside the movie more of the recording is loaded.
    func trim(start: Double? = nil, end: Double? = nil) {
        guard let trim = clip.value?.trim else { return }
        let from = min(max(start ?? trim.fromSec, -trim.beforeSec), (end ?? trim.toSec) - 1)
        let to = max(min(end ?? trim.toSec, (clip.value?.clip.durationSec ?? trim.toSec) + trim.afterSec), from + 1)
        guard abs(from - trim.fromSec) > 0.04 || abs(to - trim.toSec) > 0.04 else { return }
        let by = start == nil ? to - trim.toSec : from - trim.fromSec
        let isMore = from < 0 || to > (clip.value?.clip.durationSec ?? to)
        if isMore { notice = Notice(text: "Loading more of the recording. The clip stays as it is until then.") }
        let second = player.second
        change("\(start == nil ? "End" : "Start") \(Self.seconds(abs(by))) \(by < 0 ? "Earlier" : "Later")") { [weak self, backend] id in
            let answer = try await backend.call(ClipsAPI.Trim.self, .init(clipId: id, fromSec: from, toSec: to))
            guard answer.isLonger, let self else { return answer }
            // Every second moved with its moment, so the picture stands at another number now.
            let moved = (answer.detail?.clip.durationSec ?? 0) - (self.clip.value?.clip.durationSec ?? 0)
            self.preview.open(clip: id, movie: answer.detail?.clip.movie ?? "", page: nil)
            self.player.seek(from < 0 ? second + max(0, moved) : second)
            self.notice = Notice(text: "The new seconds are in the clip. Nobody looked for faces and moments in them yet.", link: .look(id))
            return answer
        }
    }

    // MARK: Words

    /// Stands still at a second, with the result of that second on screen.
    func show(_ second: Double) {
        player.pause()
        if preview.picture == .result { preview.reveal(second) }
        player.seek(second)
    }

    // MARK: Names

    /// "Face Higher", "Size 120 %": what the Undo menu calls a change.
    func name(of param: ClipsParam, from old: ClipsValue?, to new: ClipsValue, in proposal: ClipsProposal) -> String {
        let title = title(ofEffect: proposal.effect)
        switch (old, new) {
        case (.place(let old), .place(let new)): return "\(title) \(Self.direction(new.x - old.x, new.y - old.y))"
        case (.box(let old), .box(let new)):
            let grown = new.width * new.height - old.width * old.height
            if abs(grown) > 0.001 { return "\(param.label) \(grown > 0 ? "Wider" : "Closer")" }
            return "\(param.label) \(Self.direction(new.x - old.x, new.y - old.y))"
        case (_, .number(let number)): return "\(param.label) \(param.words(number))"
        case (_, .flag(let on)): return "\(param.label) \(on ? "On" : "Off")"
        case (_, .text(let id)) where param.kind == .choice: return "\(param.label): \(proposal.options(of: param).first { $0.id == id }?.title ?? id)"
        case (_, .text) where param.kind == .text: return "Text of \(title)"
        default: return "\(param.label) of \(title)"
        }
    }

    static func direction(_ right: Double, _ down: Double) -> String {
        if abs(down) >= abs(right) { return down < 0 ? "Higher" : "Lower" }
        return right < 0 ? "Further Left" : "Further Right"
    }

    static func seconds(_ value: Double) -> String { "\(value.formatted(.number.precision(.fractionLength(1)).locale(Locale(identifier: "en_US")))) s" }
}

extension ClipsParam {
    /// The number as a person reads it: "42 %", "1.4×", "2.5 s".
    func words(_ number: Double) -> String {
        let plain = { (digits: Int) in number.formatted(.number.precision(.fractionLength(0...digits)).locale(Locale(identifier: "en_US"))) }
        return switch unit {
        case "percent": "\(Int((number * 100).rounded())) %"
        case "times": "\(plain(2))×"
        case "seconds": "\(plain(2)) s"
        case nil, "count": plain(2)
        case .some(let unit): "\(plain(2)) \(unit)"
        }
    }
}

extension ClipsDetail {
    var captions: ClipsProposal? { proposals.first { $0.effect == CaptionStyle.effect } }
}

extension ClipsProposal {
    /// Every written line of it, and the ones that a person wrote.
    var lines: [ClipsLine] { Self.lines(values) }
    var ownLines: [ClipsLine] { Self.lines(tuned) }
    /// Also the ones that a person took out: they have no words.
    var allLines: [ClipsLine] {
        let shown = lines, hidden = ownLines.filter { own in own.text.isEmpty && !shown.contains { $0.fromSec == own.fromSec } }
        return hidden.isEmpty ? shown : (shown + hidden).sorted { $0.fromSec < $1.fromSec }
    }

    private static func lines(_ values: [String: ClipsValue?]?) -> [ClipsLine] {
        for case .lines(let lines)? in (values ?? [:]).values { return lines }
        return []
    }

    func options(of param: ClipsParam) -> [ClipsParam.Option] { options?[param.id] ?? param.options ?? [] }
}
