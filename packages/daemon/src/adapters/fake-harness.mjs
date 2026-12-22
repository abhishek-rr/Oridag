#!/usr/bin/env node
// Scriptable stand-in for a coding agent CLI, used by tests and demos.
// The prompt's lines that start with "@" are directives; everything else is ignored.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const prompt = process.env.ORIDAG_FAKE_PROMPT ?? "";
const attempt = Number(process.env.ORIDAG_ATTEMPT ?? "1");
const taskDir = process.env.ORIDAG_TASK_DIR ?? ".";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dur = (s) => { const m = /^(\d+)(ms|s|m)?$/.exec(s ?? ""); if (!m) return 0; const n = +m[1]; return m[2] === "m" ? n * 60000 : m[2] === "s" ? n * 1000 : n; };

const exit = (code) => process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
const answers = new Map();
const waiters = new Map();
createInterface({ input: process.stdin }).on("line", (l) => {
  try { const a = JSON.parse(l); (waiters.get(a.id) ?? ((x) => answers.set(a.id, x)))(a); } catch {}
});
const ask = (kind, title) => new Promise((resolve) => {
  const id = Math.random().toString(36).slice(2);
  waiters.set(id, resolve);
  out({ type: "ask", id, kind, title });
});

out({ type: "session", id: `fake-${process.pid}` });
// TASK.md and replies may quote directives from earlier attempts.
const instructions = prompt.split("\nYour instructions for this step:\n\n").at(-1);
const lines = instructions.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("@"));
for (const line of lines) {
  const [cmd, ...rest] = line.slice(1).split(" ");
  const arg = rest.join(" ");
  switch (cmd) {
    case "say": out({ type: "message", text: arg }); break;
    case "sleep": await sleep(dur(arg)); break;
    case "append": appendFileSync(join(taskDir, "TASK.md"), arg.replace(/\\n/g, "\n") + "\n"); break;
    case "outcome": {
      const [when, ...json] = rest;
      if (when === "*" || when === String(attempt)) writeFileSync(join(taskDir, "oridag-result.json"), json.join(" "));
      break;
    }
    case "write": case "cwrite": {
      const [p, ...c] = rest;
      const file = cmd === "write" ? join(taskDir, p) : join(process.cwd(), p);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, c.join(" ").replace(/\\n/g, "\n"));
      out({ type: "tool", text: `wrote ${p}` });
      break;
    }
    case "ask": {
      const a = await ask("approval", arg || "Run a command?");
      if (a.decision !== "allow") { out({ type: "message", text: "permission denied" }); await new Promise(() => exit(3)); }
      out({ type: "message", text: "approved" });
      break;
    }
    case "question": {
      const a = await ask("question", arg || "Question?");
      appendFileSync(join(taskDir, "TASK.md"), `Answer: ${a.text ?? ""}\n`);
      break;
    }
    case "fail": out({ type: "message", text: "failing" }); await new Promise(() => exit(Number(arg) || 1));
    case "failuntil": if (attempt < Number(arg)) { out({ type: "message", text: `attempt ${attempt} failing` }); await new Promise(() => exit(1)); } break;
    case "crash": process.kill(process.pid, "SIGKILL"); break;
    case "hang": await new Promise(() => {}); break;
    case "env": out({ type: "message", text: `${arg}=${process.env[arg] ?? ""}` }); break;
    case "stderr": process.stderr.write(arg + "\n"); break;
    case "spam": for (let i = 0; i < Number(arg || 1000); i++) out({ type: "message", text: `line ${i}` }); break;
  }
}
out({ type: "result", ok: true });
exit(0);
