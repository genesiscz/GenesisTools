import Foundation

// The words of a post as the page "Text to post" has them: the title, the text and the tags stand apart, and the caption of a
// site is made from them.
extension PublishModel {
    /// A caption in two parts: what a person reads, and the tags after it.
    static func parts(_ caption: String) -> (text: String, tags: [String]) {
        var words = caption.trimmingCharacters(in: .whitespacesAndNewlines)
        var tags: [String] = []
        while let last = words.split(whereSeparator: \.isWhitespace).last, last.hasPrefix("#"), last.count > 1 {
            tags.insert(String(last.dropFirst()), at: 0)
            words = String(words[..<last.startIndex]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return (words, tags)
    }

    static func joined(_ text: String, _ tags: [String]) -> String {
        let line = tags.map { "#\($0)" }.joined(separator: " ")
        return [text.trimmingCharacters(in: .whitespacesAndNewlines), line].filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    /// One word without its sign and without what a site refuses in a tag.
    static func tag(_ typed: String) -> String? {
        let word = String(typed.trimmingCharacters(in: .whitespaces).drop { $0 == "#" }.filter { $0.isLetter || $0.isNumber || $0 == "_" })
        return word.isEmpty ? nil : word
    }

    var text: String { Self.parts(caption).text }
    var tags: [String] { Self.parts(caption).tags }

    func type(text: String) { type(caption: Self.joined(text, tags)) }

    func add(tag typed: String) {
        guard let tag = Self.tag(typed), !tags.contains(where: { $0.caseInsensitiveCompare(tag) == .orderedSame }) else { return }
        type(caption: Self.joined(text, tags + [tag]))
    }

    func remove(tag: String) { type(caption: Self.joined(text, tags.filter { $0 != tag })) }

    // MARK: When

    /// The times that stand as keys: tonight and tomorrow, and the hour that a card was carried to.
    static func times(now: Date, wished: Date?, calendar: Calendar = .current) -> [Date] {
        let at = { (days: Int, hour: Int, minute: Int) in
            calendar.date(byAdding: .day, value: days, to: now).flatMap { calendar.date(bySettingHour: hour, minute: minute, second: 0, of: $0) }
        }
        let usual = [at(0, 19, 30), at(1, 17, 0), at(1, 19, 30)].compactMap { $0 }.filter { $0.timeIntervalSince(now) > 5 * 60 }.prefix(2)
        // A post that is late brings the time that it missed, and that one is gone.
        return ((wished.map { [$0] } ?? []).filter { isAhead($0, now) } + usual).reduce(into: [Date]()) { if !$0.contains($1) { $0.append($1) } }.sorted()
    }

    static func isAhead(_ time: Date, _ now: Date) -> Bool { time.timeIntervalSince(now) > 5 * 60 }

    /// The chosen time came while the page stood open. The next usual one takes its place, and nothing goes out by itself.
    func keepAhead(now: Date = .now) {
        guard !isSent, let time, time.timeIntervalSince(now) < 150 else { return }
        set(time: Self.times(now: now, wished: nil).first)
    }

    /// "Today 19:30", "Tomorrow 17:00", "Fri 1, 15:00"
    static func words(of time: Date, now: Date = .now, calendar: Calendar = .current) -> String {
        let hour = ClipsTime.hour(time, in: calendar.timeZone)
        if calendar.isDate(time, inSameDayAs: now) { return "Today \(hour)" }
        if let next = calendar.date(byAdding: .day, value: 1, to: now), calendar.isDate(time, inSameDayAs: next) { return "Tomorrow \(hour)" }
        return "\(ClipsTime.day(time, in: calendar.timeZone)), \(hour)"
    }

    /// The same inside a sentence: "today 19:30", and a day keeps its capital letter.
    static func inLine(_ time: Date) -> String {
        words(of: time).replacingOccurrences(of: "Today", with: "today").replacingOccurrences(of: "Tomorrow", with: "tomorrow")
    }

    /// Who keeps the time, as one sentence for each of the two.
    var keepers: [(symbol: String, words: String)] {
        guard let time else { return [] }
        let hour = ClipsTime.hour(time), site = active.filter { $0.preview.value?.waits == "site" }.map { SiteSign.name($0.platform) }
        let waits = active.compactMap(\.preview.value).filter { $0.waits == "mac" }, mac = waits.count(where: \.posts), hand = waits.filter { !$0.posts }.map { SiteSign.name($0.platform) }
        return (site.isEmpty ? [] : [("icloud.fill", "\(site.joined(separator: " and ")) \(site.count == 1 ? "takes" : "take") it now and \(site.count == 1 ? "posts" : "post") it at \(hour).")])
            + (mac == 0 ? [] : [("laptopcomputer", "This Mac sends \(site.isEmpty ? mac == 1 ? "it" : "them" : mac == 1 ? "the other one" : "the others") at \(hour), so it must be awake.")])
            + (hand.isEmpty ? [] : [("bell.fill", "At \(hour) this Mac reminds you, and you post it on \(hand.formatted(.list(type: .and).locale(Locale(identifier: "en_GB")))) yourself.")])
    }

    // MARK: What is missing, and what it costs

    /// The answers that only a person can give, over all sites.
    var openAnswers: Int {
        active.reduce(0) { $0 + ($1.preview.value?.fields.count { $0.value == nil } ?? 0) } + (asksForLabel && label == nil ? 1 : 0)
    }

    /// A question that waits for him, with what each answer does, for the key that would send.
    struct Asked { let title: String; let answers: [(title: String, take: () -> Void)] }

    var asked: [Asked] {
        let label = asksForLabel && label == nil ? [Asked(title: "Does somebody pay for this clip?", answers: Self.labels.map { label in (label.1, { self.set(label: label.0) }) })] : []
        return label + active.flatMap { site in
            (site.preview.value?.fields ?? []).filter { $0.value == nil }.map { field in
                Asked(title: field.label, answers: field.options.filter { $0.blocked == nil }.map { option in (option.label, { self.set(site.platform, field: field.id, to: option.id) }) })
            }
        }
    }

    var costs: Double { active.compactMap { $0.preview.value?.cost?.usd }.reduce(0, +) }

    /// What speaks against the post now, in two short lines beside its key.
    var foot: [String] {
        var lines: [String] = []
        switch movie {
        case .checking: lines.append("Looking for the movie.")
        case .exporting(let share): lines.append(share.map { "The movie is made, \(Int($0 * 100))%." } ?? "The movie is made first.")
        case .failed(let sentence): lines.append(sentence)
        case .ready:
            let open = openAnswers, against = active.lazy.compactMap(\.preview.value).flatMap(\.findings).first { $0.status == "missing" }
            if active.isEmpty {
                lines.append(channel == nil ? "Connect a site first." : "Switch a site on.")
            } else if open > 1 {
                // One alone is the name of the key.
                lines.append("\(open) answers are missing.")
            } else if open == 0, let against {
                lines.append(against.message)
            }
        }
        if costs > 0 { lines.append("Costs \(Self.dollars(costs)) in total.") }
        return lines
    }

    static func dollars(_ usd: Double) -> String { String(format: "$%.3f", usd) }

    /// "Plan 4 posts", "Post it now"
    var sendTitle: String {
        let count = active.count
        guard count > 0 else { return time == nil ? "Post it now" : "Plan the post" }
        return time == nil ? count == 1 ? "Post it now" : "Post to \(count) sites now" : count == 1 ? "Plan the post" : "Plan \(count) posts"
    }
}

extension ClipsPostPreview {
    /// What the site gets of the words, with its own limit: "Title, text and 5 tags", "94 of 280".
    var gets: String {
        let own = counters ?? [], tags = (self.tags ?? hashtags ?? []).count
        if let limit = own.first(where: { $0.unit == "hashtags" }) { return "Text and \(limit.used) of \(limit.max) tags" }
        if own.contains(where: { $0.field == "title" }) { return "Title, text and \(Plural.count(tags, "tag"))" }
        guard let letters = own.first(where: { $0.unit == "characters" }) else { return tags > 0 ? "Text and \(Plural.count(tags, "tag"))" : "Text" }
        let count = "\(ClipsNumbers.whole(letters.used)) of \(ClipsNumbers.whole(letters.max))"
        return letters.max < 1000 ? count : "Text and tags, \(count)"
    }

    /// A limit that the words went over.
    var over: Counter? { counters?.first { $0.used > $0.max } }
}
