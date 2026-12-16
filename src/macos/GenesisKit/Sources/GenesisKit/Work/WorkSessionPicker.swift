import GenesisKitBase
import SwiftUI

/// Picks who an item names (its assignee, who it waits for): a session of the project, a person the project names, or
/// nobody. This is the plain list that work UX round 4 starts with; its package P6 makes it the real picker (a search
/// field, live sessions first, arrow keys, a typed name).
public struct WorkSessionPicker: View {
    let sessions: [WorkSessionValue]
    let people: [String]
    let current: String?
    let onPick: (String?) -> Void

    public init(sessions: [WorkSessionValue], people: [String], current: String?, onPick: @escaping (String?) -> Void) {
        self.sessions = sessions
        self.people = people
        self.current = current
        self.onPick = onPick
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(sessions) { session in
                    row(session.sessionId, selected: names(session.sessionId)) {
                        WorkSessionName(face: WorkSessionFace(actor: nil, label: session.sessionId, sessions: [session]))
                    }
                }
                ForEach(people, id: \.self) { person in
                    row(person, selected: names(person)) { Text(verbatim: person) }
                }
                if current != nil {
                    row(nil, selected: false) { Text("Nobody") }
                }
            }
            .padding(6)
        }
        .frame(minWidth: 260, maxHeight: 320)
    }

    /// Whether `value` names the worker that is picked now, however either is spelled.
    private func names(_ value: String) -> Bool {
        current.map { WorkFilter.workerKey($0) == WorkFilter.workerKey(value) } ?? false
    }

    /// One choice: the picked one has a check mark, so the choice is not told by a colour alone.
    private func row<Label: View>(_ value: String?, selected: Bool, @ViewBuilder label: () -> Label) -> some View {
        Button { onPick(value) } label: {
            HStack(spacing: 6) {
                Image(systemName: "checkmark")
                    .opacity(selected ? 1 : 0)
                    .accessibilityHidden(true)
                label()
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle(cornerRadius: 6))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
