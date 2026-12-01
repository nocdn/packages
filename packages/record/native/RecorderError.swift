import Foundation

enum RecorderError: Error, LocalizedError {
    case message(String)
    case permission(String)

    var errorDescription: String? {
        switch self {
        case .message(let message):
            return message
        case .permission(let message):
            return message
        }
    }
}
