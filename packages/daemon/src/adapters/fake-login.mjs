// Test stand-in for a harness's `login` command. It behaves like `claude auth login` run without a terminal:
// prints a sign-in URL, offers to take a pasted code, and exits 0 once signed in.
// ORIDAG_FAKE_SIGNED_OUT_FILE is the "signed out" marker; signing in removes it.
// The code "ok" signs in; any other code fails. ORIDAG_FAKE_LOGIN_AUTO_MS signs in by itself after that delay,
// like a browser redirect reaching the CLI's local callback.
import { rmSync } from "node:fs";
import { createInterface } from "node:readline";

const marker = process.env.ORIDAG_FAKE_SIGNED_OUT_FILE;
const done = () => { if (marker) rmSync(marker, { force: true }); console.log("Login successful."); process.exit(0); };
console.log("Opening browser to sign in…");
console.log("If the browser didn't open, visit:");
console.log("https://login.example.invalid/oauth/authorize?state=test");
process.stdout.write("Paste code here if prompted > ");
const auto = Number(process.env.ORIDAG_FAKE_LOGIN_AUTO_MS ?? 0);
if (auto > 0) setTimeout(done, auto);
createInterface({ input: process.stdin }).on("line", (l) => {
  if (l.trim() === "ok") done();
  else { console.error("Invalid code. Run the login again."); process.exit(1); }
});
