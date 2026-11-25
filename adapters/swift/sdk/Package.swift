// swift-tools-version: 6.4
import PackageDescription
let package = Package(name: "MemoedFirebase", platforms: [.macOS(.v15), .iOS(.v15)],
    products: [.library(name: "MemoedFirebase", targets: ["MemoedFirebase"])],
    dependencies: [.package(url: "https://github.com/firebase/firebase-ios-sdk.git", exact: "13.2.0", traits: [])],
    targets: [.target(name: "MemoedFirebase", dependencies: [
        .product(name: "FirebaseAILogic", package: "firebase-ios-sdk"),
        .product(name: "FirebaseCore", package: "firebase-ios-sdk"),
        .product(name: "FirebaseAppCheck", package: "firebase-ios-sdk"),
        .product(name: "FirebaseAuth", package: "firebase-ios-sdk")
    ]), .testTarget(name: "MemoedFirebaseTests", dependencies: ["MemoedFirebase"])])
