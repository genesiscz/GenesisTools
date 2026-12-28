import SwiftUI

// MARK: - Projects

struct MeetingsProjectsPage: View {
    @Bindable var model: MeetingsSettingsModel
    @State private var newProject = ""
    @AppStorage(MeetingsPreferences.Projects.pairOnAssignment.key)
    private var pairOnAssignment = MeetingsPreferences.Projects.PairOnAssignment.ask
    /// Read here once, not in each card: a link to a card hands that card its own request count.
    @ObservedObject private var anchors = NativeSettingsHighlightCenter.shared

    var body: some View {
        MeetingsSettingsFrame(model: model, reads: .preview) { settings in
            let assign = settings.global.assign
            NativeSettingsCard("Manual project assignment", subtitle: "What happens after you choose a project for a meeting.") {
                NativeSettingsSegmented("Pair this meeting's people", identifier: "meetings.projects.pairOnAssignment",
                    options: MeetingsPreferences.Projects.PairOnAssignment.allCases.map { NativeSettingsOption($0, $0.title) },
                    selection: $pairOnAssignment)
                    .disabled(!model.writes)
            }
            NativeSettingsCard("Ask each time", subtitle: "A meeting with no project after its sources link gets one question in the decision inbox, with ranked proposals.") {
                NativeSettingsToggle("Ask about each meeting without a project", identifier: "meetings.assign.ask",
                                     isOn: Binding(get: { assign.ask }, set: { model.set(["global", "assign", "ask"], $0) }))
                    .nativeSettingsIcon("questionmark.bubble", tint: KitHue.ask.ink)
                Divider()
                // Each number carries its unit in its field, so a row's sentence says only what the number decides.
                let slack = assign.calendarSlackMin
                let lookbehind = assign.calendarLookbehindHours ?? MeetingsSettings.Global.Assign.defaultCalendarLookbehindHours
                Group {
                    Text("Questions").kicker()
                    NativeSettingsRow("Look back", detail: "Only a meeting that started within this time gets a question.") {
                        NativeSettingsNumberPicker("Look back (hours)",
                                                   range: MeetingsConfigCatalog.pickerRange(1..<337, showing: assign.lookbackHours),
                                                   identifier: "meetings.assign.lookback",
                                                   suffix: .counted("hour"),
                                                   value: Binding(get: { assign.lookbackHours }, set: { model.set(["global", "assign", "lookbackHours"], $0) }))
                    }
                    .nativeSettingsIcon("clock.arrow.circlepath")
                    NativeSettingsRow("Most proposals", detail: "The ranked projects one question lists.") {
                        NativeSettingsNumberPicker("Most proposals (projects)", range: 1..<21, identifier: "meetings.assign.maxProposals",
                                                   suffix: .counted("project"),
                                                   value: Binding(get: { assign.maxProposals }, set: { model.set(["global", "assign", "maxProposals"], $0) }))
                    }
                    .nativeSettingsIcon("list.number")
                    NativeSettingsRow("Wait for a folder", detail: "The folder question ends when a meeting is in no Wispr folder by then.") {
                        NativeSettingsNumberPicker("Wait for a folder (days)", range: 1..<366, identifier: "meetings.assign.folderWait",
                                                   suffix: .counted("day"),
                                                   value: Binding(get: { assign.folderWaitDays ?? MeetingsSettings.Global.Assign.defaultFolderWaitDays },
                                                                  set: { model.set(["global", "assign", "folderWaitDays"], $0) }))
                    }
                    .nativeSettingsIcon("folder.badge.questionmark")
                    NativeSettingsRow("Retry a failed question", detail: "A question whose post failed is posted again after this time.") {
                        NativeSettingsNumberPicker("Retry a failed question (minutes)", range: 1..<1441, identifier: "meetings.assign.retryFailed",
                                                   suffix: .text("min"),
                                                   value: Binding(get: { assign.retryFailedMin ?? MeetingsSettings.Global.Assign.defaultRetryFailedMin },
                                                                  set: { model.set(["global", "assign", "retryFailedMin"], $0) }))
                    }
                    .nativeSettingsIcon("arrow.clockwise")
                    Divider()
                    Text("Calendar match").kicker()
                    MeetingsCalendarMatchDiagram(slackMin: slack, lookbehindHours: lookbehind)
                    NativeSettingsRow("Calendar slack", detail: "An entry that starts this close to the meeting's start counts as its entry.") {
                        NativeSettingsNumberPicker("Calendar slack (minutes)", range: 0..<121, identifier: "meetings.assign.slack",
                                                   prefix: .text("±"), suffix: .text("min"),
                                                   value: Binding(get: { slack }, set: { model.set(["global", "assign", "calendarSlackMin"], $0) }))
                    }
                    .nativeSettingsIcon("arrow.left.and.right", tint: KitHue.play.ink)
                    NativeSettingsRow("Calendar look-behind", detail: "How far before the meeting the calendar is read. Never less than the slack.") {
                        NativeSettingsNumberPicker("Calendar look-behind (hours)", range: 0..<49, identifier: "meetings.assign.calendarLookbehind",
                                                   suffix: .counted("hour"),
                                                   value: Binding(get: { lookbehind }, set: { model.set(["global", "assign", "calendarLookbehindHours"], $0) }))
                    }
                    .nativeSettingsIcon("calendar.badge.clock", tint: KitHue.play.ink)
                }
                .disabled(!assign.ask)
                if !assign.ask {
                    Text("Turn on asking to change these.").font(.system(size: 11.5)).foregroundStyle(.secondary)
                }
            }

            WouldMatchCard(model: model, projects: settings.projectNames)

            if settings.projectNames.isEmpty {
                NativeSettingsCard {
                    EmptyState(symbol: "folder.badge.plus", text: "No project yet", detail: "A project brings its dictionary, labels and match rules to its meetings.")
                }
            }
            ForEach(settings.projectNames, id: \.self) { name in
                ProjectCard(model: model, name: name, settings: settings,
                            linkRequest: anchors.anchor == ProjectCard.anchor(name) ? anchors.token : 0,
                            linked: ProjectCard.linked(name, center: anchors))
                    .nativeSettingsAnchor("project-\(name)")
            }

            NativeSettingsCard("Exports", subtitle: "Export writes a meeting's note into its project's folder; Export again writes it anew.") {
                NativeSettingsPicker("When the note was edited",
                                     detail: "What Export does when the note holds changes the last export did not write.",
                                     identifier: "meetings.export.ifEdited",
                                     options: [
                                         NativeSettingsOption("beside", "Write the new note beside it", detail: "Your edits stay; the new note gets the date in its name."),
                                         NativeSettingsOption("refuse", "Write nothing and ask", detail: "The window offers Replace."),
                                         NativeSettingsOption("replace", "Replace it", detail: "Your edits in the note are lost."),
                                     ],
                                     selection: Binding(get: { settings.global.export?.ifEdited ?? MeetingsSettings.Global.Export.defaultIfEdited },
                                                        set: { model.set(["global", "export", "ifEdited"], $0) }))
                Divider()
                let marks = ["global", "export", "markUnconfirmed"]
                NativeSettingsToggle("Mark names that nobody confirmed",
                                     detail: "A transcript shows ° after such a name and explains the mark once.",
                                     identifier: "meetings.export.markUnconfirmed",
                                     isOn: Binding(get: { model.settingsRaw?.at(marks) != .bool(false) }, set: { model.set(marks, $0) }))
            }
            .nativeSettingsAnchor("exports")

            NativeSettingsCard("Add a project") {
                HStack {
                    TextField("Project name (letters, digits, . _ -)", text: $newProject)
                        .textFieldStyle(.roundedBorder)
                        .onSubmit(add)
                        // Clears once the project is saved; a refused name stays to be corrected.
                        .onChange(of: settings.projectNames) { _, names in
                            if names.contains(newProject.trimmingCharacters(in: .whitespaces)) { newProject = "" }
                        }
                    Button("Add a project", action: add)
                        .buttonStyle(.bordered).nativeSettingsPointer()
                        .disabled(newProject.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
    }

    private func add() {
        model.addProject(newProject)
    }
}

/// One project as a card that folds. Folded, it shows the name and what the project holds; a click anywhere on the header
/// row opens it. The open state is kept per project across launches; a card with unsaved rules stays open, and a link
/// to its anchor (`project-<name>`, the window's "Edit rules…") opens it.
private struct ProjectCard: View {
    @Bindable var model: MeetingsSettingsModel
    let name: String
    let settings: MeetingsSettings
    /// Changes only when a link names this card (the window's "Edit rules…"), which opens it.
    let linkRequest: Int
    @State private var open: Bool
    @Environment(\.nativeSettingsIndexing) private var indexing

    /// `linked`: a link named this card a moment ago, before the card existed (the page opens on it).
    init(model: MeetingsSettingsModel, name: String, settings: MeetingsSettings, linkRequest: Int, linked: Bool) {
        _model = Bindable(model)
        self.name = name
        self.settings = settings
        self.linkRequest = linkRequest
        // The first frame already has the saved state, so a card does not snap open after the page appears.
        _open = State(initialValue: MeetingsPreferences.openProjects().contains(name) || linked)
    }

    static func anchor(_ name: String) -> String { "project-\(name)" }

    /// A link to this card arrived a moment ago (the window opens the page on it before the card exists).
    static func linked(_ name: String, center: NativeSettingsHighlightCenter) -> Bool {
        guard center.anchor == anchor(name), let at = center.requestedAt else { return false }
        return Date().timeIntervalSince(at) < 10
    }

    var body: some View {
        let unsaved = model.hasUnsavedRules(name)
        // The hidden copy the settings search reads draws every card open, so a rule inside a folded card is found.
        let shown = open || unsaved || indexing
        let summary = ProjectCardSummary.line(name, in: settings)
        NativeSettingsCard {
            GenDisclosure(isExpanded: Binding(get: { shown }, set: { setOpen($0, unsaved: unsaved) }),
                          minHeight: 40, spacing: 14, identifier: "meetings.project.\(name)",
                          accessibilityTitle: "\(name), \(summary)\(unsaved ? ", rules not saved" : "")") {
                rules
            } label: {
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: name).font(.system(size: 13, weight: .semibold))
                    HStack(spacing: 6) {
                        Text(verbatim: summary).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                        if unsaved {
                            Text("· rules not saved, so it stays open").font(.system(size: 11)).foregroundStyle(KitPalette.modified)
                                .lineLimit(1).layoutPriority(-1)
                        }
                    }
                }
                .padding(.vertical, 4)
            }
        }
        .nativeSettingsSearchCard(name, detail: summary)
        .onChange(of: linkRequest) { _, request in
            if request != 0 { setOpen(true, unsaved: unsaved) }
        }
    }

    private func setOpen(_ value: Bool, unsaved: Bool) {
        // Unsaved rules keep the card open: folding them away would hide the Save button.
        guard value || !unsaved, value != open else { return }
        open = value
        if model.writes, !indexing { MeetingsPreferences.setProject(name, open: value) }
    }

    @ViewBuilder
    private var rules: some View {
        let project = settings.projects[name]
        let draft = model.drafts[name] ?? model.savedRules(name, in: settings)
        VStack(alignment: .leading, spacing: 16) {
            Text("Its meetings get its dictionary and labels; a rule below puts a meeting in it.")
                .font(.system(size: 11)).foregroundStyle(.secondary)
            TokenList(title: "Wispr folders", detail: "A Wispr Flow note in one of these folders is this project's.",
                      values: draft.folders, placeholder: "Add a folder",
                      suggest: { try await model.wisprFolderValues() }, identifier: "meetings.project.\(name).wisprFolders") { values in
                model.editDraft(name) { $0.folders = values }
            }
            Divider()
            TokenList(title: "Calendar names", detail: "An overlapping entry in one of these calendars is this project's.",
                      values: draft.calendars, placeholder: "Add a calendar",
                      suggest: { try await model.calendarValues() }, identifier: "meetings.project.\(name).calendars") { values in
                model.editDraft(name) { $0.calendars = values }
            }
            Divider()
            TokenList(title: "Title words", detail: "A meeting whose title holds one of these words is this project's.",
                      values: draft.titleWords, placeholder: "Add a word",
                      suggest: { try await model.titleWordValues() }, identifier: "meetings.project.\(name).titleWords") { values in
                model.editDraft(name) { $0.titleWords = values }
            }
            if model.hasUnsavedRules(name) {
                HStack {
                    Text("The preview above uses these rules; they are not saved yet.").font(.system(size: 11.5)).foregroundStyle(KitPalette.modified)
                    Spacer()
                    // lint-rules-ignore: short list (one settings card per project, its buttons show only with unsaved rules)
                    Button("Discard") { model.discardRules(name) }.buttonStyle(.genHoverPlain())
                    Button("Save rules") { model.saveRules(name) }
                        .buttonStyle(.borderedProminent).nativeSettingsPointer()
                        .disabled(model.isWriting("rules.\(name)"))
                        .keyboardShortcut(.defaultAction)
                }
            }
            Divider()
            TokenList(title: "Labels", detail: "Labels a meeting of this project can carry, to group meetings finer.",
                      values: project?.labels ?? [], placeholder: "Add a label",
                      suggest: { try await model.labelValues() }, identifier: "meetings.project.\(name).labels") { values in
                let old = project?.labels ?? []
                model.changeLabels(name, add: values.filter { !old.contains($0) }, remove: old.filter { !values.contains($0) })
            }
            Divider()
            PeopleList(model: model, project: name, people: project?.match?.people ?? [], projects: settings.projects)
            Divider()
            ExportFolderRow(model: model, project: name, folder: project?.export?.folder)
            Divider()
            EngineProjectSettings(settings: model.engineSettings(project: name))
            Divider()
            NativeSettingsRow("The project", detail: "Rename it everywhere it is named, or remove it; its settings go into a backup first.") {
                HStack(spacing: 8) {
                    RenameProjectButton(model: model, name: name)
                    RemoveProjectButton(model: model, name: name)
                }
            }
        }
        .padding(.trailing, 6)
    }
}

/// "Rename…": a popover with the new name. The field keeps what was typed until the CLI saved the rename.
private struct RenameProjectButton: View {
    @Bindable var model: MeetingsSettingsModel
    let name: String
    @State private var open = false
    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        Button("Rename…") { text = name; open = true }
            .buttonStyle(.bordered).nativeSettingsPointer()
            .disabled(model.isWriting("project.rename.\(name)"))
            .instantTooltip("Rename \(name) in its settings, its pairings and its meetings")
            .popover(isPresented: $open, arrowEdge: .bottom) {
                HStack {
                    TextField("New name (letters, digits, . _ -)", text: $text)
                        .textFieldStyle(.roundedBorder).frame(width: 220)
                        .focused($focused)
                        .onSubmit(rename)
                    Button("Rename", action: rename).keyboardShortcut(.defaultAction).disabled(!changed)
                }
                .padding(12)
                .onAppear { focused = true }
            }
    }

    private var changed: Bool {
        let typed = text.trimmingCharacters(in: .whitespaces)
        return !typed.isEmpty && typed != name
    }

    private func rename() {
        guard changed else { return }
        model.renameProject(name, to: text) { open = false }
    }
}

/// "Remove…" with a confirmation that says where the settings go and what happens to the project's meetings.
private struct RemoveProjectButton: View {
    @Bindable var model: MeetingsSettingsModel
    let name: String
    @State private var asking = false

