// Same business-level question through each provider's actual prompt transport.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function askOnce(prompt) {
  if (!prompt.includes("ASK_ONCE")) return;
  if (!prompt.includes("oridag-result.json")) throw new Error("missing outcome instructions");
  if (process.env.ORIDAG_ATTEMPT === "1") {
    writeFileSync(join(process.env.ORIDAG_TASK_DIR, "oridag-result.json"),
      JSON.stringify({ status: "blocked", kind: "question", title: "Which release?" }));
  } else if (!prompt.includes("Which release?\nAnswer\nweekly")) {
    throw new Error("missing reply on resume");
  }
}
