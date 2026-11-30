# LARUA Optional Google Apps Script Fallback Relay

LARUA executes **Gmail REST API** (using your session Google OAuth token) and **Twilio REST API** (using server-side environment secrets) **directly from her Node.js backend** whenever those credentials are active.

Deploy this optional Google Apps Script Web App **only** if you want LARUA to retain unattended/offline Gmail execution when your 60-minute browser Google OAuth session token expires or is absent.

## Setup

1. Create a new project at [script.google.com](https://script.google.com) and paste `Code.gs` and `appsscript.json` (enable **Show "appsscript.json" manifest file in editor** in Project Settings).
2. Under **Project Settings -> Script properties**, add:
   - `LARUA_GAS_RELAY_SECRET`: a strong random secret (e.g. `openssl rand -hex 32`)
   - `LARUA_GAS_RELAY_CALLER_ID`: `larua-backend`
   - *(Optional, only if routing SMS via GAS)* `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`
3. Click **Deploy -> New deployment -> Web app**:
   - **Execute as**: `Me`
   - **Who has access**: `Anyone` *(requests are rejected unless signed with `LARUA_GAS_RELAY_SECRET`, timestamped within 5 minutes, and carrying a fresh single-use nonce)*
4. In AI Studio **Settings -> Secrets**, set:
   - `LARUA_GAS_RELAY_URL` = your Web App `/exec` URL (`https://script.google.com/macros/s/.../exec`)
   - `LARUA_GAS_RELAY_SECRET` = the same shared HMAC secret
   - `LARUA_GAS_RELAY_CALLER_ID` = `larua-backend`
