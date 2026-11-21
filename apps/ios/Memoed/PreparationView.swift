import SwiftUI

struct PreparationView: View {
    let model: MemoryModel

    var body: some View {
        List {
            if !model.withholdsResults {
                if model.preparation.isEmpty {
                    ContentUnavailableView("No preparation yet", systemImage: "bookmark",
                                           description: Text("Add a memory from your search results to use it here."))
                }
                ForEach(model.preparation) { item in
                    VStack(alignment: .leading, spacing: 8) {
                        Text(item.purpose.label).font(.caption).foregroundStyle(.secondary)
                        Text(item.excerpt).accessibilityIdentifier("preparation.excerpt")
                        if item.corrected { Label("Your correction", systemImage: "pencil") }
                    }
                }
            }
        }
        .navigationTitle("Preparation")
    }
}
