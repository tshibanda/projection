import { execSync } from "node:child_process";

// Surfaced in the WorshipToolsSync diagnostic panel so it's obvious at a
// glance whether a running copy is actually on the latest code — several
// rounds of "it's still broken" turned out to be an update that hadn't
// actually been rebuilt/relaunched yet, with no way to tell from the UI.
function getBuildCommit() {
  try {
    return execSync("git rev-parse --short HEAD", { cwd: process.cwd() }).toString().trim();
  } catch {
    return "unknown";
  }
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  env: {
    NEXT_PUBLIC_BUILD_COMMIT: getBuildCommit(),
  },
};

export default nextConfig;
