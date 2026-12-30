import Foundation

/// One plain sentence for a person, and everything else behind "Show details". A program says paths, codes and commands; a
/// person needs to know what did not work.
struct PlainWords: Equatable {
    let sentence: String
    /// What the program said, word for word; nil when that is the sentence.
    let detail: String?

    init(_ said: String, instead: String) {
        let text = said.trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.isRaw(text) else {
            (sentence, detail) = (text.isEmpty ? instead : text, nil)
            return
        }
        // The words before the first raw part are often a whole sentence already.
        let head = text.components(separatedBy: "\n")[0].components(separatedBy: ". ")[0].components(separatedBy: ": ")[0].trimmingCharacters(in: .whitespaces)
        let isSentence = !Self.isRaw(head) && head.split(separator: " ").count >= 4
        (sentence, detail) = (isSentence ? head + (head.hasSuffix(".") ? "" : ".") : instead, text)
    }

    /// A path, a command, the name of an error, a code, or far too much.
    static func isRaw(_ text: String) -> Bool {
        text.count > 170 || text.contains("\n") || text.range(of: #"(^|[\s"'(:])(~|\.{0,2})/[^\s/]+/|\btools [a-z]+ |\b[A-Z][A-Za-z]*(Error|Exception)\b|\b(exit|code|errno|signal) ?-?\d+|\bE[A-Z]{4,}\b|[a-z]\.[a-z]+\(|\{"#, options: .regularExpression) != nil
    }

    /// What did not work, by the kind of the job.
    static func failed(_ job: ClipsJob) -> PlainWords {
        let instead = switch job.kind {
        case "clip.export": "The export did not work."
        case "clip.cut": "The clip was not cut."
        case "clip.scan": "The app could not look at this clip."
        case "clip.titles": "The titles were not written."
        case "prepare": "The clips were not made."
        case "recording.open": "The recording could not be read."
        case "recording.measure": "The recording could not be listened to."
        case "recording.read": "His words could not be read to the end."
        case "recording.transcribe": "His words could not be written down."
        case "post.start", "post.due": "The post did not go out."
        case "publisher.connect": "The sign-in did not work."
        case "captions.preview", "captions.pictures", "captions.set": "The captions could not be drawn."
        default: "\(job.label): it did not work."
        }
        let told = PlainWords(job.message ?? "", instead: instead)
        return job.details.map { PlainWords(sentence: told.sentence, detail: $0) } ?? told
    }

    private init(sentence: String, detail: String?) { (self.sentence, self.detail) = (sentence, detail) }
}