    var body: some View {
        Button("Remove…", role: .destructive) { asking = true }
            .buttonStyle(.bordered).nativeSettingsPointer()
            .disabled(model.isWriting("project.remove.\(name)"))
            .instantTooltip("Remove \(name); its settings go into a backup first")
            .confirmationDialog("Remove the project \(name)?", isPresented: $asking) {
                Button("Remove", role: .destructive) { model.removeProject(name) }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Its rules, labels, dictionary and pairings go into a backup first. While meetings have it, it stays, and you can then leave them without a project.")
            }
    }
}

/// The people paired with a project, each with where the pairing came from. Unpairing a calendar entry removes its
/// pairings in every project, so its button says how many pairings that is, in how many projects, and how many people
/// leave a project because no other source pairs them.
private struct PeopleList: View {
    @Bindable var model: MeetingsSettingsModel
    let project: String
    let people: [PairedPerson]
    let projects: [String: ProjectSettings]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Paired people").font(.system(size: 13))
            Text("A later meeting with these people proposes this project.").font(.system(size: 11.5)).foregroundStyle(.secondary)
            if people.isEmpty {
                Text("Nobody is paired yet. An answered project question pairs the calendar entry's attendees, and Pair below pairs the people of this project's meetings.")
                    .font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            ForEach(people) { person in
                HStack(alignment: .firstTextBaseline) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: person.label).font(.system(size: 12.5))
                        ProjectPersonDetailsEditor(model: model, project: project, person: person)
                        Text(verbatim: person.pairedBy.map(MeetingsWords.pairedBy).joined(separator: "; "))
                            .font(.system(size: 11)).foregroundStyle(.secondary)
                    }
                    Spacer()
                    MenuButton(items: { unpairItems(person) }) {
                        Text("Unpair…").font(.system(size: 12))
                    }
                    .instantTooltip("Remove this person, or every pairing one calendar entry made")
                }
                .liveRow()
            }
            FromMeetingsList(model: model, project: project)
        }
    }

    private func unpairItems(_ person: PairedPerson) -> [MenuButtonItem] {
        var items: [MenuButtonItem] = [.action("Unpair \(person.name) from \(project)") { model.unpair(person: person, from: project) }]
        for source in person.pairedBy where source.kind == "calendar" {
            guard let entry = source.entryId else { continue }
            let preview = UnpairPreview.of(entry: entry, in: projects)
            let title = source.title.map { "“\($0)”" } ?? "the calendar entry"
            items.append(.action("Unpair every person \(title) paired (\(preview.words))") {
                model.unpair(entry: entry, title: title, preview: preview)
            })
        }
        return items
    }
}

