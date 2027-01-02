import Foundation

/// The numbers of a sentence, as src/clips/lib/studio/evidence.ts reads them, and the words that a voice needs for them.
enum StudioNumbers {
    struct Found: Equatable { let value: Double; let range: Range<String.Index> }

    static func isCommaLanguage(_ language: String) -> Bool { language.hasPrefix("cs") || language.hasPrefix("sk") }

    /// "500,000" is one number in English, "1,3" in Czech.
    static func found(in text: String, _ language: String) -> [Found] {
        let comma = isCommaLanguage(language)
        guard let pattern = try? NSRegularExpression(pattern: comma ? #"\d+(?:[ \x{00A0}]\d{3})*(?:,\d+)?"# : #"\d+(?:,\d{3})*(?:\.\d+)?"#) else { return [] }
        return pattern.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap { match in
            guard let range = Range(match.range, in: text) else { return nil }
            let digits = comma ? text[range].filter { !$0.isWhitespace }.replacingOccurrences(of: ",", with: ".") : text[range].replacingOccurrences(of: ",", with: "")
            return Double(digits).map { Found(value: $0, range: range) }
        }
    }

    static func written(_ value: Double, _ language: String) -> String {
        let format = NumberFormatter()
        format.locale = Locale(identifier: isCommaLanguage(language) ? "cs_CZ" : "en_US")
        format.numberStyle = .decimal
        format.usesGroupingSeparator = abs(value) >= 10_000
        format.maximumFractionDigits = 3
        return format.string(from: NSNumber(value: value)) ?? "\(value)"
    }

    /// The part of a sentence that a page proves, after somebody changed a number in the sentence: the same words with the new
    /// number, so that the check compares it with the page. Other new words leave the part as it is.
    static func follow(_ part: String, from old: String, to new: String, _ language: String) -> String {
        let before = found(in: old, language), after = found(in: new, language)
        guard !new.contains(part), before.count == after.count, let start = old.range(of: part) else { return part }
        let places = before.indices.filter { before[$0].range.lowerBound >= start.lowerBound && before[$0].range.upperBound <= start.upperBound }, own = found(in: part, language)
        guard places.count == own.count else { return part }
        var moved = part
        for (place, number) in zip(places, own).reversed() { moved.replaceSubrange(number.range, with: new[after[place].range]) }
        return new.contains(moved) ? moved : part
    }

    private static let units: [String: [String: String]] = [
        "en": ["%": "percent", "°C": "degrees Celsius", "km/h": "kilometres per hour", "km": "kilometres", "cm": "centimetres", "mm": "millimetres", "m": "metres", "kg": "kilograms", "g": "grams", "t": "tonnes"],
        "cs": ["%": "procent", "°C": "stupňů Celsia", "km/h": "kilometrů za hodinu", "km": "kilometrů", "cm": "centimetrů", "mm": "milimetrů", "m": "metrů", "kg": "kilogramů", "g": "gramů", "t": "tun"],
        "sk": ["%": "percent", "°C": "stupňov Celzia", "km/h": "kilometrov za hodinu", "km": "kilometrov", "cm": "centimetrov", "mm": "milimetrov", "m": "metrov", "kg": "kilogramov", "g": "gramov", "t": "ton"],
        "de": ["%": "Prozent", "°C": "Grad Celsius", "km/h": "Kilometer pro Stunde", "km": "Kilometer", "cm": "Zentimeter", "mm": "Millimeter", "m": "Meter", "kg": "Kilogramm", "g": "Gramm", "t": "Tonnen"],
    ]

    /// The sentence with its digits and units in words, as a first idea for the person. Nil when the voice reads it as it is.
    /// The cues that `earlier` began with stay before the new words.
    static func spoken(_ say: String, _ language: String, opening earlier: String? = nil) -> String? {
        let text = SpeechCue.opening(of: earlier ?? "") + SpeechCue.between(say) { inWords($0, language) }
        return text == say ? nil : text
    }

    /// The words of the voice with another number at one place of the sentence, so that their cues stay. Nil when nobody can know which
    /// words are this number: the voice does not say every number of the sentence in its order and as it is written here, or it says
    /// this one twice.
    static func renumbered(_ spoken: String, of say: String, at place: Int, to right: Double, _ language: String) -> String? {
        let numbers = found(in: say, language)
        guard numbers.indices.contains(place), let new = word(right, language) else { return nil }
        let ofNumbers = numberWords(language)
        /// "jedna" is a part of "dvacet jedna", and "one hundred" of "one hundred one".
        let isPart = { (range: Range<String.Index>) -> Bool in
            let earlier = spoken[..<range.lowerBound].split(whereSeparator: isGap).last?.drop { !$0.isLetter }
            let later = spoken[range.upperBound...].split(whereSeparator: isGap).first?.prefix { $0.isLetter }
            return [earlier, later].contains { $0.map { ofNumbers.contains($0.lowercased()) } ?? false }
        }
        let first = { (value: Double, start: String.Index) -> Range<String.Index>? in
            guard let old = word(value, language) else { return nil }
            let pattern = #"(?<![\p{L}\p{N}-])\#(NSRegularExpression.escapedPattern(for: old))(?![\p{L}\p{N}-])"#
            var start = start
            while let range = spoken.range(of: pattern, options: .regularExpression, range: start..<spoken.endIndex) {
                if !isPart(range) { return range }
                start = range.upperBound
            }
            return nil
        }
        var said: [Range<String.Index>] = []
        for number in numbers {
            guard let range = first(number.value, said.last?.upperBound ?? spoken.startIndex) else { return nil }
            said.append(range)
        }
        var start = spoken.startIndex
        while let range = first(numbers[place].value, start) {
            guard said.contains(where: { $0.overlaps(range) }) else { return nil }
            start = range.upperBound
        }
        return spoken.replacingCharacters(in: said[place], with: new)
    }

    private static func isGap(_ sign: Character) -> Bool { sign.isWhitespace || sign == "-" }

    /// The words that a language writes its numbers with. Two of them side by side belong to one number.
    private static func numberWords(_ language: String) -> Set<String> {
        var values = (0...20).map(Double.init) + (3...9).map { Double($0 * 10) } + (1...9).map { Double($0 * 100) }
        for unit in [1e3, 1e6, 1e9] { values += [unit, unit * 2, unit * 5] }
        // The word of the comma: "celá", "celých", "point".
        values += [1.5, 2.5, 5.5]
        return Set(values.compactMap { word($0, language) }.flatMap { $0.lowercased().split(whereSeparator: isGap).map(String.init) })
    }

    private static func word(_ value: Double, _ language: String) -> String? {
        let format = NumberFormatter()
        format.locale = Locale(identifier: language)
        format.numberStyle = .spellOut
        return format.string(from: NSNumber(value: value))?.replacingOccurrences(of: "\u{00AD}", with: "")
    }

    private static func inWords(_ say: String, _ language: String) -> String {
        var text = say
        for number in found(in: say, language).reversed() {
            guard let words = word(number.value, language) else { continue }
            text.replaceSubrange(number.range, with: words)
        }
        for (unit, words) in (units[String(language.prefix(2))] ?? [:]).sorted(by: { $0.key.count > $1.key.count }) {
            let edge = #"(?<![\p{L}\p{N}'’-])\#(NSRegularExpression.escapedPattern(for: unit))(?![\p{L}\p{N}'’/-])"#
            text = text.replacingOccurrences(of: edge, with: words, options: .regularExpression)
        }
        return text
    }
}

/// One sentence as its row shows it: what it says, who says so, where its picture is from and what it costs.
struct StudioRow: Equatable, Identifiable {
    enum Sign: Equatable {
        /// Code found every word and every number of it in the quotes of its pages. It says no more than that.
        case proved
        /// A person or a checker said yes to exactly these words.
        case said
        /// Code cannot see whether a page says it, so a person reads it once.
        case read
        /// The page has another number.
        case wrong
        /// It costs money that nobody has given.
        case costs

