// swift-tools-version: 6.2
import PackageDescription

// Info.plist embedded in the binary so macOS shows the usage strings when the
// helper asks for microphone or speech permission.
let infoPlist = Context.packageDirectory + "/Info.plist"

let package = Package(
    name: "apex-voice",
    platforms: [.macOS(.v26)],
    products: [
        .executable(name: "apex-voice", targets: ["ApexVoice"])
    ],
    dependencies: [
        .package(url: "https://github.com/FluidInference/FluidAudio.git", exact: "0.17.7", traits: [])
    ],
    targets: [
        .executableTarget(
            name: "ApexVoice",
            dependencies: [
                .product(name: "FluidAudio", package: "FluidAudio")
            ],
            linkerSettings: [
                .unsafeFlags(["-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist", "-Xlinker", infoPlist])
            ]
        )
    ],
    swiftLanguageModes: [.v5]
)