/// The people of the project's meetings (calendar entry, attendance, named speakers) who are not paired with it yet:
/// each with how many of its meetings name them and the newest one, and Pair; "Pair all N" pairs every one. Reading
/// writes nothing; only a click pairs, and its notice has an Undo.
private struct FromMeetingsList: View {
    @Bindable var model: MeetingsSettingsModel
    let project: String

    var body: some View {
        let state = model.meetingPeople[project]
        let people = state?.value ?? []
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text("In this project's meetings, not paired yet").font(.system(size: 12.5, weight: .medium))
                Spacer()
                if people.count > 1 {
                    Button("Pair all \(people.count)") { model.pairFromMeetings(project, people: nil) }
                        .buttonStyle(.bordered).nativeSettingsPointer()
                        .disabled(model.isWriting("pair.\(project).*"))
                        .instantTooltip("Pair every person below with \(project); Undo follows")
                }
            }
            if let failure = state?.failure {
                failure.inline("The people of its meetings did not load") { model.loadMeetingPeople(project) }
            }
            if state?.value == nil, state?.failure == nil {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Reading the people of its meetings…").font(.system(size: 12)).foregroundStyle(.secondary)
                }
            } else if people.isEmpty, state?.failure == nil {
                Text("Nobody else: everyone its meetings name is paired, or no meeting has this project yet.")
                    .font(.system(size: 12)).foregroundStyle(.secondary)
            }
            ForEach(people) { person in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: person.label).font(.system(size: 12.5)).lineLimit(1)
                        Text(verbatim: Self.seen(person)).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer(minLength: 8)
                    LiveButton(tooltip: "Pair \(person.name) with \(project); Undo follows",
                               enabled: !model.isWriting("pair.\(project).\(person.id)")) {
                        model.pairFromMeetings(project, people: [person])
                    } label: {
                        Text("Pair").font(.system(size: 12, weight: .medium)).padding(.horizontal, 8).padding(.vertical, 3)
                    }
                }
                .liveRow()
                .accessibilityElement(children: .combine)
                .accessibilityAction(named: "Pair \(person.name)") { model.pairFromMeetings(project, people: [person]) }
            }
        }
        .padding(.top, 6)
        .onAppear { model.ensureMeetingPeople(project) }
    }

    /// "In 3 meetings · last: Shop sync, 4 Nov 2026".
    static func seen(_ person: MeetingsAPI.ProjectsMeetingPeople.Person) -> String {
        let when = MeetingsFormat.date(person.last.start).map { $0.formatted(date: .abbreviated, time: .omitted) }
        let title = person.last.title.isEmpty ? "Untitled meeting" : person.last.title
        return "In \(Plural.count(person.meetings, "meeting")) · last: \([title, when].compactMap { $0 }.joined(separator: ", "))"
    }
}