        /// The whole sign for somebody who does not see it.
        var words: String {
            switch self {
            case .proved: "The page has these words and numbers"
            case .said: "Somebody said yes to it"
            case .read: "Read it once"
            case .wrong: "The page has another number"
            case .costs: "It costs money"
            }
        }
    }

    enum Price: Equatable {
        case free, plan, unknown, usd(Double)

        var words: String {
            switch self {
            case .free: "free"
            case .plan: "in your plan"
            case .unknown: "no price yet"
            case .usd(let usd): StudioRow.dollars(usd)
            }
        }
    }

    struct Proof: Equatable { let name: String; let url: String; let quote: String }
    /// The wrong number of the sentence and the one that the page has.
    struct Fix: Equatable, Identifiable {
        let part: String
        let wrong: Double
        let right: Double
        var id: String { "\(part)-\(right)" }
    }
    /// A part that did not work, with the reason of the service.
    struct Trouble: Equatable { let part: String; let words: String; let canRepeat: Bool }

    let id: String
    let number: Int
    let say: String
    let sign: Sign
    let line: String
    let picture: String
    /// A shot names a photo of an archive, and nobody took that photo in.
    let lacksPhoto: Bool
    /// The first shot that has no photo.
    let lackingShot: String?
    let price: Price
    let proofs: [Proof]
    let fixes: [Fix]
    /// Why the check does not agree, in plain words, and what it could not compare.
    let problems: [String]
    /// What the voice says, when that is more than another way to write the sentence. Both have to be read.
    let heard: String?
    let trouble: Trouble?
    /// The words that the voice cannot read, as "500 t".
    let needsWords: Bool

