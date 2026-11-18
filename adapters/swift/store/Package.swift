// swift-tools-version: 6.4
import PackageDescription
let package = Package(name: "MemoedStore", platforms: [.macOS(.v26), .iOS(.v26)],
    products: [.library(name: "MemoedStore", targets: ["MemoedStore"])],
    targets: [.systemLibrary(name: "CSQLite", pkgConfig: "sqlite3"),
              .target(name: "MemoedStore", dependencies: ["CSQLite"], linkerSettings: [.linkedLibrary("sqlite3")]),
              .testTarget(name: "MemoedStoreTests", dependencies: ["MemoedStore", "CSQLite"])])