/// The last 20 meetings: the projects the saved rules match, and the drafts' when they differ. Each row offers what
/// to do: Confirm (no project, one match), Update (another project than the match), a menu (several matches), a check
/// (it has the match), and on every row a project menu to set it by hand. A change has an Undo and updates its row in
/// place while the list reads again.
private struct WouldMatchCard: View {
    @Bindable var model: MeetingsSettingsModel
    let projects: [String]

    var body: some View {
        NativeSettingsCard("Would match", subtitle: "The last 20 meetings against the rules below, while you edit them.") {
            if let failure = model.preview.failure {
                failure.inline("The matches did not load") { model.loadPreview() }
            }
            if let rows = model.preview.value {
                if rows.isEmpty {
                    Text("No meeting yet.").font(.system(size: 12)).foregroundStyle(.secondary)
                }
                ForEach(rows) { row in
                    WouldMatchRow(model: model, row: row, projects: projects)
                }
            } else if model.preview.failure == nil {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Matching the recent meetings…").font(.system(size: 12)).foregroundStyle(.secondary)
                }
            }
        }
    }
}

private struct WouldMatchRow: View {
    @Bindable var model: MeetingsSettingsModel
    let row: MatchPreviewRow
    let projects: [String]

    private var title: String { row.title.isEmpty ? "Untitled meeting" : row.title }

    var body: some View {
        let busy = model.isSettingProject(row)
        HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: title).font(.system(size: 12.5)).lineLimit(1)
                HStack(spacing: 6) {
                    Text(verbatim: "has \(row.project ?? "no project")").foregroundStyle(.tertiary)
                    Text(verbatim: row.now.isEmpty ? "matches none" : "matches \(row.now.joined(separator: ", "))")
                        .foregroundStyle(.secondary)
                    if row.changed {
                        Image(systemName: "arrow.right").font(.system(size: 9)).foregroundStyle(KitPalette.modified).accessibilityHidden(true)
                        Text(verbatim: row.draft.isEmpty ? "none" : row.draft.joined(separator: ", "))
                            .fontWeight(.semibold).foregroundStyle(KitPalette.modified)
                            .accessibilityLabel("with your edit: \(row.draft.isEmpty ? "none" : row.draft.joined(separator: ", "))")
                    }
                }
                .font(.system(size: 11)).lineLimit(1)
            }
            Spacer(minLength: 8)
            action(busy: busy)
            MenuButton(items: { projectItems }) {
                HStack(spacing: 3) {
                    Image(systemName: "folder").font(.system(size: 11))
                    Image(systemName: "chevron.down").font(.system(size: 8, weight: .semibold))
                }
                .foregroundStyle(.secondary).padding(.horizontal, 4).padding(.vertical, 3)
            }
            .instantTooltip("Set the project of “\(title)” by hand")
            .accessibilityLabel("Project of \(title)")
            .disabled(busy)
        }
        .liveRow()
    }

    @ViewBuilder
    private func action(busy: Bool) -> some View {
        switch WouldMatchAction.of(row) {
        case .none:
            EmptyView()
        case .matches(let project):
            Image(systemName: "checkmark.circle.fill").font(.system(size: 13)).foregroundStyle(KitPalette.added)
                .instantTooltip("It is in \(project), as the rules say")
                .accessibilityLabel("It is in \(project), as the rules say")
        case .confirm(let project):
            LiveButton(tooltip: "Put “\(title)” in \(project); Undo follows", enabled: !busy, pressable: true) {
                model.setMeetingProject(row, to: project)
            } label: {
                Text("Confirm").font(.system(size: 12, weight: .medium)).padding(.horizontal, 8).padding(.vertical, 3)
            }
        case .update(let from, let to):
            LiveButton(tooltip: "Move “\(title)” from \(from) to \(to), as the rules say; Undo follows", enabled: !busy, pressable: true) {
                model.setMeetingProject(row, to: to)
            } label: {
                Text("Update").font(.system(size: 12, weight: .medium)).padding(.horizontal, 8).padding(.vertical, 3)
            }
        case .choose(let matched):
            MenuButton(items: {
                matched.map { project in .action("Put it in \(project)", checked: project == row.project) { model.setMeetingProject(row, to: project) } }
            }) {
                HStack(spacing: 3) {
                    Text("Choose").font(.system(size: 12, weight: .medium))
                    Image(systemName: "chevron.down").font(.system(size: 8, weight: .semibold))
                }
                .padding(.horizontal, 6).padding(.vertical, 3)
            }
            .instantTooltip("The rules match \(Plural.count(matched.count, "project")): pick one")
            .disabled(busy)
        }
    }

    private var projectItems: [MenuButtonItem] {
        var items: [MenuButtonItem] = projects.map { project in
            .action(project, checked: project == row.project) { model.setMeetingProject(row, to: project) }
        }
        items.append(.divider)
        items.append(.action("No project", checked: row.project == nil) { model.setMeetingProject(row, to: nil) })
        return items
    }
}

