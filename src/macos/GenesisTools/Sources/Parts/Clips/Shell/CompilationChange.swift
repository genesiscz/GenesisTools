import Foundation

/// One change of a video, as src/clips/lib/compilation/change.ts takes it. The window shows it at once (`after`), and the answer
/// of the service takes its place.
enum CompilationChange: Equatable {
    /// What is left out stays as it shows now.
    struct NotePart: Equatable {
        var style: String?
        var lines: [String]?
        var at: ClipsCompilation.Note.End?
        var delaySec: Double?
        var holdSec: Double?

        var fields: ClipsJSON {
            var fields: [String: ClipsJSON] = [:]
            if let style { fields["style"] = .text(style) }
            if let lines { fields["lines"] = .list(lines.map(ClipsJSON.text)) }
            if let at { fields["at"] = .text(at.rawValue) }
            if let delaySec { fields["delaySec"] = .number(delaySec) }
            if let holdSec { fields["holdSec"] = .number(holdSec) }
            return .fields(fields)
        }
    }

    case title(String)
    case format(String)
    case add([String], at: Int)
    case remove(String)
    case move(String, to: Int)
    /// Seconds of the clip as it plays. Nil plays all of it.
    case trim(String, ClipsCompilation.Span?)
    /// Nil goes back to the choice of the whole video.
    case note(String, NotePart?)
    case join(String, ClipsCompilation.Join?)
    case allNotes(NotePart)
    case allJoins(ClipsCompilation.Join)
    /// Nil takes the card out.
    case card(VideoCard.Kind, VideoCard?)
    case captions(String, ClipsCompilation.Captions?)
    case allCaptions(ClipsCompilation.Captions)
    case music(ClipsCompilation.Music?)
    case loudness(Double)
    /// One level for all of its clips. Nil: each clip keeps its own.
    case audience(String?)
    /// Only the voices in every clip that has music, or each clip as it is.
    case clipMusic(isOut: Bool)
    /// Nil: the title and the text are made from the clips again.
    case post(VideoPost.Words?)
    case thumbnail(VideoPost.Choice?)

    /// Whether the parts of the movie change, and not only what lies over them.
    var needsMovie: Bool {
        switch self {
        case .title, .note, .join, .allNotes, .allJoins, .music, .post, .thumbnail: false
        case .format, .add, .remove, .move, .trim, .card, .captions, .allCaptions, .loudness, .audience, .clipMusic: true
        }
    }

    var fields: [String: ClipsJSON] {
        func join(_ join: ClipsCompilation.Join) -> ClipsJSON { .fields(["look": .text(join.look)].merging(join.ms.map { ["ms": .number(Double($0))] } ?? [:]) { own, _ in own }) }
        return switch self {
        case .title(let title): ["op": .text("title"), "title": .text(title)]
        case .format(let format): ["op": .text("format"), "format": .text(format)]
        case .add(let clips, let at): ["op": .text("add"), "clipIds": .list(clips.map(ClipsJSON.text)), "at": .number(Double(at))]
        case .remove(let entry): ["op": .text("remove"), "entry": .text(entry)]
        case .move(let entry, let to): ["op": .text("move"), "entry": .text(entry), "to": .number(Double(to))]
        case .trim(let entry, let span):
            ["op": .text("trim"), "entry": .text(entry), "clock": .text("played"), "trim": span.map { .fields(["fromSec": .number($0.fromSec), "toSec": .number($0.toSec)]) } ?? .null]
        case .note(let entry, let part): ["op": .text("note"), "entry": .text(entry), "note": part?.fields ?? .null]
        case .join(let entry, let own): ["op": .text("transition"), "entry": .text(entry), "transition": own.map(join) ?? .null]
        case .allNotes(let part): ["op": .text("defaults"), "note": part.fields]
        case .allJoins(let own): ["op": .text("defaults"), "transition": join(own)]
        case .card(let kind, let card): ["op": .text(kind.rawValue), kind.rawValue: card?.fields ?? .null]
        case .captions(let entry, let own): ["op": .text("captions"), "entry": .text(entry), "captions": own.map { .fields(["style": .text($0.style)]) } ?? .null]
        case .allCaptions(let own): ["op": .text("defaults"), "captions": .fields(["style": .text(own.style)])]
        case .music(let music): ["op": .text("music"), "music": music.map { .fields(["file": .text($0.file), "volume": .number($0.volume)]) } ?? .null]
        case .loudness(let lufs): ["op": .text("loudness"), "lufs": .number(lufs)]
        case .audience(let level): ["op": .text("audience"), "audience": level.map(ClipsJSON.text) ?? .null]
        case .clipMusic(let isOut): ["op": .text("clip-music"), "clipMusic": .text(isOut ? "out" : "keep")]
        case .post(let words): ["op": .text("post"), "post": words.map { .fields(["title": .text($0.title), "text": .text($0.text)]) } ?? .null]
        case .thumbnail(let choice): ["op": .text("thumbnail"), "thumbnail": choice?.fields ?? .null]
        }
    }
}

extension ClipsCompilation {
    var intro: Intro? { compilation.intro }
    var end: End? { compilation.end }
    /// A clip or a card of this video that a person can choose.
    func has(_ id: String) -> Bool { entries.contains { $0.id == id } || VideoCard.Kind(entry: id).map { card($0) != nil } ?? false }

