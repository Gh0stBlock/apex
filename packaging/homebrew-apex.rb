cask "apex" do
  arch arm: "arm64"

  version "0.5.133"
  sha256 "REPLACE_WITH_RELEASE_ZIP_SHA256"

  url "https://github.com/Gh0stBlock/apex/releases/download/v#{version}/Apex-#{version}-#{arch}-mac.zip",
      verified: "github.com/Gh0stBlock/apex/"
  name "Apex"
  desc "Unified local macOS workspace for Claude Code, OpenAI Codex, and Google Antigravity"
  homepage "https://github.com/Gh0stBlock/apex"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on macos: ">= :ventura"
  depends_on arch: :arm64

  app "Apex.app"

  zap trash: [
    "~/Library/Application Support/Apex",
    "~/Library/Application Support/Relais",
    "~/Library/Caches/com.apex.desktop",
    "~/Library/Preferences/com.apex.desktop.plist",
    "~/Library/Saved Application State/com.apex.desktop.savedState",
  ]

  caveats <<~EOS
    Apex runs locally on your Mac with your own AI provider accounts.
    Optional modules (Agent Chat, iPhone Companion, Delivery, EVM Test Wallet, Jarvis)
    start disabled by default and can be toggled in Settings > Modules.
  EOS
end
