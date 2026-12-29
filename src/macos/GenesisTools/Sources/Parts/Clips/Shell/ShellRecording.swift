import Foundation

/// The recording in front: its clips and its open moments in one row of the night, and the way from one to the next.
extension ShellModel {
    var items: [RecordingItem] {
        guard let recording else { return [] }
        return RecordingItem.all(recording.activity.value?.spikes ?? [], order)
    }

    var skipped: [RecordingItem] { recording.map { RecordingItem.skipped($0.activity.value?.spikes ?? [], order) } ?? [] }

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

    func walk(_ by: Int) {
        let rows = items
        guard !rows.isEmpty else { return }
        let front = recording?.moment ?? chosen
        if let now = rows.firstIndex(where: { $0.id == front }) { return choose(item: rows[min(rows.count - 1, max(0, now + by))]) }
        // From a part by hand the next one is the next in time.
        let second = player.second
        guard let next = by > 0 ? rows.first(where: { $0.atSec > second }) ?? rows.last : rows.last(where: { $0.atSec < second }) ?? rows.first else { return }
        choose(item: next)
    }

    func skip(_ moment: ClipsActivity.Spike) {
        HubMainBusy.measure("clips.recording.skip")
        guard let recording else { return }
        let rows = items, now = rows.firstIndex { $0.id == moment.id }
        steps.append(Step(id: moment.id, isMoment: true, before: .new, after: .dropped))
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
