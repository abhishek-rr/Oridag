# Working on Oridag

Read [Maintaining Oridag](docs/maintainer-guide.md) for the run lifecycle and recovery rules. Trace a run by ID across clients. For an intervention, also identify the live attempt.

## Ownership

- Keep workflow validation and default resolution in `packages/schema`. Use `@oridag/schema/browser` for runtime imports from the UI.
- The daemon owns durable state. `Scheduler` requests scheduled runs, `Engine` admits runs and advances steps, and `TaskService` merges attempt notes and publishes artifacts.
- The CLI, web server and Electron main process use the same daemon socket API. Keep shared behavior there. Keep native desktop operations behind preload IPC.

## Desktop launches for the user

When the user asks to open Oridag or to build and run it, use their saved profile at `~/.oridag` by default. Unset `ORIDAG_HOME`, `ORIDAG_SOCKET`, and `ORIDAG_TEST_HIDDEN` for that launch. Run `pnpm build` if requested, then `pnpm desktop`.

- For an empty or fresh test profile, set `ORIDAG_HOME` to a new temporary directory and unset `ORIDAG_SOCKET`. Tell the user the directory so they can reopen it. Never empty an existing profile.
- For a specific profile, set `ORIDAG_HOME` to its existing directory and unset `ORIDAG_SOCKET`. Check that the directory exists before launching. If it is missing, tell the user instead of creating an empty replacement.

## Verification

Keep your own verification separate from the window you open for the user. For manual checks, unset `ORIDAG_SOCKET` and set `ORIDAG_HOME` to a fresh temporary directory **before** starting any client or daemon. An inherited socket can route a test to the user's daemon. Use a disposable project and a fake harness. Stop only your test daemon and remove your temporary data afterward.

Run `pnpm build` before tests that load compiled packages or launch the daemon. Use `pnpm typecheck` and `pnpm test` for package changes. Choose additional checks based on the behavior affected.

- **CLI** — Run `node packages/cli/dist/main.js`. Check human and JSON output, stderr and exit codes. Interrupt streaming commands and check cleanup.
- **Web** — Run `pnpm test:e2e`. Exercise the changed interaction and check the resulting state after reload.
- **Electron** — Keep tests in the background. Run `node apps/desktop/scripts/stage.mjs` then `node apps/desktop/scripts/smoke.mjs`. The smoke test hides its windows and simulates the native dialog. For custom Electron checks, set `ORIDAG_TEST_HIDDEN=1` before launch. Use headless Chromium for web checks. Never bring a test window to the front.
- **Shared behavior** — Compare the same run across the affected clients. For example, start it from the CLI, resolve an intervention in the UI and confirm the CLI shows the outcome.
- **Lifecycle and persistence** — Exercise relevant failure paths such as concurrent submissions, retries with the same request ID, cancellation and restart after a crash. Check durable state and whether work ran more than once.
