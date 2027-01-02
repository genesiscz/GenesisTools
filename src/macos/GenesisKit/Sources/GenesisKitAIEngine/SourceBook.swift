// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/SourceBook.swift at 2027-01-02T01:04:36+01:00 at commit hash 07b62469e74d5081749d5ae5179b488246cf2efe
import GenesisKitAIBorder

/// One number for each source of a chat. A number is given once and never for another source.
struct SourceBook {
    private(set) var numbers: [SourceRef: Int] = [:]
    private(set) var highest: Int

    /// `atLeast` is the highest number this chat has had, also in answers that are gone now.
    init(_ used: some Sequence<UsedSource>, atLeast: Int = 0) {
        highest = atLeast
        for one in used {
            numbers[one.source] = one.number
            highest = max(highest, one.number)
        }
    }

    mutating func number(of source: SourceRef) -> Int {
        if let number = numbers[source] { return number }
        highest += 1
        numbers[source] = highest
        return highest
    }

    func source(numbered number: Int) -> SourceRef? { numbers.first { $0.value == number }?.key }
}
