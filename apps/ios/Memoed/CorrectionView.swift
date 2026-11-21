import SwiftUI

struct CorrectionView: View {
    @Environment(\.dismiss) private var dismiss
    let model: MemoryModel
    let editor: MemoryModel.Editor
    @State private var text = ""
    private var needsEvidence: Bool {
        editor.evidence != nil && (model.withholdsResults || model.editorNeedsCurrentEvidence)
    }

    var body: some View {
        let placeholder: LocalizedStringKey = editor.evidence == nil ? "Write here" : "Enter the correction"
        NavigationStack {
            Form {
                if needsEvidence {
                    Text("Search again before saving a correction.").foregroundStyle(.secondary)
                } else if let evidence = editor.evidence {
                    Section("Current excerpt") { Text(evidence.excerpt) }
                }
                TextField(placeholder, text: $text, axis: .vertical)
                    .lineLimit(5...14)
                    .disabled(model.saving)
                    .accessibilityIdentifier("memory.editor.text")
                if let message = model.editorMessage { Text(message).foregroundStyle(.secondary) }
            }
            .navigationTitle(editor.evidence == nil ? Text("New memory") : Text("Correct memory"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(model.saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { await model.save(text, editor: editor) } }
                        .disabled(model.saving || needsEvidence ||
                                  text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("memory.editor.save")
                }
            }
        }
        .interactiveDismissDisabled(model.saving)
    }
}