/// "Export folder": the folder Export writes to, a field that completes folders from a typed path, and the system's
/// folder panel.
private struct ExportFolderRow: View {
    @Bindable var model: MeetingsSettingsModel
    let project: String
    let folder: String?
    @State private var typed = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Export folder").font(.system(size: 13))
            Text("Where Export writes this project's meeting notes. Type a path (~ is your home folder) or choose one.")
                .font(.system(size: 11.5)).foregroundStyle(.secondary)
            HStack(spacing: 8) {
                if let folder {
                    PathLabel(path: folder, font: .system(size: 11, design: .monospaced), showIcons: false)
                    Button("Clear") { model.clearExportFolder(project) }.buttonStyle(.genHoverPlain())
                } else {
                    Text("Asks on the first export").font(.system(size: 12)).foregroundStyle(.secondary)
                }
            }
            HStack(alignment: .top, spacing: 8) {
                AutocompleteFolderField("A folder, ~/ for home", text: $typed, label: "Export folder of \(project)",
                                        identifier: "meetings.project.\(project).exportFolder") { path in
                    model.setExportFolder(project, path: path)
                    typed = ""
                }
                .frame(maxWidth: 320)
                Button("Choose…") { model.chooseExportFolder(project) }.buttonStyle(.bordered).nativeSettingsPointer()
            }
        }
    }
}

/// A list of short values: each a chip with a remove button, and a field that adds on Return. With `suggest`, the
/// field completes from those values (`AutocompleteField`) and still takes a typed value.
struct TokenList: View {
    let title: String
    let detail: String?
    let values: [String]
    let placeholder: String
    var suggest: (@Sendable () async throws -> [AutocompleteValue])?
    /// The field's accessibility identifier (`tools control act --by-identifier`, a snapshot's `--autocomplete-open`).
    var identifier: String?
    let commit: ([String]) -> Void
    @State private var text = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.system(size: 13))
            if let detail { Text(detail).font(.system(size: 11.5)).foregroundStyle(.secondary) }
            FlowChips(values: values) { value in commit(values.filter { $0 != value }) }
            field
                // Clears once the saved list holds the value; a refused write keeps it in the field.
                .onChange(of: values) { _, now in
                    if now.contains(text.trimmingCharacters(in: .whitespaces)) { text = "" }
                }
        }
    }

    @ViewBuilder
    private var field: some View {
        if let suggest {
            AutocompleteField(placeholder, text: $text, lazyItems: suggest, allowsFreeText: true,
                              hides: { item in values.contains { $0.caseInsensitiveCompare(item.title) == .orderedSame } },
                              label: "\(title): \(placeholder.lowercased())", identifier: identifier) { choice in
                add(choice.text)
            }
            .frame(maxWidth: 320)
        } else {
            TextField(placeholder, text: $text)
                .textFieldStyle(.roundedBorder).frame(maxWidth: 260)
                .onSubmit { add(text) }
                .onExitCommand { text = "" }
        }
    }

    private func add(_ typed: String) {
        let value = typed.trimmingCharacters(in: .whitespaces)
        guard !value.isEmpty, !values.contains(value) else {
            text = ""
            return
        }
        text = value
        commit(values + [value])
    }
}

private struct FlowChips: View {
    let values: [String]
    let remove: (String) -> Void

    var body: some View {
        if values.isEmpty {
            Text("None").font(.system(size: 12)).foregroundStyle(.tertiary)
        } else {
            WrapLayout(spacing: 6, lineSpacing: 6) {
                ForEach(values, id: \.self) { value in
                    HStack(spacing: 4) {
                        Text(verbatim: value).font(.system(size: 12))
                        IconButton(systemName: "xmark", tooltip: "Remove \(value)", size: 8) { remove(value) }
                    }
                    .padding(.leading, 8).padding(.trailing, 2).padding(.vertical, 1)
                    .background(.white.opacity(0.07), in: Capsule())
                }
            }
        }
    }
}

// MARK: - Dictionary

/// The words `recorder cut-fillers` cuts out of a transcript in the meeting language, in its two levels.
private struct FillersCard: View {
    @Bindable var model: MeetingsSettingsModel
    let language: String
    let fillers: MeetingsSettings.Language.Fillers?