    /// "$0", "$0.16", "$0.015"
    static func dollars(_ usd: Double) -> String {
        usd == 0 ? "$0" : (usd * 100).rounded() == usd * 100 ? String(format: "$%.2f", usd) : String(format: "$%.3f", usd)
    }

    static let colors: [ClipsReason] = [.laugh, .chat, .viewers, .game, .laugh, .shout, .sound]
    /// By the number in its name ("s6") and not by its place, so that no card changes its colour when another one goes.
    var tint: ClipsReason { Self.colors[(max(1, Int(id.filter(\.isNumber)) ?? number) - 1) % Self.colors.count] }
}

extension StudioRow {
    /// `isNew`: a hand changed the words and nobody has said yes to them, so no older proof counts.
    init(_ scene: StudioScene, number: Int, of studio: ClipsStudio, isNew: Bool) {
        let video = studio.video, language = video.series.language
        let check = studio.check.scenes.first { $0.scene == scene.id && $0.say == scene.say }
        // The judge can only take a sign away: his doubt is never green, and it does not undo the yes of a person.
        let doubt: String? = check?.read.flatMap { read in
            read.says == "same" || check?.yes == "person" ? nil : read.why.isEmpty ? "The page does not say it like this. Read it once." : read.why
        }
        let needs = studio.needs.filter { $0.scene == scene.id }
        let facts = scene.claims.flatMap(\.facts).compactMap { id in video.facts.first { $0.id == id } }
        let pages: [Proof] = facts.reduce(into: []) { all, fact in
            guard let source = video.sources.first(where: { $0.id == fact.source }) else { return }
            let proof = Proof(name: Self.name(of: source), url: source.url, quote: fact.quote)
            if !all.contains(proof) { all.append(proof) }
        }
        proofs = pages
        let wrong = check.map { Self.fixes(scene, faults: $0.faults, facts: video.facts, language) } ?? []
        fixes = check?.yes == nil ? wrong : []
        // The row has two lines for a reason; a longer one stands whole in the open card too.
        problems = (doubt.map { $0.count > 90 ? [$0] : [] } ?? []) + (check?.yes == nil ? (check?.faults ?? []).map { Self.plain($0.why) } + (check?.open ?? []) : [])
        heard = check?.yes == nil ? check?.heard : nil
        let money = needs.filter { $0.costs == "money" && !$0.isThere }
        price = money.contains { $0.maxUsd == nil } ? .unknown : !money.isEmpty ? .usd(money.compactMap(\.maxUsd).reduce(0, +))
            : needs.contains { $0.costs == "quota" && !$0.isThere } ? .plan : .free

        let first = pages.first.map { pages.count > 1 ? "\($0.name), and \(pages.count - 1) more" : $0.name }
        var sign = Sign.read
        if check?.yes != nil, doubt == nil {
            sign = .said
            line = first ?? "No fact in it"
        } else if !fixes.isEmpty {
            sign = .wrong
            let right = fixes.map(\.right).reduce(into: [Double]()) { if !$0.contains($1) { $0.append($1) } }.prefix(3).map { StudioNumbers.written($0, language) }.joined(separator: " or ")
            line = "The source says \(right), not \(StudioNumbers.written(fixes[0].wrong, language))."
        } else if let doubt, !isNew {
            line = doubt
        } else if scene.claims.isEmpty || first == nil {
            line = "No source says it like this. Read it once."
        } else if check == nil || isNew || scene.hadYes {
            line = "The words are new. Read them once beside the source."
        } else if check?.heard != nil {
            line = "\(Self.otherWords) Read both."
        } else if check?.faults.isEmpty == false {
            line = "The source does not say all of it. Read it once."
        } else if check?.seen == "words" {
            sign = .proved
            line = first ?? ""
        } else {
            line = check?.seen == "numbers" ? "The page has the numbers. Read the words once beside it." : "You check this one. Read it once beside its page."
        }
        // A hand or an eye comes before the money: nobody orders a picture for a sentence that is not right yet.
        if sign == .proved || sign == .said, price != .free { sign = .costs }
        self.sign = sign

        let shots = scene.shots, seconds = needs.first(where: \.isMotion)?.seconds ?? Self.seconds(of: scene)
        let kinds = shots.map { Self.kind(of: $0, seconds: seconds, found: video.found) }
        lacksPhoto = kinds.contains(Self.noPhoto)
        lackingShot = zip(scene.shotIds, kinds).first { $0.1 == Self.noPhoto }?.0
        picture = lacksPhoto ? Self.noPhoto : kinds.count > 1 && Set(kinds).count > 1 ? "\(kinds.count) pictures" : kinds.first ?? "No picture"
        trouble = Self.trouble(needs)
        needsWords = needs.contains { $0.state == "write-as-spoken" }
        id = scene.id
        self.number = number
        say = scene.say
    }

