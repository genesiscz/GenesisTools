import Foundation

/// The recording in front: its clips and its open moments in one row of the night, and the way from one to the next.
extension ShellModel {
    var items: [RecordingItem] {
        guard let recording else { return [] }
        let all = RecordingItem.all(recording.activity.value?.spikes ?? [], order)
        let choice = recording.choice, front = recording.moment
        guard choice.show != .all else { return all }
        // The moment in front stays, whatever its level, so that a key never takes it from under the hand.
        return all.filter { item in
            if case .moment(let moment) = item.thing { choice.shows(moment) || moment.id == front } else { true }
        }
    }

    var skipped: [RecordingItem] {
        guard let recording, recording.choice.show == .all else { return [] }
        return RecordingItem.skipped(recording.activity.value?.spikes ?? [], order)
    }

    /// The items in the order the keys walk: by time, or the clips and then the best moments first.
    var walkRows: [RecordingItem] {
        let rows = items
        guard recording?.choice.order == .best else { return rows }
        return rows.sorted { one, other in
            switch (one.thing, other.thing) {
            case (.clip, .moment): true
            case (.moment, .clip): false
            case (.clip, .clip): one.atSec < other.atSec
            case (.moment(let first), .moment(let second)): MomentChoice.isBetter(first, than: second)
            }
        }
    }

    /// A key of the four gives the level, takes it back when it is the chosen one, and with `goesOn` the next moment
    /// follows. False: there is no moment in front that can have one.
    @discardableResult
    func rate(_ level: ClipsLevelName, goesOn: Bool) -> Bool {
        guard let recording, can(ClipsAPI.MomentLevel.name), let moment = recording.chosen else { return false }
        HubMainBusy.measure("clips.recording.level")
        let before = moment.level?.by == .person ? moment.level?.level : nil
        let after = goesOn || before != level ? level : nil
        let rows = walkRows, now = rows.firstIndex { $0.id == moment.id }
        // The next moment, and never a clip that stands between the two.
        let next = now.flatMap { at in rows.dropFirst(at + 1).first { if case .moment = $0.thing { true } else { false } } }
        if before != after {
            steps.append(Step(id: moment.id, isMoment: true, rating: Rating(before: before, after: after)))
            undone = []
            recording.rate(moment.id, after)
        }
        if goesOn, let next {
            recording.letGo()
            choose(item: next)
        }
        return true
    }

    /// The work that finds the moments of this recording now, whoever started it.
    func finding(_ recording: RecordingModel) -> ClipsJob? { work.jobs.first { $0.isOpen && recording.isFinding($0) } }

    /// The clip that holds more than half of this part already.
    func clip(in part: ClosedRange<Double>) -> ClipCard? {
        order.first { card in
            guard let from = card.atSec else { return false }
            return min(part.upperBound, from + card.durationSec) - max(part.lowerBound, from) > (part.upperBound - part.lowerBound) / 2
        }
    }

    /// The row of the side list that is lit: a recording belongs to its streamer, wherever it was opened from.
    var listed: Place {
        guard let slug = recording.flatMap({ $0.activity.value?.vod.streamer ?? $0.known?.streamer }), streamers.contains(where: { $0.slug == slug }) else { return place }
        return .streamer(slug)
    }

    /// The moment or the second that a person came for, else the strongest thing that waits for him.
    func begin(_ recording: RecordingModel, at second: Double?, moment asked: String? = nil) {
        if let asked, recording.bring(asked), let item = items.first(where: { $0.id == asked }) { return choose(item: item, plays: false) }
        let rows = items
        if let second {
            let near = rows.min { abs($0.atSec - second) < abs($1.atSec - second) }.flatMap { abs($0.atSec - second) < 45 ? $0 : nil }
            guard let item = rows.filter({ $0.holds(second) }).max(by: { $0.weight < $1.weight }) ?? near else { return recording.byHand(at: second, plays: false) }
            return choose(item: item, plays: false)
        }
        let open = rows.filter { item in if case .clip(let card) = item.thing { card.ready && stage(of: card) == .new } else { true } }
        if let first = (open.isEmpty ? rows : open).max(by: { $0.weight < $1.weight }) { choose(item: first, plays: false) }
    }

