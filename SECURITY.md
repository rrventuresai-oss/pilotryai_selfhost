# Security Policy

## Supported versions

Security fixes are applied to the latest `main` branch of PilotryAI Self-Host.

## Report a vulnerability

Please email **pilotryai@rrventuresai.com** with:

- a short description of the issue
- steps to reproduce it
- the version or commit you tested
- any suggested fix, if you have one

Please do not open a public GitHub issue for security reports.

We will acknowledge the report and work on a fix. Please give us a reasonable amount of time to investigate before any public disclosure.

## Local safety notes

PilotryAI Self-Host is designed to run on your own computer:

- The dashboard listens on `127.0.0.1` by default.
- API keys and Telegram tokens are stored in local files under `data/`, which Git ignores.
- The agent can read project files and run local commands you allow. Only point it at folders you trust.
