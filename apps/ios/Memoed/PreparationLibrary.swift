import Foundation
import SwiftUI

// MARK: - Authentic Presentation Helpers for Persisted Plans & Preparations

extension AppServices.Record {
    var isPreparationReference: Bool {
        purpose == .reference || kind == .web
    }

    var preparationOriginSymbol: String {
        if isPreparationReference { return "book.closed" }
        switch kind {
        case .note, .web:
            return purpose == .plan ? "calendar" : "square.and.pencil"
        case .audio:
            return "mic"
        case .photo:
            return isOwnCapture ? "camera" : "photo.on.rectangle"
        case .video:
            return isOwnCapture ? "video" : "film"
        }
    }

    var preparationOriginLabelKey: LocalizedStringKey {
        if isPreparationReference { return "Saved reading" }
        switch kind {
        case .note, .web:
            return purpose == .plan ? "Plan" : "My note"
        case .audio:
            return isOwnCapture ? "My recording" : "Imported audio"
        case .photo:
            return isOwnCapture ? "My photo" : "Imported photo"
        case .video:
            return isOwnCapture ? "My video" : "Imported video"
        }
    }

    /// Trimmed text body when available; `nil` for media records awaiting analysis (photo, video, audio).
    var preparationDisplayText: String? {
        guard let body else { return nil }
        let trimmed = body.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// Accurate localized media/record name shown when a record has no text excerpt (e.g. photo, video, audio).
    var preparationKindDisplayKey: LocalizedStringKey {
        switch kind {
        case .photo:
            return isOwnCapture ? "My photo" : "Imported photo"
        case .video:
            return isOwnCapture ? "My video" : "Imported video"
        case .audio:
            return isOwnCapture ? "My recording" : "Imported audio"
        case .web:
            return "Saved reading"
        case .note:
            return purpose == .plan ? "Plan" : "My note"
        }
    }

    var preparationKindDisplayString: String {
        switch kind {
        case .photo:
            return isOwnCapture ? String(localized: "My photo") : String(localized: "Imported photo")
        case .video:
            return isOwnCapture ? String(localized: "My video") : String(localized: "Imported video")
        case .audio:
            return isOwnCapture ? String(localized: "My recording") : String(localized: "Imported audio")
        case .web:
            return String(localized: "Saved reading")
        case .note:
            return purpose == .plan ? String(localized: "Plan") : String(localized: "My note")
        }
    }
}

extension AppServices.Preparation {
    var isReference: Bool {
        record.isPreparationReference
    }

    var originSymbol: String {
        record.preparationOriginSymbol
    }

    var originLabelKey: LocalizedStringKey {
        record.preparationOriginLabelKey
    }

    var trimmedExcerpt: String {
        excerpt.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var hasTextExcerpt: Bool {
        !trimmedExcerpt.isEmpty
    }
}

extension AppServices.Plan {
    var personalRecords: [AppServices.Record] {
        records.filter { !$0.isPreparationReference }
    }

    var referenceRecords: [AppServices.Record] {
        records.filter(\.isPreparationReference)
    }
}
