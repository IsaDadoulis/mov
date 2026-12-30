# Security Policy

## Supported versions

Only the latest Mov release is supported. Mov follows the **Firefox ESR** security releases and is currently based on **Firefox ESR 153.9.0**.

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Email **issa@movbrowser.com** with:
- what you found and where (a file, a page, a feature)
- steps to reproduce it
- the Mov version (Menu → Help → About Mov)

You'll get a reply within 7 days.

## What belongs where

- **Bugs in Mov's own code** (Pouli Mou, `browser/components/pouli/`, Mov Shield, `browser/components/movshield/`, Mov's settings, branding or build scripts): report to Mov at the address above.
- **Bugs in the underlying Firefox engine** (Gecko, SpiderMonkey, networking, the sandbox): report them to Mozilla through their [bug bounty program](https://www.mozilla.org/security/client-bug-bounty/) as well. Mov picks up Mozilla's fixes with each ESR update.

## Pouli Mou

Pouli's engine (`llama-server.exe`) listens on `127.0.0.1` only and requires a random key that changes each session. The speech recognition engine (`whisper-server.exe`) also listens on `127.0.0.1` only, behind a random secret path. The voice (`pouli-talk.exe`) opens no port.

Reports about anything that could let a web page or another program reach these engines, use the microphone, read Pouli's memory, or make Pouli act without the user's consent are especially welcome.
