# PulseChat

A lightweight, real-time multi-room chat web application built with **Python 3.14** (standard library `asyncio` HTTP + RFC 6455 WebSockets + `sqlite3`) and **HTML/CSS/JavaScript** with zero external dependencies.

## Features
- Real-time messaging over WebSockets (`/ws`)
- Multiple rooms (`#general`, `#random`, `#tech`) plus custom room creation
- Live online user presence list and typing indicators
- Message persistence in SQLite (`chat.db`)
- Reply quoting, emoji reactions, message editing & deletion, message search, and dark/light theme
- Built-in helper bot (`/help`, `/users`, `/time`, `@bot <message>`)

## Run Locally

```powershell
python server.py --port 8080
```

Then open <http://127.0.0.1:8080> in two browser tabs (or share on your LAN with `--host 0.0.0.0`).

## Run Tests

```powershell
python -m unittest test_chat.py -v
```
