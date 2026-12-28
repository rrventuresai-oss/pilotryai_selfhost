# PilotryAI Self-Host

PilotryAI Self-Host is a local-first AI workspace for running one business, or several, on your own machine.

It talks in plain English, keeps each business's chats, notes, jobs, and memories separate, and can use the AI you already have: a Claude or Codex CLI subscription, or your own API keys. There are no extra npm packages to install. Node.js 20+ is enough.

Your files, keys, and commands stay on your computer. The app can also upgrade its own code, run the safety tests, and roll back with Git if something breaks.

## What you can do

- **Run more than one business.** Switch businesses in the sidebar. Chat, Business HQ, scheduled jobs, and memories stay with the business you are working on.
- **Bring your own AI.** Use Claude CLI, Codex CLI, OpenAI, Anthropic, DeepSeek, GLM, Gemini, OpenRouter, or another OpenAI-compatible API.
- **Work with local files and commands.** Point a business at project folders, browse and upload files, and let the agent run commands on your machine.
- **Add plugins and MCP tools.** Drop a JavaScript plugin into `plugins/`, or connect an MCP server over a local command or HTTP URL.
- **Stay reachable.** Optional Telegram chat, a Windows tray icon, scheduled jobs, and auto-start when Windows signs in.
- **Self-upgrade safely.** Core code changes go through a Git checkpoint, automated tests, and automatic rollback if a test fails.

## Quick Start

1. Install [Node.js 20 or newer](https://nodejs.org/) and check with `node -v`.
2. Clone this repository and open the folder.
3. Start the app:

```bash
npm start
```

On Windows you can also double-click `start-pilotryai.bat`, or `start-pilotryai-tray.bat` to run in the system tray.

4. Open [http://127.0.0.1:4789](http://127.0.0.1:4789).
5. Go to **AI Brains** and confirm Claude CLI, Codex CLI, or paste an API key.
6. Use the **Active Business** switcher, then set folders and a mission in **Business HQ**.

Run the safety checks anytime:

```bash
npm test
```

### Optional Windows auto-start

```powershell
npm run install-startup
```

Turn it off later with `npm run uninstall-startup`.

## Self-Host and Cloud

| | **PilotryAI Self-Host** | **PilotryAI Cloud** |
| --- | --- | --- |
| Price | Free | [Free Trial $0](https://pilotryai.com) / Starter $29/mo / Pro $79/mo / Agency $199/mo |
| License | AGPL-3.0 | Hosted service |
| Where it runs | Your Windows or local PC, while the computer is awake | Hosted at [pilotryai.com](https://pilotryai.com) |
| Setup | Node.js, then `npm start` | No setup and no API key needed to start |
| Phone | Use Telegram, or open the local dashboard on the same machine | Works in the phone browser |
| Always on | Runs while your computer is awake | Stays on when your laptop is closed |
| Businesses | Unlimited local businesses | Plan limits apply |
| AI | BYOK or Claude/Codex CLI | Hosted AI included, or bring your own key |
| Plugins | Custom plugins | Custom plugins are a Self-Host feature |
| Files | Local project folders, uploads, and commands | Reads text files only |
| Accounts | One local install | 1 login per account |
| Sync | Local files only | No desktop-to-cloud sync |

Need a hosted workspace that stays on when your laptop is closed? Use [PilotryAI Cloud](https://pilotryai.com).

## Useful folders

- `src/` — server, supervisor, AI router, MCP client, plugin loader, and self-upgrade engine
- `public/` — local web dashboard
- `plugins/` — hot-loadable plugins, including the `business-ops` starter toolkit
- `scripts/` — Windows tray and startup helpers
- `data/` — local memory, missions, schedule, settings, and untracked secrets

## License

PilotryAI Self-Host is free software under the [GNU Affero General Public License v3.0](LICENSE). Copyright (C) 2026 Reed & Reed Ventures LLC.

Hosted PilotryAI Cloud: [https://pilotryai.com](https://pilotryai.com)
