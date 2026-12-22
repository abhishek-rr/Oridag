import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { isRecord, parseJson } from "./adapters/json.js";

export type BlockRequest = {
  status: "blocked";
  kind: "approval" | "question" | "waiting";
  title: string;
  url?: string;
  artifact?: string;
};

type Outcome = BlockRequest | { status: "succeeded" } | { status: "failed"; error: string };
const MAX_BYTES = 16 * 1024;

function validate(value: unknown): Outcome {
  if (!isRecord(value)) throw new Error("expected one JSON object");
  const only = (...keys: string[]) => {
    for (const key of Object.keys(value)) {
      if (key !== "status" && !keys.includes(key)) throw new Error(`unexpected field ${JSON.stringify(key)}`);
    }
  };
  const text = (field: string, input: unknown) => {
    if (typeof input !== "string" || !input.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(input))
      throw new Error(`${field} must be nonempty text without control characters`);
    return input.trim();
  };
  const { status, error, kind, title, url, artifact } = value;
  if (status === "succeeded") {
    only();
    return { status };
  }
  if (status === "failed") {
    only("error");
    return { status, error: text("error", error) };
  }
  if (status !== "blocked") throw new Error("status must be succeeded, failed or blocked");
  only("kind", "title", "url", "artifact");
  if (kind !== "approval" && kind !== "question" && kind !== "waiting")
    throw new Error("blocked requires kind approval, question or waiting");
  const request: BlockRequest = { status, kind, title: text("title", title) };
  if (url !== undefined) {
    const link = text("url", url);
    const parsed = URL.parse(link);
    if (!/^https?:\/\/[^/]/i.test(link) || /[\s\\]/.test(link) || !parsed || parsed.username || parsed.password)
      throw new Error("url must be an absolute HTTP(S) URL without credentials");
    request.url = link;
  }
  if (artifact !== undefined) {
    if (typeof artifact !== "string" || !artifact.startsWith("artifacts/") || /[\\\x00-\x1f]/.test(artifact)
      || artifact.split("/").some(part => !part.trim() || part === "." || part === "..")
      || /^artifacts\/\.(unfinished|conflicts)(\/|$)/.test(artifact))
      throw new Error("artifact must be a relative file path under artifacts/");
    request.artifact = artifact;
  }
  return request;
}

/** Only consult the current attempt's file after a successful provider exit. */
export function readOutcome(taskDir: string): Outcome {
  const file = join(taskDir, "oridag-result.json");
  try {
    if (!lstatSync(taskDir).isDirectory()) throw new Error("expected a private task directory");
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return { status: "succeeded" }; // Older agents rely on the exit status.
    if (!info.isFile()) throw new Error("expected a regular file, no symbolic links");
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("expected a regular file up to 16 KiB");
      const bytes = Buffer.alloc(stat.size + 1);
      if (readSync(fd, bytes) !== stat.size) throw new Error("file changed while reading");
      return validate(parseJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, stat.size))));
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    throw new Error(`Invalid oridag-result.json: ${error instanceof Error ? error.message : String(error)}`);
  }
}
