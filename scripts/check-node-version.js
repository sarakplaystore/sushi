// Sushi requires Node.js 22. Fail early with a clear, actionable message
// instead of a cryptic syntax error from Next.js (which uses modern syntax
// like ?? that old Node cannot parse).
// Written in ES3-compatible syntax so it runs on very old Node.js too.
var major = parseInt(process.versions.node.split(".")[0], 10);
if (major < 22) {
  console.error("");
  console.error("Sushi requires Node.js 22 or newer.");
  console.error("You have Node.js " + process.version + " (major " + major + ").");
  console.error("");
  console.error("Install Node.js 22, then re-run:");
  console.error("  Debian/Ubuntu: curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs");
  console.error("  macOS:         brew install node@22");
  console.error("  Or use nvm:    nvm install 22 && nvm use 22");
  console.error("");
  process.exit(1);
}
