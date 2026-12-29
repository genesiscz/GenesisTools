import Foundation

/// From "kept" to "planned" with the keys alone: Return on Today, then for each clip P, ⌘Return, and ⌘Return for the next one.
extension ShellModel {
    /// The clips that a week offers for its days: kept, and in no post that still waits. Nil when the week is over or there is none.
    var offeredClips: [ClipCard]? {
        guard place == .posting, posting.face == .week, let week = posting.week.value, posting.day(6) > .now else { return nil }
        let planned = Set((week.cards + (posting.plan.value?.cards ?? [])).filter { $0.group != .ended }.map(\.clipId))
        let clips = kept.filter { !planned.contains($0.id) }
        return clips.isEmpty ? nil : clips
    }

    /// Nothing is planned in these days, and something could be.
    var invitesPosts: Bool { offeredClips != nil && posting.week.value?.cards.isEmpty == true }

    /// An empty week has nothing else to mark, so its first clip is meant until the arrows mark another one.
    var pickedClip: ClipCard? { offeredClips.flatMap { clips in clips.first { $0.id == posting.picked } ?? (invitesPosts ? clips.first : nil) } }

    /// The white key of Today when every clip has its answer.
    func planWeek() {
        HubMainBusy.measure("clips.posting.planWeek")
        let first = kept.first?.id
        go(.posting)
        posting.face = .week
        posting.goToday()
        posting.picked = first
    }

    /// The week was read again. The clip that was marked has its day now, so the next one is marked; without one the post is.
    func settleWeek() {
        if posting.picked != nil, let clip = pickedClip ?? offeredClips?.first { return pick(clip, plays: false) }
        posting.picked = nil
        if let post = posting.card { choose(post: post, plays: false) }
    }

    /// Opens the words of the marked clip with that day and its usual hour. Without a day it takes the first one that is free.
    @discardableResult
    func planPicked(on index: Int? = nil) -> Bool {
        guard let clip = pickedClip, let time = posting.offer(on: index) else { return false }
        posting.picked = clip.id
        open(text: clip.id, at: time)
        return true
    }

    private static let digits: [UInt16] = [18, 19, 20, 21, 23, 22, 26]

    /// The posts of the week are one row and the clips without a time are the row under it.
    func walksWeek(_ keyCode: UInt16, _ across: Int, _ down: Int) -> Bool {
        guard posting.face == .week, let week = posting.week.value else { return false }
        if let day = Self.digits.firstIndex(of: keyCode) { return planPicked(on: day) }
        if [36, 76].contains(keyCode) { return planPicked() }
        guard across != 0 || down != 0 else { return false }
        let clips = offeredClips ?? [], posts = week.cards.sorted { $0.at < $1.at }
        let rows = TileRows([posts.map { "post \($0.id)" }, clips.map(\.id)], columns: posts.isEmpty ? 7 : max(posts.count, clips.count))
        guard let next = rows.step(from: pickedClip?.id ?? posting.chosen.map { "post \($0)" }, across: across, down: down) else { return false }
        if let clip = clips.first(where: { $0.id == next }) { pick(clip) } else if let post = posts.first(where: { "post \($0.id)" == next }) { choose(post: post) }
        walked += 1
        return true
    }

    /// After a post: the next kept clip that nobody gave a day.
    var nextToPost: ClipCard? {
        let planned = Set((posting.plan.value?.cards ?? []).filter { $0.group != .ended }.map(\.clipId))
        return kept.first { $0.id != text?.clip && !planned.contains($0.id) && texts[$0.id]?.isSent != true }
    }

    func openNext() {
        guard let next = nextToPost else { return close() }
        // The service may still work on the post before, so its hour is not in the plan yet.
        posting.given = texts.values.compactMap { $0.isSent ? $0.time : nil }
        posting.picked = next.id
        open(text: next.id, at: posting.offer(on: nil))
    }
}

extension PostingModel {
    func day(_ index: Int) -> Date { Calendar.current.date(byAdding: .day, value: index, to: start) ?? start }

    private var taken: [Date] { ((plan.value?.cards ?? []) + (walked.value?.cards ?? [])).filter { $0.group != .ended }.compactMap(\.date) + given }

    /// The time that a day of the week offers. Without a day: the first day that has no post yet, else the first free hour.
    func offer(on index: Int?) -> Date? {
        let taken = taken
        if let index { return WeekBoard.offer(on: day(index), taken: taken) }
        let days = (0..<7).map(day), free = days.filter { day in !taken.contains { Calendar.current.isDate($0, inSameDayAs: day) } }
        return (free + days).lazy.compactMap { WeekBoard.offer(on: $0, taken: taken) }.first
    }
}
