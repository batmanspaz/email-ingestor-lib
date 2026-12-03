// #2945 L4a — one place that says which suites need macOS, and why they skip on the Linux CI runner.
// They are NOT optional: on pc-server (darwin) they always run, and `npm run test:darwin` fails if it is not on macOS
// or if a macOS prerequisite (swiftc, sandbox-exec, the firmlink root, tesseract) is missing (tests/platform-guard.test.js).
export const DARWIN = process.platform === 'darwin';
/** Appended to every macOS-only suite name, so a Linux run shows WHY it was skipped. */
export const MACOS_ONLY = '[macOS-only: Apple Vision / sandbox-exec / macOS paths; skipped on Linux CI, required on pc-server via npm run test:darwin]';