    /// The time that a voice needs, until there is one: 2.7 words in a second, as the service guesses it.
    private static func seconds(of scene: StudioScene) -> Double {
        max(1.2, Double((scene.sayAs ?? scene.say).split(whereSeparator: \.isWhitespace).count) / 2.7)
    }

    /// "usgs.gov, How Much Does a Cloud Weigh?": the title of a page without the name of its site at the end.
    static func name(of source: ClipsStudio.Source) -> String {
        let title = source.title.components(separatedBy: " | ").first?.components(separatedBy: " - ").first?.trimmingCharacters(in: .whitespaces) ?? source.title
        return title.isEmpty ? source.site : "\(source.site), \(title)"
    }

    private static let noPhoto = "A photo is missing"

    private static func kind(of see: ClipsJSON, seconds: Double, found: [ClipsStudio.Found]) -> String {
        switch see["from"]?.string {
        case "found": found.first { $0.id == see["picture"]?.string }.map { "\($0.archive) photo" } ?? noPhoto
        case "drawing": "Drawn here"
        case "made": "Made picture"
        case "motion": "Moving, \(Int(seconds.rounded(.up))) s"
        case "movie": "Own movie"
        default: "Picture"
        }
    }

    private static func trouble(_ needs: [ClipsStudio.Need]) -> Trouble? {
        guard let need = needs.first(where: { ["asks", "no-maker"].contains($0.state) && $0.waitsForModel != true }) else { return nil }
        let what = need.part == "voice" ? "voice" : need.isMotion ? "moving picture" : "picture"
        if need.state == "no-maker" { return Trouble(part: need.part, words: "Nobody makes this \(what) yet. Choose a photo for it.", canRepeat: false) }
        // Nothing was tried yet, so there is nothing to try again: the reason says what is in the way.
        if need.state == "asks", need.orderId == nil, let why = need.why { return Trouble(part: need.part, words: why, canRepeat: false) }
        return Trouble(part: need.part, words: "The \(what) did not work. \(need.why ?? "")".trimmingCharacters(in: .whitespaces), canRepeat: need.isFree)
    }

    // MARK: What the page says

