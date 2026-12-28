# Contributing to PilotryAI Self-Host

Thanks for helping make PilotryAI better. This repository is the free, local-first desktop app.

## Before you start

1. Install [Node.js 20 or newer](https://nodejs.org/).
2. Clone this repository.
3. Run the safety checks:

```bash
npm test
```

There is no `npm install` step. PilotryAI Self-Host uses only Node.js built-in modules.

## How to propose a change

1. Fork the repository and create a branch for your change.
2. Keep the change focused. A small, well-tested fix is easier to review than a large rewrite.
3. Add or update tests in `test/` when behavior changes.
4. Run `npm test` and make sure every test passes.
5. Open a pull request against `main` and describe what changed and why.

## What belongs here

This repository is Self-Host only:

- the local dashboard and supervisor
- plugins, MCP connections, Telegram, and self-upgrades
- tests for the desktop harness

Please do not add hosted billing, account login, or deployment configs for a cloud service.

## Coding notes

- Prefer plain English in user-facing text.
- Keep secrets out of Git. Never commit `data/secrets.json`, `.env`, API keys, or bot tokens.
- Self-upgrades should stay behind tests and Git rollback.

## License

By contributing, you agree that your work is licensed under the GNU Affero General Public License v3.0, the same license as this project.