    var body: some View {
        NativeSettingsCard("Filler words", subtitle: "What cutting the fillers of a recording removes, for a meeting held in \(MeetingsLanguage.name(language)).") {
            TokenList(title: "Sounds", detail: "Never real words (ehm, um): cut by default.",
                      values: fillers?.sounds ?? [], placeholder: "Add a sound") { values in write("sounds", values) }
            Divider()
            TokenList(title: "Words", detail: "Fillers that are also real words (jako, like): cut only with the option for all fillers.",
                      values: fillers?.words ?? [], placeholder: "Add a word") { values in write("words", values) }
        }
    }

    private func write(_ level: String, _ values: [String]) {
        model.set(["languages", language, "fillers", level], values, done: "Filler \(level) for \(language): \(values.joined(separator: ", "))")
    }
}

struct MeetingsDictionaryPage: View {
    @Bindable var model: MeetingsSettingsModel
    @State private var type = "fix"
    @State private var value = ""
    @State private var substitution = ""
    @State private var meaning = ""
    @State private var spoken = ""
    @State private var caseSensitive = false
    @State private var editing: DictionaryEntry?
    /// The entry an Add or Save sent: the form clears once the dictionary holds it, so a refusal keeps it.
    @State private var pending = SentDraft<DictionaryFormDraft>()

    var body: some View {
        MeetingsSettingsFrame(model: model, reads: .dictionary) { settings in
            NativeSettingsCard("Scope", subtitle: "A project's dictionary applies over the global one in its meetings.") {
                NativeSettingsPicker("Dictionary", identifier: "meetings.dictionary.scope",
                                     options: [NativeSettingsOption("", "Global")] + settings.projectNames.map { NativeSettingsOption($0, $0) },
                                     selection: Binding(get: { model.dictionaryScope ?? "" }, set: { clear(); model.dictionaryScope = $0.isEmpty ? nil : $0 }))
            }

            NativeSettingsCard("Test a phrase", subtitle: "Type a sentence as a transcript would have it; the result is what this dictionary makes of it.") {
                TextField("A sentence with a word it gets wrong", text: Binding(get: { model.phrase }, set: { model.testPhrase($0) }))
                    .textFieldStyle(.roundedBorder)
                if let result = model.phraseResult, !model.phrase.trimmingCharacters(in: .whitespaces).isEmpty {
                    Text(verbatim: result.text).font(.system(size: 13, weight: .medium)).textSelection(.enabled)
                    if result.fired.isEmpty, result.suggestions.isEmpty {
                        Text("No entry changes this phrase.").font(.system(size: 11.5)).foregroundStyle(.secondary)
                    }
                    ForEach(result.fired) { entry in
                        Text(verbatim: "\(entry.type) · \(entry.value)\(entry.substitution.map { " → \($0)" } ?? "")")
                            .font(.system(size: 11.5)).foregroundStyle(.secondary)
                    }
                    ForEach(result.suggestions, id: \.self) { suggestion in
                        Text(verbatim: "“\(suggestion.heard)” is close to \(suggestion.value) (\(Int(suggestion.score * 100)) %): a transcript asks about it")
                            .font(.system(size: 11.5)).foregroundStyle(KitPalette.modified)
                    }
                }
            }

            Button("Preview edited entry on the lines above") {
                let entry = SavedDictionaryEntry(type: type, value: value,
                    substitution: type == "fix" || type == "abbr" ? substitution : nil,
                    spoken: type == "term" ? MeetingsDictionaryRules.spokenForms(spoken) : nil,
                    meaning: type == "term" && !meaning.isEmpty ? meaning : nil,
                    caseSensitive: type == "fix" ? caseSensitive : nil)
                model.testPhrase(model.phrase, entry: entry)
            }.disabled(!canSave || model.phrase.isEmpty)

            MeetingDictionaryPreview(model: model, entry: SavedDictionaryEntry(type: type, value: value,
                substitution: type == "fix" || type == "abbr" ? substitution : nil,
                spoken: type == "term" ? MeetingsDictionaryRules.spokenForms(spoken) : nil,
                meaning: type == "term" && !meaning.isEmpty ? meaning : nil,
                caseSensitive: type == "fix" ? caseSensitive : nil), valid: canSave)

            FillersCard(model: model, language: settings.global.language, fillers: settings.meetingLanguage?.fillers)
                .nativeSettingsAnchor("fillers")
            if let raw = model.settingsRaw { MeetingsConfigCard(model: model, section: MeetingsConfigCatalog.wordSuggestions(raw)) }

            NativeSettingsCard(editing == nil ? "Add an entry" : "Edit \(editing?.value ?? "")") {
                NativeSettingsSegmented("Type", identifier: "meetings.dictionary.type", options: [
                    NativeSettingsOption("fix", "Fix", detail: "A word the transcript gets wrong, and its right spelling."),
                    NativeSettingsOption("abbr", "Abbreviation", detail: "Expanded where it is said; the expansion holds the abbreviation (MOP (…))."),
                    NativeSettingsOption("term", "Term", detail: "A word to know: the rules match it, and its meaning can follow its first mention."),
                    NativeSettingsOption("keep", "Keep", detail: "A word that is right as heard and is never asked about."),
                ], selection: $type)
                HStack {
                    TextField(type == "abbr" ? "Abbreviation" : type == "fix" ? "As heard" : "Word", text: $value)
                        .textFieldStyle(.roundedBorder)
                    if type == "fix" || type == "abbr" {
                        TextField(type == "fix" ? "Right spelling" : "Expansion", text: $substitution).textFieldStyle(.roundedBorder)
                    }
                    if type == "term" {
                        TextField("Meaning (optional)", text: $meaning).textFieldStyle(.roundedBorder)
                    }
                }
                if type == "term" {
                    TextField("Spoken forms, comma separated (optional): how people say it", text: $spoken)
                        .textFieldStyle(.roundedBorder)
                }
                if type == "fix" {
                    Toggle("Match only this letter case", isOn: $caseSensitive)
                        .toggleStyle(.checkbox).nativeSettingsPointer()
                        .instantTooltip("Off: the fix matches the word in any letter case")
                }
                HStack {
                    if editing != nil {
                        Button("Cancel") { clear() }.buttonStyle(.genHoverPlain()).keyboardShortcut(.cancelAction)
                    }
                    Spacer()
                    Button(editing == nil ? "Add" : "Save") {
                        let draft = formDraft
                        // An entry is keyed by its value: a renamed one replaces the old one in the same write.
                        model.addEntry(type: draft.type, value: draft.value, substitution: draft.substitution,
                                       spoken: draft.spoken, meaning: draft.meaning,
                                       caseSensitive: draft.caseSensitive, replacing: editing?.value)
                        pending.send(draft)
                    }
                    .buttonStyle(.borderedProminent).nativeSettingsPointer()
                    .disabled(!canSave)
                }
            }

            NativeSettingsCard("Entries", subtitle: entriesSubtitle) {
                if let failure = model.dictionary.failure {
                    failure.inline("The dictionary did not load") { model.loadDictionary() }
                }
                let entries = model.dictionary.value?.entries ?? []
                if entries.isEmpty, model.dictionary.value != nil {
                    Text("No entry yet.").font(.system(size: 12)).foregroundStyle(.secondary)
                }
                ForEach(entries) { entry in
                    HStack(spacing: 8) {
                        Text(verbatim: entry.type).font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary).frame(width: 36, alignment: .leading)
                        Text(verbatim: entry.value).font(.system(size: 12.5))
                        if let substitution = entry.substitution {
                            Text(verbatim: "→ \(substitution)").font(.system(size: 12.5)).foregroundStyle(.secondary).lineLimit(1)
                        }
                        Spacer()
                        if let level = entry.level, model.dictionaryScope != nil, !level.hasPrefix("project") {
                            Text("global").font(.system(size: 11)).foregroundStyle(.tertiary)
                        } else {
                            IconButton(systemName: "pencil", tooltip: "Edit \(entry.value)") { edit(entry) }
                            IconButton(systemName: "trash", tooltip: "Remove \(entry.value) (Undo follows)") { model.removeEntry(entry) }
                        }
                    }
                    .liveRow()
                }
            }
        }
        .onChange(of: model.dictionary.value?.entries ?? []) { _, entries in
            if pending.clears(form: formDraft, saved: { sent in entries.contains(where: sent.isSaved(as:)) }) { clear() }
        }
    }

    /// The form as a save sends it.
    private var formDraft: DictionaryFormDraft {
        DictionaryFormDraft(type: type, value: value.trimmingCharacters(in: .whitespaces),
                            substitution: substitution.trimmingCharacters(in: .whitespaces),
                            meaning: meaning.trimmingCharacters(in: .whitespaces),
                            spoken: MeetingsDictionaryRules.spokenForms(spoken), caseSensitive: caseSensitive,
                            scope: model.dictionaryScope)
    }

    private var entriesSubtitle: String {
        let count = model.dictionary.value?.entries.count ?? 0
        return model.dictionaryScope.map { "\(Plural.count(count, "entry", "entries")): the global ones, then \($0)'s." }
            ?? "\(Plural.count(count, "entry", "entries")) in the global dictionary."
    }

    private var canSave: Bool {
        let trimmed = value.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else { return false }
        if type == "fix" { return !substitution.trimmingCharacters(in: .whitespaces).isEmpty }
        if type == "abbr" { return MeetingsDictionaryRules.expansionHolds(trimmed, substitution) }
        return true
    }

    private func edit(_ entry: DictionaryEntry) {
        pending.reset()
        editing = entry
        type = entry.type
        value = entry.value
        substitution = entry.substitution ?? ""
        meaning = entry.meaning ?? ""
        spoken = (entry.spoken ?? []).joined(separator: ", ")
        caseSensitive = entry.caseSensitive == true
    }

    private func clear() {
        pending.reset()
        editing = nil
        value = ""
        substitution = ""
        meaning = ""
        spoken = ""
        caseSensitive = false
    }
}

