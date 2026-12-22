---
name: oridag-workflow
description: Create, edit, or troubleshoot Oridag workflow YAML from a conversation. Use when someone wants to automate a task with Oridag, connect agent steps, or fix a workflow validation error.
---

# Author an Oridag workflow

Turn the user's goal into a portable YAML file. Oridag runs a graph of agent prompts on the machine hosting its daemon. Describe the work in prompts. Leave execution to Oridag.

Start with the smallest graph that delivers the result. Ask only about gaps that change the outcome, such as the target repository, the schedule's time zone, or who approves publication. For edits, start from the supplied YAML or `oridag export <workflow-id>`. Preserve unrelated settings and layout.

```yaml
apiVersion: oridag.dev/v1alpha1
kind: Workflow
metadata:
  name: Summarize a document
steps:
  summarize:
    prompt: |
      Read README.md in the project. Summarize the setup instructions
      in artifacts/summary.md. Flag any missing prerequisites.
    outputs:
      summary: { file: artifacts/summary.md }
```

- Each key under `steps` is a step ID. Start with a letter and use letters, digits, underscores or hyphens, up to 64 characters. Each step needs a `prompt`.
- Use `dependsOn: [summarize]` to wait for success. YAML order has no effect. Independent steps can run together and edit the same checkout.
- Oridag supplies shared `TASK.md` notes and the Task folder path. Use notes for context. For a file another step needs, declare an output relative to the Task folder and bind it as an input downstream.
- Omit `triggers` for manual runs. For schedules, variables, file handoffs, or human review, consult the [annotated workflow](references/workflow.yaml). Oridag has no webhook trigger or conditional edges. Explain any gap between a prompt instruction and an enforced rule.
- A project step needs the right folder on the execution host. Use `--dir` at apply time for portable YAML or set an absolute `defaults.workingDirectory`. With no project configured anywhere, the run gets a fresh folder.
- Steps inherit the configured agent unless you set `harness` on a step or in `defaults`. Choices are `claude-code`, `codex` and `kiro`. Tools run with trusted permissions by default. For tool approvals, use `trust: ask` with Claude Code or Codex. Keep credentials out of YAML.

## Check and deliver

Save the file and run `oridag validate <file>` locally. No daemon is needed. Fix diagnostics and validate again. Check that each prompt can access its inputs and produce its outputs on the intended host. Validation does not check agent access or run the steps.

In an Oridag checkout, use `node packages/cli/dist/main.js validate <file>` for a local build. For field details, see `WorkflowDef` in `packages/schema/src/types.ts` and the rules in `packages/schema/src/validate.ts`. If no CLI is available, say the file is unvalidated and give the validation command. A fresh clone includes `./install.sh` for users who want the CLI.

Return the file path, validation result and any setup the user still needs. Offer **Workflows → Import** or `oridag apply -f <file>` with the appropriate project folder. Apply, enable or run only when requested. Before applying, check the target. Without `metadata.id`, apply updates a workflow with the same name.
