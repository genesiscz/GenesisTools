import SwiftUI

/// The sign-in alone, over the page of the text.
struct SignInSheet: View {
    let publish: PublishModel

    var body: some View {
        let _ = RenderProbe.hit("clips.signInSheet")
        VStack(alignment: .leading, spacing: 18) {
            SignInForm(publish: publish)
            HStack {
                Spacer()
                Button("Cancel") { publish.cancelSignIn() }.keyboardShortcut(.cancelAction)
                Button("Sign In") { publish.confirmSignIn() }.keyboardShortcut(.defaultAction).disabled(publish.signIn?.isComplete != true || publish.signIn?.job != nil)
            }
        }
        .padding(20)
        .frame(width: 480)
    }
}

private struct SignInForm: View {
    @Bindable var publish: PublishModel
    @State private var showsSetup = false

    var body: some View {
        let _ = RenderProbe.hit("clips.signInForm")
        if let form = publish.signIn {
            VStack(alignment: .leading, spacing: 14) {
                Text(verbatim: "Connect \(form.publisher.title)").font(.title3.weight(.semibold))
                if form.publisher.connectMethods.count > 1 {
                    Picker("Way", selection: Binding(get: { form.method }, set: { publish.signIn?.method = $0 })) {
                        ForEach(form.publisher.connectMethods) { Text(verbatim: $0.title).tag($0.id) }
                    }
                    .pickerStyle(.radioGroup)
                    .labelsHidden()
                }
                if let method = form.publisher.connectMethods.first(where: { $0.id == form.method }) {
                    Text(verbatim: method.about).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    ForEach(method.fields) { field(form, $0) }
                    if let address = method.redirectUrl {
                        HStack(spacing: 6) {
                            Text(verbatim: "Redirect address: \(address)").textSelection(.enabled)
                            Button("Copy") { Clipboard.copy(address) }.buttonStyle(.link)
                        }
                        .font(.callout)
                    }
                }
                if !form.publisher.setup.isEmpty {
                    DisclosureGroup("What you do once at the site", isExpanded: $showsSetup) {
                        VStack(alignment: .leading, spacing: 5) {
                            ForEach(Array(form.publisher.setup.enumerated()), id: \.offset) { index, line in
                                Text(verbatim: "\(index + 1). \(line)").textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .font(.callout)
                        .padding(.top, 4)
                    }
                }
                if let review = form.publisher.capabilities.review {
                    Label(review, systemImage: "info.circle").font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                if let job = form.job {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text(verbatim: job.message ?? "Waiting for you in the browser").foregroundStyle(.secondary)
                    }
                }
                if let failure = form.failure {
                    Label(failure, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.primary, .orange).fixedSize(horizontal: false, vertical: true)
                }
                Text("The login is kept in the vault of this Mac.").font(.callout).foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder private func field(_ form: PublishModel.SignIn, _ field: ClipsPublisher.Method.Field) -> some View {
        let text = Binding(get: { publish.signIn?.values[field.id] ?? "" }, set: { publish.signIn?.values[field.id] = $0 })
        let prompt = Text(form.isSaved(field) ? "Saved" : field.optional ? "Optional" : "")
        VStack(alignment: .leading, spacing: 3) {
            Text(verbatim: field.label)
            Group {
                if field.secret { SecureField(field.label, text: text, prompt: prompt) } else { TextField(field.label, text: text, prompt: prompt) }
            }
            .labelsHidden()
            .textFieldStyle(.roundedBorder)
            if let help = field.help { Text(verbatim: help).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
        }
    }
}