/// The caller's meeting is selected on open. The picker also works when Settings opens on its own.
private struct MeetingDictionaryPreview: View {
    @Bindable var model: MeetingsSettingsModel
    let entry: SavedDictionaryEntry
    let valid: Bool
    @State private var result: PhraseTest?
    @State private var failure: MeetingsCLI.Failure?
    @State private var busy = false
    @State private var task: Task<Void, Never>?
    private var meeting: String { model.dictionaryPreviewMeetings.selection }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            NativeSettingsPicker("Preview meeting", identifier: "meetings.dictionary.previewMeeting",
                options: model.dictionaryPreviewMeetings.options, selection: $model.dictionaryPreviewMeetings.selection)
            Button("Preview draft on this meeting") { preview() }
                .buttonStyle(.genHoverPlain()).disabled(!valid || meeting.isEmpty || busy)
                .instantTooltip("Show the source lines this draft entry would change, without saving it")
            if busy { ProgressView("Checking the meeting's lines…").controlSize(.small) }
            if let failure { NoticePill(text: failure.sentence, more: failure.detail, tone: .error) }
            if let lines = result?.lines {
                DictionaryChangedLines(lines: lines, totalChanged: result?.totalChanged)
            }
        }.font(.system(size: 12))
        .onChange(of: entry) { _, _ in clear() }
        .onChange(of: meeting) { _, _ in clear() }
        .onChange(of: model.dictionaryScope) { _, _ in clear() }
        .onDisappear { task?.cancel() }
        .task {
            do {
                let meetings = try await MeetingsWindowModel.overviewRead(days: MeetingsPreferences.days(.standard)).run(service: model.service).meetings
                guard !Task.isCancelled else { return }
                model.dictionaryPreviewMeetings.receive(meetings)
            }
            catch { if !Task.isCancelled { failure = asFailure(error) } }
        }
    }

    private func clear() { task?.cancel(); result = nil; failure = nil; busy = false }
    private func preview() {
        guard !meeting.isEmpty else { return }
        busy = true; result = nil; failure = nil
        task = Task {
            defer { if !Task.isCancelled { busy = false } }
            do {
                let json = String(decoding: try JSONEncoder().encode(entry), as: UTF8.self)
                let read = MeetingsRead<PhraseTest>.service(MeetingsAPI.DictionaryTest.self,
                    .init(entry: entry, phrase: model.phrase, project: model.dictionaryScope, meeting: meeting),
                    orRun: ["dictionary", "test", model.phrase, "--json", "--entry", json, "--meeting", meeting]
                        + (model.dictionaryScope.map { ["--project", $0] } ?? []))
                let answer = try await read.run(service: model.service)
                guard !Task.isCancelled else { return }; result = answer
            } catch { if !Task.isCancelled { failure = asFailure(error) } }
        }
    }
}

