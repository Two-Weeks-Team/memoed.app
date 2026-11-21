import SwiftUI

struct OriginalView: View {
    @Environment(\.dismiss) private var dismiss
    let item: MemoryModel.Opened

    var body: some View {
        NavigationStack {
            ScrollView {
                Text(item.text)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding()
                    .accessibilityIdentifier("memory.original.text")
            }
            .navigationTitle("Original")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() }.accessibilityIdentifier("memory.original.done") }
        }
    }
}
