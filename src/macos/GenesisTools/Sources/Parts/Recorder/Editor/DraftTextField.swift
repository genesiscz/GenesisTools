import SwiftUI

/// The kit's field that keeps what is typed, with the editor's limits: a value past `words`' limit is refused aloud
/// through `refuse` and never sent.
struct DraftTextField: View {
    let title: String
    let stored: String
    var words: EditLimits.Words?
    var axis: Axis = .horizontal
    let refuse: (String) -> Void
    let set: (String) -> Void

    var body: some View {
        DraftField(title: title, stored: stored, axis: axis, refusal: { words?.refusal($0) }, refuse: refuse, set: set)
    }
}
