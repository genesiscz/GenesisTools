import Foundation

// MARK: - The open speaker questions of all meetings: the Swift mirror of `questions.queue`
// (src/meetings/lib/service/api.ts, src/meetings/lib/queue/schema.ts). The service orders them and counts their lines;
// the window only shows them. The protocol fixture holds real replies; MeetingsServiceTests decodes them.

/// One open question. A voice that speaks in several meetings is asked about once, and `meetings` names all of them.
struct OpenQuestion: Decodable, Equatable, Identifiable {
    struct Place: Decodable, Equatable {
        let meeting: String
        let title: String
        let start: String
        var project: String?
        /// The open lines there that the answer names or gives a guess.
        let items: Int
    }

    /// `<meeting>/<question>`: the same question has the same key in every read.
    let key: String
    let meeting: String
    let title: String
    let start: String
    var project: String?
    /// The id of the question's row in its meeting.
    let question: String
    let text: String
    /// The open lines that one answer reaches, in all of `meetings`.
    let settles: Int
    let meetings: [Place]

    var id: String { key }
}

struct OpenQuestions: Decodable, Equatable {
    struct Total: Decodable, Equatable {
        let questions: Int
        let settles: Int
        let meetings: Int
    }

    /// All that wait, also the ones a `limit` left out of `questions`.
    let total: Total
    let questions: [OpenQuestion]

    static let none = OpenQuestions(total: .init(questions: 0, settles: 0, meetings: 0), questions: [])
}

extension MeetingsAPI {
    enum QuestionsQueue: MeetingsServiceMethod {
        static let name = "questions.queue"

        struct Params: Codable, Equatable {
            var project: String?
            var limit: Int?
        }

        typealias Result = OpenQuestions
    }
}

/// What the list says about a question.
enum OpenQuestionWords {
    /// The service names a meeting without a title by its id, which says nothing to a reader.
    static func title(_ title: String, meeting: String) -> String {
        title == meeting ? "Untitled meeting" : title
    }

    /// "Names 214 lines", "Names 214 lines in 3 meetings"; nil when the answer names no line that is still open.
    static func reach(_ question: OpenQuestion) -> String? {
        let places = question.meetings.count
        guard question.settles > 0 else { return places > 1 ? "Asked for \(places) meetings" : nil }
        let lines = "Names \(Plural.count(question.settles, "line"))"
        return places > 1 ? "\(lines) in \(Plural.count(places, "meeting"))" : lines
    }

    /// The reach in full: what happens with the lines, and each meeting when there is more than one.
    static func reachDetail(_ question: OpenQuestion, now: Date = Date(), calendar: Calendar = .current) -> String {
        let what = "The lines you hear get the name. The other lines of the voice show it as a guess."
        guard question.meetings.count > 1 else { return what }
        let places = question.meetings.map { place in
            "\(title(place.title, meeting: place.meeting)), \(MeetingsFormat.dayTime(place.start, now: now, calendar: calendar)): \(Plural.count(place.items, "line"))"
        }
        return ([what] + places).joined(separator: "\n")
    }

    /// "250 questions in 59 meetings".
    static func summary(_ total: OpenQuestions.Total) -> String {
        "\(Plural.count(total.questions, "question")) in \(Plural.count(total.meetings, "meeting"))"
    }

    /// "The first 500 of 612 questions."; nil when the list holds all of them.
    static func page(_ answer: OpenQuestions) -> String? {
        guard answer.questions.count < answer.total.questions else { return nil }
        return "The first \(answer.questions.count) of \(Plural.count(answer.total.questions, "question")). The rest follow when these have answers."
    }
}