struct DictionaryChangedLines: View {
    let lines: [PhraseTest.Line]
    /// The service lists a bounded number of lines; this counts all of them.
    var totalChanged: Int? = nil
    private var total: Int { max(totalChanged ?? lines.count, lines.count) }
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(total == 0 ? "This draft changes no source line." : "Changes \(Plural.count(total, "source line"))")
            ForEach(lines, id: \.index) { line in
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(line.startSec.map(MeetingsFormat.clock) ?? "Untimed") · \(line.speaker)").foregroundStyle(.secondary)
                    Text(verbatim: line.before)
                    Text(verbatim: "→ \(line.after)").foregroundStyle(KitPalette.added)
                }.textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }
            if total > lines.count {
                Text(Plural.count(total - lines.count, "more line")).foregroundStyle(.secondary)
            }
        }.font(.system(size: 12))
    }
}

/// The dictionary's own checks the page makes before a save, the same as the schema's
/// (src/utils/transcribe/dictionary.ts `wholeWord`), so Save is never enabled for an entry the CLI refuses.
enum MeetingsDictionaryRules {
    /// An abbreviation's expansion holds the abbreviation as a whole word: "MOP (…)" holds MOP, "MOPsuffix" does not.
    static func expansionHolds(_ abbreviation: String, _ expansion: String) -> Bool {
        guard !abbreviation.isEmpty else { return false }
        let pattern = "(?<![\\p{L}\\p{N}])\(NSRegularExpression.escapedPattern(for: abbreviation))(?![\\p{L}\\p{N}])"
        return expansion.range(of: pattern, options: .regularExpression) != nil
    }

    /// The spoken forms typed as one line: "zus tent, zu stand" is two forms.
    static func spokenForms(_ text: String) -> [String] {
        text.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }
}

/// What `projects unpair --entry` changes, in every project (the CLI's `removeEntryPairings`): each pairing the entry
/// made goes, and a person no other source pairs leaves that project.
struct UnpairPreview: Equatable {
    let pairings: Int
    let projects: Int
    let leaving: Int

    static func of(entry: String, in projects: [String: ProjectSettings]) -> UnpairPreview {
        var pairings = 0, touched = 0, leaving = 0
        for settings in projects.values {
            let paired = (settings.match?.people ?? []).filter { person in
                person.pairedBy.contains { $0.kind == "calendar" && $0.entryId == entry }
            }
            guard !paired.isEmpty else { continue }
            touched += 1
            pairings += paired.count
            leaving += paired.filter { person in
                person.pairedBy.allSatisfy { $0.kind == "calendar" && $0.entryId == entry }
            }.count
        }
        return UnpairPreview(pairings: pairings, projects: touched, leaving: leaving)
    }

    /// "3 pairings in 2 projects; 2 people leave their project".
    var words: String {
        let left = leaving == 0 ? "nobody leaves a project" : "\(Plural.count(leaving, "person", "people")) \(leaving == 1 ? "leaves" : "leave") a project"
        return "\(Plural.count(pairings, "pairing")) in \(Plural.count(projects, "project")); \(left)"
    }
}

/// The dictionary form as an Add or Save sends it (trimmed, as the dictionary stores it), with the scope it saves in.
/// The form clears once the entries hold this entry and the form still shows it (`SentDraft`): a refused write, or a
/// reload that holds an older entry with the same value, must not wipe what the user types now.
struct DictionaryFormDraft: Equatable {
    var type: String
    var value: String
    var substitution: String
    var meaning: String
    var spoken: [String]
    var caseSensitive: Bool
    var scope: String?

    /// Whether `entry` is this draft saved: its type and value, the fields its type keeps, and the scope's level.
    func isSaved(as entry: DictionaryEntry) -> Bool {
        guard entry.type == type, entry.value == value else { return false }
        if scope != nil, let level = entry.level, !level.hasPrefix("project") { return false }
        switch type {
        case "fix": return (entry.substitution ?? "") == substitution && (entry.caseSensitive ?? false) == caseSensitive
        case "abbr": return (entry.substitution ?? "") == substitution
        case "term": return (entry.meaning ?? "") == meaning && (entry.spoken ?? []) == spoken
        default: return true
        }
    }
}

private struct ProjectPersonDetailsEditor: View {
    let model: MeetingsSettingsModel
    let project: String
    let person: PairedPerson
    @Environment(\.rowLive) private var rowLive
    @State private var editing = false
    @State private var role = ""
    @State private var aliases = ""
    var body: some View {
        LiveButton(live: editing || rowLive, tooltip: nil, pressable: true) {
            role = person.role ?? ""; aliases = (person.aliases ?? []).joined(separator: ", "); editing = true
        } label: {
            Text("Role: \(person.role ?? "unknown") · Aliases: \((person.aliases ?? []).joined(separator: ", "))")
                .foregroundStyle(.tint)
        }
        .accessibilityIdentifier("meetings.projects.person.details.\(person.id)")
        .popover(isPresented: $editing) {
            Form {
                TextField("Role", text: $role)
                TextField("Aliases, comma separated", text: $aliases)
                Text("Leave an unknown role empty.").font(.caption).foregroundStyle(.secondary)
                Button("Save") {
                    model.setPersonDetails(project: project, person: person, role: role, aliases: aliases.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty })
                    editing = false
                }.keyboardShortcut(.defaultAction)
            }.padding(16).frame(width: 340)
        }
    }
}