    /// The same video after a change, as far as the window can know it. `lengths` are the usual milliseconds of each join.
    func after(_ change: CompilationChange, lengths: [String: Int] = [:]) -> ClipsCompilation {
        var next = self
        func each(_ id: String, _ edit: (inout Entry) -> Void) {
            guard let index = next.entries.firstIndex(where: { $0.id == id }) else { return }
            edit(&next.entries[index])
        }
        func shown(_ join: Join) -> Entry.ShownJoin { .init(look: join.look, ms: join.ms ?? lengths[join.look] ?? 300, byHand: false) }
        switch change {
        case .title(let title): next.compilation.title = title
        case .format(let format):
            next.compilation.format = format
            for index in next.entries.indices { next.entries[index].part = .init(draft: .toMake, full: .toMake) }
        // Only the service knows what a new clip shows.
        case .add: return self
        case .remove(let id): next.entries.removeAll { $0.id == id }
        case .move(let id, let to):
            guard let from = next.entries.firstIndex(where: { $0.id == id }) else { return self }
            let entry = next.entries.remove(at: from)
            next.entries.insert(entry, at: min(max(0, to), next.entries.count))
        case .trim(let id, let span):
            each(id) { entry in
                entry.played = span ?? Span(fromSec: 0, toSec: entry.clip.durationSec)
                entry.playsSec = entry.played.toSec - entry.played.fromSec
                entry.part = .init(draft: .toMake, full: .toMake)
            }
        case .note(let id, let part):
            each(id) { entry in
                let base = compilation.defaults.note
                var own = part == nil ? base : Note(style: entry.shows.note.style, lines: entry.shows.note.lines, at: entry.shows.note.at, delaySec: entry.shows.note.delaySec, holdSec: entry.shows.note.holdSec)
                if let part { own.take(part) }
                entry.note = part == nil ? nil : own
                entry.shows.note.take(own)
            }
        case .join(let id, let own):
            each(id) { entry in
                entry.transition = own
                entry.shows.transition = shown(own ?? compilation.defaults.transition)
            }
        case .allNotes(let part):
            next.compilation.defaults.note.take(part)
            for index in next.entries.indices where next.entries[index].note == nil && !next.entries[index].shows.note.byHand { next.entries[index].shows.note.take(next.compilation.defaults.note) }
        case .allJoins(let own):
            next.compilation.defaults.transition = own
            for index in next.entries.indices where next.entries[index].transition == nil && next.entries[index].shows.transition?.byHand != true { next.entries[index].shows.transition = shown(own) }
        case .card(let kind, let card): next.set(kind, card)
        case .captions(let id, let own):
            each(id) { entry in
                entry.captions = own
                entry.shows.captions?.style = (own ?? compilation.defaults.captions)?.style ?? ClipsCompilation.Captions.own
                entry.part = .init(draft: .toMake, full: .toMake)
            }
        case .allCaptions(let own):
            next.compilation.defaults.captions = own
            for index in next.entries.indices where next.entries[index].captions == nil {
                next.entries[index].shows.captions?.style = own.style
                next.entries[index].part = .init(draft: .toMake, full: .toMake)
            }
        case .music(let music): next.compilation.music = music
        // Only the service knows in which clips other words are hidden, and it says which parts are drawn again.
        case .audience(let level): next.compilation.audience = level
        case .clipMusic(let isOut):
            next.compilation.clipMusic = isOut ? "out" : "keep"
            // On the way back only the service knows which clip had it out by itself.
            for index in next.entries.indices where isOut && next.entries[index].shows.music == .plays {
                next.entries[index].shows.music = .out
                next.entries[index].part = .init(draft: .toMake, full: .toMake)
            }
        // Neither shows on the board.
        case .post, .thumbnail: break
        case .loudness(let lufs):
            next.compilation.loudness = .init(lufs: lufs)
            for index in next.entries.indices { next.entries[index].part = .init(draft: .toMake, full: .toMake) }
        }
        next.settle(usual: shown(next.compilation.defaults.transition))
        // The movie that is there shows the plan of before. A note, a join or the music lies over it and needs no new one.
        if next.state == .ready, change.needsMovie { next.state = .stale }
        // The title lies beside the movie; everything else makes the finished file an old one.
        if case .title = change {} else if next.made?.kind == .finished { next.made?.kind = .changed }
        return next
    }

    /// Every start and the whole length follow from the order. The first one follows nothing, so it has no join.
    private mutating func settle(usual: Entry.ShownJoin) {
        var at = compilation.intro?.seconds ?? 0
        for index in entries.indices {
            entries[index].startsSec = at
            at += entries[index].playsSec
            if index == 0 { entries[0].shows.transition = nil } else if entries[index].shows.transition == nil { entries[index].shows.transition = usual }
        }
        durationSec = at + (compilation.end?.seconds ?? 0)
    }
}

extension ClipsCompilation.Note {
    mutating func take(_ part: CompilationChange.NotePart) {
        if let own = part.style { style = own }
        if let own = part.lines { lines = own }
        if let own = part.at { at = own }
        if let own = part.delaySec { delaySec = own }
        if let own = part.holdSec { holdSec = own }
    }
}

extension ClipsCompilation.Entry.ShownNote {
    /// The filled words stay until the service has filled the new ones.
    mutating func take(_ note: ClipsCompilation.Note) { (style, lines, at, delaySec, holdSec) = (note.style, note.lines, note.at, note.delaySec, note.holdSec) }

    var isShown: Bool { style != ClipsCompilation.Note.none && !filled.isEmpty }
}