    func choose(item: RecordingItem, plays: Bool? = nil) {
        switch item.thing {
        case .clip(let card): if card.isShown { choose(card.id, plays: plays) }
        case .moment(let moment):
            guard let recording else { return }
            if plays == nil { HubMainBusy.measure("clips.recording.moment") }
            if recording.moment == moment.id { return player.toggle() }
            leaveClip()
            recording.choose(moment, plays: plays ?? playsChosen)
        }
    }

    /// A story that a reader found: the clip that holds it, else its moment.
    func open(story: ClipsCandidate) {        guard let recording else { return }
        if let card = clip(in: story.fromSec...max(story.fromSec + 1, story.toSec)), card.isShown { return choose(card.id) }
        guard recording.bring(story.id), let moment = recording.activity.value?.spikes.first(where: { $0.id == story.id }) else { return }
        choose(item: RecordingItem(thing: .moment(moment), atSec: moment.fromSec, weight: moment.score))
    }

    /// The clip that was just cut takes the place of its moment on the stage, as soon as the list has it. Who looks at something
    /// else by then stays there.
    func takeMade() {
        guard let made = awaited else { return }
        guard let recording, inner == .recording(recording.id), recording.isInFront, recording.front == made.front else { return awaited = nil }
        guard card(made.clip) != nil else { return }
        awaited = nil
        choose(made.clip, plays: false)
    }

    func go(toSecond second: Double) {
        guard let recording else { return }
        leaveClip()
        recording.byHand(at: second, plays: playsChosen)
    }

    /// A part drawn over the landscape.
    func mark(_ part: ClosedRange<Double>) {
        guard let recording else { return }
        if !recording.isByHand { leaveClip() }
        recording.byHand(part)
    }

    /// A way out on the stage or beside the post: the clip opens, and the tool runs as soon as the clip is read.
    func wayOut(_ way: DangerWay, of id: String, at second: Double) {
        if inner != .clip(id) { open(clip: id) }
        if work.clip.value?.clip.id == id { work.takeWayOut(way, at: second) } else { work.waitingWay = (id, way, second) }
    }

    func walk(_ by: Int) {
        let rows = walkRows
        guard !rows.isEmpty else { return }
        let front = recording?.moment ?? chosen
        if let now = rows.firstIndex(where: { $0.id == front }) { return choose(item: rows[min(rows.count - 1, max(0, now + by))]) }
        // From a part by hand the next one is the next in time.
        let second = player.second, byTime = items
        guard let next = by > 0 ? byTime.first(where: { $0.atSec > second }) ?? byTime.last : byTime.last(where: { $0.atSec < second }) ?? byTime.first else { return }
        choose(item: next)
    }

    func skip(_ moment: ClipsActivity.Spike) {
        HubMainBusy.measure("clips.recording.skip")
        guard let recording else { return }
        let rows = walkRows, now = rows.firstIndex { $0.id == moment.id }
        // A level that a person gave comes back with the undo.
        let rated = moment.level?.by == .person ? moment.level?.level : nil
        let rating = rated.map { Rating(before: $0, after: .low, isSkip: true) }
        steps.append(Step(id: moment.id, isMoment: true, before: .new, after: .dropped, rating: rating))
        undone = []
        recording.set(moment.id, .dropped)
        recording.letGo()
        guard let now, rows.count > 1 else { return }
        choose(item: rows[now + 1 < rows.count ? now + 1 : now - 1])
    }

    func bringBack(_ moment: ClipsActivity.Spike) {
        HubMainBusy.measure("clips.recording.bringBack")
        guard let recording else { return }
        steps.append(Step(id: moment.id, isMoment: true, before: .dropped, after: .new))
        undone = []
        recording.set(moment.id, .new)
    }

    /// The keys that a moment and a part by hand have for themselves. False: the usual meaning of the key counts.
    func runs(_ key: ShellKey) -> Bool {
        guard let recording else { return false }
        switch key {
        case .start, .end:
            if !recording.isInFront {
                // A clip whose second is not known leads nowhere, and never to the start of the night.
                guard let at = onStage?.atSec else { return true }
                go(toSecond: at + player.second)
            }
            key == .start ? recording.markStart() : recording.markEnd()
        case .cut, .keep:
            guard recording.isInFront else { return false }
            recording.cut()
        case .drop:
            guard let moment = recording.chosen else { return recording.isInFront }
            if moment.state == .dropped { bringBack(moment) } else { skip(moment) }
        case .playPause, .slower, .pause, .faster, .back, .forward, .secondBack, .secondForward:
            guard recording.isInFront else { return false }
            key.play(player)
        default: return false
        }
        return true
    }
}