    /// The digits of a claim that no quote has, each with the numbers that the quotes have in their place.
    static func fixes(_ scene: StudioScene, faults: [ClipsStudio.Check.Fault], facts: [ClipsStudio.Fact], _ language: String) -> [Fix] {
        let said = StudioNumbers.found(in: scene.say, language).map(\.value)
        return scene.claims.filter { claim in faults.contains { $0.claim == claim.part } }.flatMap { claim -> [Fix] in
            let quotes = claim.facts.compactMap { id in facts.first { $0.id == id }?.quote }
            let quoted = quotes.flatMap { quote in
                // "11,000 pounds" is one number of an English page, and never an 11 of a Czech one.
                let isEnglish = quote.range(of: #"\d,\d{3}"#, options: .regularExpression) != nil
                return (isEnglish ? [] : StudioNumbers.found(in: quote, language)) + StudioNumbers.found(in: quote, "en")
            }.map(\.value)
            let sum = claim.sum.flatMap { $0.components(separatedBy: "=").last }.flatMap { Double($0.trimmingCharacters(in: .whitespaces)) }
            let known = quoted + [sum].compactMap { $0 }
            let right = sum.map { [$0] } ?? quoted.reduce(into: [Double]()) { if !$0.contains($1), !said.contains($1) { $0.append($1) } }
            return StudioNumbers.found(in: claim.part, language).filter { !known.contains($0.value) }.flatMap { wrong in right.prefix(3).map { Fix(part: claim.part, wrong: wrong.value, right: $0) } }
        }
    }

    /// The sentence with the number of the page in the place of the wrong one, in its words and in what they claim.
    static func fixed(_ scene: StudioScene, _ fix: Fix, _ language: String) -> StudioScene {
        /// The wrong number inside the claim, when the text holds the claim; else its first place.
        let place = { (text: String) -> Int? in
            let found = StudioNumbers.found(in: text, language), wrong = found.indices.filter { found[$0].value == fix.wrong }
            guard let claim = text.range(of: fix.part) else { return wrong.first }
            return wrong.first { claim.lowerBound <= found[$0].range.lowerBound && found[$0].range.upperBound <= claim.upperBound } ?? wrong.first
        }
        let put = { (text: String) -> String in
            guard let place = place(text) else { return text }
            return text.replacingCharacters(in: StudioNumbers.found(in: text, language)[place].range, with: StudioNumbers.written(fix.right, language))
        }
        let say = put(scene.say), cued = scene.sayAs.flatMap { SpeechCue.plain($0) == $0 ? nil : $0 }
        let kept = cued.flatMap { cued in place(scene.say).flatMap { StudioNumbers.renumbered(cued, of: scene.say, at: $0, to: fix.right, language) } }
        let spoken = kept ?? StudioNumbers.spoken(say, language, opening: cued)
        return scene.says(say, as: spoken).claiming(scene.claimFields.map { claim in
            claim["part"]?.string == fix.part ? claim.setting("part", .text(put(fix.part))) : claim
        })
    }

    /// The sentences of the check in the words of this page, by how each one starts. ClipsStudioTests reads the same
    /// sentences from the service, so that a new one is noticed.
    static let plainWords: [(starts: String, says: (String) -> String)] = [
        ("The number ", { "No source for \(word($0, 2))." }),
        ("The voice says another number", { _ in "The voice says another number than the words here." }),
        ("The voice does not say the number ", { "The voice does not say \(rest($0, 7))." }),
        ("The voice says more than is written", { "The voice also says \(quoted($0))." }),
        ("The voice leaves out what is written", { "The voice does not say \(quoted($0))." }),
        ("The voice says other words", { _ in otherWords }),
        ("The page takes itself back", { "The page itself says \(quoted($0)). Take another one." }),
        ("The picture shows ", { "The picture shows \(rest($0, 3).components(separatedBy: ", and no ").first ?? ""), and nothing here says that." }),
        ("The sentence turns ", { _ in "It says \"more than\" where the page says \"less than\", or the other way round." }),
        ("The sentence says ", { "It says \(word($0, 3).trimmingCharacters(in: .punctuationCharacters)), and the page does not." }),
        ("The page says ", { "The page says \(word($0, 3)) there. Read all of it." }),
        ("The unit of ", { "The page has another unit for \(word($0, 3))." }),
        ("The sentence does not say this any more", { _ in "The source was for other words than the sentence has now." }),
        ("The quote of ", { _ in "The page does not have the words that were noted from it." }),
        ("It needs ", { "It needs \(word($0, 2)) pages that say it, and it has \(word($0, 7))." }),
        ("The sum is wrong", { _ in "The sum behind it is wrong." }),
        ("The sum uses a number", { _ in "The sum behind it has a number that no page gives." }),
        ("No quote and no sum gives the number ", { "No page has the number \($0.split(separator: " ").last ?? "")." }),
        ("No quote is as strong as ", { "No page says it as strongly as \($0.split(separator: " ").last ?? "")." }),
        ("\"", { "\($0.split(separator: " ").first ?? "") is a strong word, and no page says it." }),
    ]

    static let otherWords = "The voice says other words than the ones here."

    static func plain(_ why: String) -> String {
        plainWords.first { why.hasPrefix($0.starts) }?.says(why) ?? "The page does not say it like this."
    }

    private static func quoted(_ text: String) -> String {
        let parts = text.split(separator: "\"", omittingEmptySubsequences: false)
        return parts.count > 2 ? "\"\(parts[1])\"" : "something else"
    }

    private static func rest(_ text: String, _ index: Int) -> String { text.split(separator: " ").dropFirst(index).joined(separator: " ") }

    private static func word(_ text: String, _ index: Int) -> String {
        let words = text.split(separator: " ")
        return words.indices.contains(index) ? String(words[index]) : ""
    }
}
