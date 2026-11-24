import MemoedStore
import SwiftUI

struct PreparationView: View {
    let plans: [ProtectedStore.LocalPreparationPlan]
    let open: (String) -> Void

    var body: some View {
        if plans.isEmpty {
            ContentUnavailableView("No preparations yet", systemImage: "checklist",
                                   description: Text("Open a memory and choose Use in preparation."))
        } else {
            List(plans) { plan in
                VStack(alignment: .leading, spacing: 7) {
                    Text(plan.title).font(.headline)
                    if !plan.goal.isEmpty { Text(plan.goal) }
                    if plan.needsReviewCount > 0 {
                        Label("\(plan.needsReviewCount) memories need review", systemImage: "exclamationmark.circle")
                            .foregroundStyle(.secondary)
                    }
                    ForEach(Array(plan.sourceIDs.enumerated()), id: \.element) { index, id in
                        Button("Open memory \(index + 1)") { open(id) }
                    }
                }.padding(.vertical, 7)
            }
            .navigationTitle("Preparation")
        }
    }
}
