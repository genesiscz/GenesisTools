import AppKit

/// Words that nobody finds in the dictionary of this Mac. Captions that a machine wrote are wrong there most often: a name, a
/// word that he swallowed. A person says of each one that it is right, or writes the right one.
@MainActor
enum WordDoubts {
    static let most = 6
    private static let rightKey = "clips.words.right"

    struct Doubt: Identifiable, Equatable {
        let word: ClipsSpoken
        /// The word without its marks.
        let text: String
        let count: Int
        let guess: String?
        var id: String { text.lowercased() }
    }

    /// The first ones that play, each word once. Nil: this Mac has no dictionary for the language.
    static func find(in words: [ClipsSpoken], language: String?, defaults: UserDefaults) -> [Doubt]? {
        let checker = NSSpellChecker.shared
        guard let language, checker.availableLanguages.contains(language) else { return nil }
        let right = Set(defaults.stringArray(forKey: rightKey) ?? [])
        var found: [Doubt] = [], seen: Set<String> = []
        for word in words {
            let text = word.text.trimmingCharacters(in: .punctuationCharacters.union(.symbols)), key = text.lowercased()
            guard text.count > 2, text.allSatisfy(\.isLetter), !right.contains(key), seen.insert(key).inserted, isUnknown(text, language, checker) else { continue }
            let all = words.filter { $0.text.trimmingCharacters(in: .punctuationCharacters.union(.symbols)).lowercased() == key }.count
            found.append(Doubt(word: word, text: text, count: all, guess: checker.guesses(forWordRange: NSRange(location: 0, length: (text as NSString).length), in: text, language: language, inSpellDocumentWithTag: 0)?.first))
            if found.count == most { break }
        }
        return found
    }

    static func isRight(_ text: String, defaults: UserDefaults) {
        let known = defaults.stringArray(forKey: rightKey) ?? []
        // The newest ones stay when the list is long.
        if !known.contains(text.lowercased()) { defaults.set(Array((known + [text.lowercased()]).suffix(2000)), forKey: rightKey) }
    }

    private static func isUnknown(_ text: String, _ language: String, _ checker: NSSpellChecker) -> Bool {
        ([text] + spoken(text, language)).allSatisfy { checker.checkSpelling(of: $0, startingAt: 0, language: language, wrap: false, inSpellDocumentWithTag: 0, wordCount: nil).location != NSNotFound }
    }

    /// How a spoken word is written in a book: "vostrej" is "ostrý", "jinýho" is "jiného". Speech is no mistake.
    static func spoken(_ text: String, _ language: String) -> [String] {
        guard language == "cs" else { return [] }
        let word = text.lowercased()
        var forms = [word]
        if word.hasPrefix("vo") { forms.append(String(word.dropFirst())) }
        let ends = [("ýho", "ého"), ("ýmu", "ému"), ("ej", "ý"), ("ý", "é"), ("ejch", "ých"), ("ejma", "ými"), ("ama", "ami"), ("ma", "mi"), ("s", ""), ("ej", "í")]
        return forms + forms.flatMap { form in ends.compactMap { form.hasSuffix($0.0) ? form.dropLast($0.0.count) + $0.1 : nil } }
    }
}
