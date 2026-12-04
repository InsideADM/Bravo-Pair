<div align="center">
  <h1>Bravo Pair</h1>
  <p><strong>Standalone WhatsApp Web Pairing &amp; Session Generator for Bravo Bot</strong></p>
  <p>
    <img src="https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 20+" />
    <img src="https://img.shields.io/badge/Baileys-v7.0.1-25D366?style=flat-square&logo=whatsapp&logoColor=white" alt="Baileys v7.0.1" />
    <img src="https://img.shields.io/badge/Express-v4.21-000000?style=flat-square&logo=express&logoColor=white" alt="Express" />
    <img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="License" />
  </p>
</div>

> **Important Note**
>
> This repository is intended strictly for generating session credentials (`BRAVO~` tokens) to connect your own WhatsApp account to your Bravo Bot instance. Do not use this software for spam, bulk messaging, or violating WhatsApp's Terms of Service. Your account may be banned if misused.

---

## Table of Contents

- [Overview](#overview)
- [Features](#features)
- [Project Structure](#project-structure)
- [Installation](#installation)
- [Configuration](#configuration)
- [API Endpoints](#api-endpoints)
- [Main Bot Integration](#main-bot-integration)
- [Deployment Notes](#deployment-notes)
- [License](#license)

---

## Overview

**Bravo Pair** separates authentication and session creation from the main bot runtime. Instead of running an interactive web server inside your bot repository, users pair via phone number pairing code or QR scan here, receive an encoded `BRAVO~` session string directly in their WhatsApp self-chat, and paste that token into the main bot's `SESSION_ID` environment variable.

---

## Features

- **8-Digit Pairing Code Login** — Link devices via phone number without needing a second screen to scan a QR code.
- **QR Code Fallback** — Generate a scannable data-URL QR image when preferred.
- **Zero External Storage Required** — Serializes `creds.json` into a self-contained `BRAVO~<base64>` token (no Mega or third-party cloud uploader needed).
- **Automatic Cleanup** — Removes temporary auth directories immediately after session export or timeout to prevent disk bloat.
- **Isolated Multi-Session Handling** — Creates per-request temporary directories so concurrent pairing requests do not collide.

---

## Project Structure

```text
bravopair/
├── index.js              # Express entry point, static serving, and health check
├── pair.js               # Phone-number pairing code route (/code)
├── qr.js                 # QR code generation route (/qr)
├── sessionExport.js      # Base64 session serializer & temp directory cleanup
├── package.json          # ESM dependencies and start script
└── public/
    └── pair.html         # Web UI for requesting pairing codes and QR logins
