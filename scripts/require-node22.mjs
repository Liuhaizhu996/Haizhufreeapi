const requiredMajor = 22;
const currentVersion = process.versions.node;
const currentMajor = Number(currentVersion.split(".")[0]);

if (!Number.isInteger(currentMajor) || currentMajor < requiredMajor) {
  console.error(`KeyScope requires Node.js ${requiredMajor} or newer. Current Node.js: ${currentVersion}.`);
  console.error("Use Docker, or install Node.js 22 before running npm scripts:");
  console.error("  nvm install 22");
  console.error("  nvm use 22");
  console.error("  npm ci");
  process.exit(1);
}
