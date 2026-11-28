"""Real-time HTTP + RFC 6455 WebSocket chat server using Python standard library."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import mimetypes
import os
import secrets
import sqlite3
import struct
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
DEFAULT_ROOMS = [
    ("general", "General hangout and live conversations"),
    ("random", "Off-topic chat, links, and fun"),
    ("tech", "Code, debugging, and project ideas"),
]
MAX_MESSAGE_LENGTH = 4000
MAX_USERNAME_LENGTH = 32
MAX_ROOM_LENGTH = 32
MAX_WS_PAYLOAD = 64 * 1024  # 64 KiB


class ChatStore:
    """SQLite-backed persistence for chat rooms and messages."""

    def __init__(self, db_path: Path | str) -> None:
        self.db_path = str(db_path)
        self.conn = sqlite3.connect(self.db_path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self._init_schema()

    def _init_schema(self) -> None:
        with self.conn:
            self.conn.execute(
                """
                CREATE TABLE IF NOT EXISTS rooms (
                    name TEXT PRIMARY KEY,
                    topic TEXT NOT NULL DEFAULT '',
                    created_at REAL NOT NULL
                )
                """
            )
            self.conn.execute(
                """
                CREATE TABLE IF NOT EXISTS messages (
                    id TEXT PRIMARY KEY,
                    room TEXT NOT NULL,
                    sender TEXT NOT NULL,
                    color TEXT NOT NULL,
                    text TEXT NOT NULL,
                    reply_to TEXT,
                    reactions TEXT NOT NULL DEFAULT '{}',
                    created_at REAL NOT NULL,
                    edited_at REAL,
                    is_bot INTEGER NOT NULL DEFAULT 0,
                    FOREIGN KEY (room) REFERENCES rooms(name) ON DELETE CASCADE
                )
                """
            )
            self.conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_messages_room_time ON messages(room, created_at)"
            )
            now = time.time()
            for name, topic in DEFAULT_ROOMS:
                self.conn.execute(
                    "INSERT OR IGNORE INTO rooms(name, topic, created_at) VALUES (?, ?, ?)",
                    (name, topic, now),
                )

    def list_rooms(self) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            """
            SELECT r.name, r.topic, r.created_at, COUNT(m.id) AS message_count
            FROM rooms r
            LEFT JOIN messages m ON m.room = r.name
            GROUP BY r.name
            ORDER BY CASE r.name WHEN 'general' THEN 0 WHEN 'random' THEN 1 WHEN 'tech' THEN 2 ELSE 3 END, r.created_at ASC
            """
        ).fetchall()
        return [dict(row) for row in rows]

    def create_room(self, name: str, topic: str = "") -> dict[str, Any]:
        now = time.time()
        with self.conn:
            self.conn.execute(
                "INSERT OR IGNORE INTO rooms(name, topic, created_at) VALUES (?, ?, ?)",
                (name, topic[:140], now),
            )
        row = self.conn.execute(
            "SELECT name, topic, created_at FROM rooms WHERE name = ?",
            (name,),
        ).fetchone()
        return dict(row)

    def room_exists(self, name: str) -> bool:
        row = self.conn.execute("SELECT 1 FROM rooms WHERE name = ?", (name,)).fetchone()
        return row is not None

    def get_messages(self, room: str, limit: int = 80) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            """
            SELECT id, room, sender, color, text, reply_to, reactions, created_at, edited_at, is_bot
            FROM messages
            WHERE room = ?
            ORDER BY created_at DESC
            LIMIT ?
            """,
            (room, limit),
        ).fetchall()
        result = [self._row_to_message(row) for row in reversed(rows)]
        return result

    def add_message(
        self,
        room: str,
        sender: str,
        color: str,
        text: str,
        reply_to: str | None = None,
        is_bot: bool = False,
    ) -> dict[str, Any]:
        msg_id = secrets.token_hex(8)
        now = time.time()
        with self.conn:
            self.conn.execute(
                """
                INSERT INTO messages(id, room, sender, color, text, reply_to, reactions, created_at, is_bot)
                VALUES (?, ?, ?, ?, ?, ?, '{}', ?, ?)
                """,
                (msg_id, room, sender, color, text, reply_to, now, 1 if is_bot else 0),
            )
        return self.get_message(msg_id)  # type: ignore[return-value]

    def get_message(self, msg_id: str) -> dict[str, Any] | None:
        row = self.conn.execute(
            """
            SELECT id, room, sender, color, text, reply_to, reactions, created_at, edited_at, is_bot
            FROM messages WHERE id = ?
            """,
            (msg_id,),
        ).fetchone()
        return self._row_to_message(row) if row else None

    def edit_message(self, msg_id: str, sender: str, new_text: str) -> dict[str, Any] | None:
        now = time.time()
        with self.conn:
            cur = self.conn.execute(
                "UPDATE messages SET text = ?, edited_at = ? WHERE id = ? AND sender = ? AND is_bot = 0",
                (new_text, now, msg_id, sender),
            )
        if cur.rowcount == 0:
            return None
        return self.get_message(msg_id)

    def delete_message(self, msg_id: str, sender: str) -> dict[str, Any] | None:
        existing = self.get_message(msg_id)
        if not existing or existing["sender"] != sender or existing["is_bot"]:
            return None
        with self.conn:
            self.conn.execute("DELETE FROM messages WHERE id = ?", (msg_id,))
        return existing

    def toggle_reaction(self, msg_id: str, emoji: str, user: str) -> dict[str, Any] | None:
        existing = self.get_message(msg_id)
        if not existing:
            return None
        reactions: dict[str, list[str]] = existing["reactions"]
        users = reactions.get(emoji, [])
        if user in users:
            users = [u for u in users if u != user]
        else:
            users = [*users, user]
        if users:
            reactions[emoji] = users
        else:
            reactions.pop(emoji, None)
        with self.conn:
            self.conn.execute(
                "UPDATE messages SET reactions = ? WHERE id = ?",
                (json.dumps(reactions), msg_id),
            )
        return self.get_message(msg_id)

    @staticmethod
    def _row_to_message(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "room": row["room"],
            "sender": row["sender"],
            "color": row["color"],
            "text": row["text"],
            "reply_to": row["reply_to"],
            "reactions": json.loads(row["reactions"] or "{}"),
            "created_at": row["created_at"],
            "edited_at": row["edited_at"],
            "is_bot": bool(row["is_bot"]),
        }

    def close(self) -> None:
        self.conn.close()


@dataclass
class ClientSession:
    """Connected WebSocket client state."""

    client_id: str
    writer: asyncio.StreamWriter
    username: str = "Guest"
    color: str = "#6366f1"
    room: str = "general"
    write_lock: asyncio.Lock = field(default_factory=asyncio.Lock)


def sanitize_room(raw: str) -> str:
    cleaned = "".join(ch for ch in raw.strip().lower() if ch.isalnum() or ch in ("-", "_"))
    return cleaned[:MAX_ROOM_LENGTH] or "general"


def sanitize_username(raw: str) -> str:
    cleaned = " ".join(raw.strip().split())
    return cleaned[:MAX_USERNAME_LENGTH] or "Guest"


def build_ws_frame(opcode: int, payload: bytes = b"") -> bytes:
    """Encode a server-to-client RFC 6455 WebSocket frame (unmasked)."""
    header = bytearray([0x80 | (opcode & 0x0F)])
    length = len(payload)
    if length < 126:
        header.append(length)
    elif length < 65536:
        header.append(126)
        header.extend(struct.pack("!H", length))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", length))
    return bytes(header) + payload


async def read_ws_frame(reader: asyncio.StreamReader) -> tuple[int, bytes] | None:
    """Decode one client-to-server RFC 6455 WebSocket frame."""
    try:
        first_two = await reader.readexactly(2)
    except (asyncio.IncompleteReadError, ConnectionError):
        return None

    b1, b2 = first_two
    opcode = b1 & 0x0F
    masked = bool(b2 & 0x80)
    length = b2 & 0x7F

    if length == 126:
        length = struct.unpack("!H", await reader.readexactly(2))[0]
    elif length == 127:
        length = struct.unpack("!Q", await reader.readexactly(8))[0]

    if length > MAX_WS_PAYLOAD:
        raise ValueError("WebSocket frame exceeds maximum payload size")

    mask_key = await reader.readexactly(4) if masked else b""
    payload = await reader.readexactly(length) if length else b""

    if masked:
        payload = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))

    return opcode, payload


class ChatServer:
    """Combined HTTP static/API and WebSocket real-time chat server."""

    def __init__(self, static_dir: Path, db_path: Path | str) -> None:
        self.static_dir = static_dir.resolve()
        self.store = ChatStore(db_path)
        self.clients: dict[str, ClientSession] = {}
        self.server: asyncio.AbstractServer | None = None
        self.port: int = 0

    async def start(self, host: str = "127.0.0.1", port: int = 8080) -> int:
        self.server = await asyncio.start_server(self.handle_connection, host, port)
        sock = self.server.sockets[0]
        self.port = int(sock.getsockname()[1])
        return self.port

    async def stop(self) -> None:
        for client in list(self.clients.values()):
            try:
                client.writer.close()
            except Exception:
                pass
        self.clients.clear()
        if self.server is not None:
            self.server.close()
            await self.server.wait_closed()
        self.store.close()

    async def send_ws_json(self, client: ClientSession, data: dict[str, Any]) -> None:
        payload = json.dumps(data, separators=(",", ":")).encode("utf-8")
        frame = build_ws_frame(0x1, payload)
        async with client.write_lock:
            try:
                client.writer.write(frame)
                await client.writer.drain()
            except (ConnectionError, RuntimeError):
                pass

    async def broadcast_room(self, room: str, data: dict[str, Any], exclude_id: str | None = None) -> None:
        targets = [c for c in self.clients.values() if c.room == room and c.client_id != exclude_id]
        if targets:
            await asyncio.gather(*(self.send_ws_json(c, data) for c in targets))

    async def broadcast_all(self, data: dict[str, Any]) -> None:
        targets = list(self.clients.values())
        if targets:
            await asyncio.gather(*(self.send_ws_json(c, data) for c in targets))

    def room_users(self, room: str) -> list[dict[str, str]]:
        seen: dict[str, dict[str, str]] = {}
        for c in self.clients.values():
            if c.room == room:
                seen[c.client_id] = {"id": c.client_id, "username": c.username, "color": c.color}
        return sorted(seen.values(), key=lambda u: u["username"].lower())

    async def broadcast_presence(self, room: str) -> None:
        await self.broadcast_room(room, {"type": "presence", "room": room, "users": self.room_users(room)})

    async def handle_connection(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10.0)
        except Exception:
            writer.close()
            return

        lines = raw_head.decode("iso-8859-1", errors="replace").split("\r\n")
        if not lines or " " not in lines[0]:
            writer.close()
            return

        parts = lines[0].split(" ")
        if len(parts) < 2:
            writer.close()
            return
        method, target = parts[0].upper(), parts[1]

        headers: dict[str, str] = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()

        parsed = urlparse(target)
        path = unquote(parsed.path)

        if path == "/ws" and headers.get("upgrade", "").lower() == "websocket":
            await self._handle_websocket(reader, writer, headers, parsed.query)
            return

        content_length = int(headers.get("content-length", "0") or "0")
        body = b""
        if content_length > 0:
            if content_length > MAX_WS_PAYLOAD:
                await self._send_http(writer, 413, "application/json", b'{"error":"Payload too large"}')
                writer.close()
                return
            try:
                body = await reader.readexactly(content_length)
            except asyncio.IncompleteReadError:
                writer.close()
                return

        await self._handle_http(writer, method, path, parsed.query, body)
        writer.close()

    async def _send_http(
        self,
        writer: asyncio.StreamWriter,
        status: int,
        content_type: str,
        body: bytes,
    ) -> None:
        reasons = {
            200: "OK",
            201: "Created",
            400: "Bad Request",
            404: "Not Found",
            405: "Method Not Allowed",
            413: "Payload Too Large",
        }
        reason = reasons.get(status, "OK")
        header = (
            f"HTTP/1.1 {status} {reason}\r\n"
            f"Content-Type: {content_type}\r\n"
            f"Content-Length: {len(body)}\r\n"
            "Cache-Control: no-store\r\n"
            "Connection: close\r\n\r\n"
        ).encode("ascii")
        writer.write(header + body)
        await writer.drain()

    async def _handle_http(
        self,
        writer: asyncio.StreamWriter,
        method: str,
        path: str,
        query: str,
        body: bytes,
    ) -> None:
        if path == "/api/health" and method == "GET":
            payload = json.dumps({"ok": True, "online": len(self.clients)}).encode("utf-8")
            await self._send_http(writer, 200, "application/json; charset=utf-8", payload)
            return

        if path == "/api/rooms" and method == "GET":
            payload = json.dumps({"rooms": self.store.list_rooms()}).encode("utf-8")
            await self._send_http(writer, 200, "application/json; charset=utf-8", payload)
            return

        if path == "/api/rooms" and method == "POST":
            try:
                data = json.loads(body.decode("utf-8"))
            except Exception:
                await self._send_http(writer, 400, "application/json", b'{"error":"Invalid JSON"}')
                return
            name = sanitize_room(str(data.get("name", "")))
            topic = str(data.get("topic", "")).strip()
            room = self.store.create_room(name, topic)
            await self.broadcast_all({"type": "rooms", "rooms": self.store.list_rooms()})
            await self._send_http(
                writer,
                201,
                "application/json; charset=utf-8",
                json.dumps({"room": room}).encode("utf-8"),
            )
            return

        if path.startswith("/api/rooms/") and path.endswith("/messages") and method == "GET":
            room_name = sanitize_room(path[len("/api/rooms/") : -len("/messages")].strip("/"))
            if not self.store.room_exists(room_name):
                await self._send_http(writer, 404, "application/json", b'{"error":"Room not found"}')
                return
            qs = parse_qs(query)
            limit = min(max(int(qs.get("limit", ["80"])[0]), 1), 200)
            msgs = self.store.get_messages(room_name, limit=limit)
            await self._send_http(
                writer,
                200,
                "application/json; charset=utf-8",
                json.dumps({"room": room_name, "messages": msgs}).encode("utf-8"),
            )
            return

        if method != "GET":
            await self._send_http(writer, 405, "application/json", b'{"error":"Method not allowed"}')
            return

        rel = "index.html" if path == "/" else path.lstrip("/")
        candidate = (self.static_dir / rel).resolve()
        if not str(candidate).startswith(str(self.static_dir)) or not candidate.is_file():
            await self._send_http(writer, 404, "text/plain; charset=utf-8", b"Not Found")
            return

        mime, _ = mimetypes.guess_type(str(candidate))
        content_type = mime or "application/octet-stream"
        if content_type.startswith("text/") or content_type in ("application/javascript", "application/json"):
            content_type += "; charset=utf-8"
        await self._send_http(writer, 200, content_type, candidate.read_bytes())

    async def _handle_websocket(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        headers: dict[str, str],
        query: str,
    ) -> None:
        ws_key = headers.get("sec-websocket-key")
        if not ws_key:
            await self._send_http(writer, 400, "text/plain", b"Missing Sec-WebSocket-Key")
            writer.close()
            return

        accept = base64.b64encode(hashlib.sha1((ws_key + WS_MAGIC_GUID).encode("ascii")).digest()).decode("ascii")
        handshake = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
        ).encode("ascii")
        writer.write(handshake)
        await writer.drain()

        qs = parse_qs(query)
        username = sanitize_username(qs.get("username", ["Guest"])[0])
        color = qs.get("color", ["#6366f1"])[0][:16]
        room = sanitize_room(qs.get("room", ["general"])[0])
        if not self.store.room_exists(room):
            room = "general"

        client = ClientSession(
            client_id=secrets.token_hex(6),
            writer=writer,
            username=username,
            color=color,
            room=room,
        )
        self.clients[client.client_id] = client

        await self.send_ws_json(
            client,
            {
                "type": "welcome",
                "client_id": client.client_id,
                "room": client.room,
                "rooms": self.store.list_rooms(),
                "messages": self.store.get_messages(client.room),
                "users": self.room_users(client.room),
            },
        )
        await self.broadcast_presence(client.room)

        try:
            while True:
                frame = await read_ws_frame(reader)
                if frame is None:
                    break
                opcode, payload = frame
                if opcode == 0x8:  # Close
                    async with client.write_lock:
                        writer.write(build_ws_frame(0x8, b""))
                        await writer.drain()
                    break
                if opcode == 0x9:  # Ping -> Pong
                    async with client.write_lock:
                        writer.write(build_ws_frame(0xA, payload))
                        await writer.drain()
                    continue
                if opcode == 0x1:  # Text frame
                    try:
                        event = json.loads(payload.decode("utf-8"))
                    except Exception:
                        continue
                    await self._handle_ws_event(client, event)
        except (ValueError, ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            old_room = client.room
            self.clients.pop(client.client_id, None)
            try:
                writer.close()
            except Exception:
                pass
            await self.broadcast_presence(old_room)

    async def _handle_ws_event(self, client: ClientSession, event: dict[str, Any]) -> None:
        etype = event.get("type")

        if etype == "set_profile":
            client.username = sanitize_username(str(event.get("username", client.username)))
            color = str(event.get("color", client.color)).strip()
            if color.startswith("#") and len(color) in (4, 7):
                client.color = color
            await self.broadcast_presence(client.room)
            return

        if etype == "join_room":
            new_room = sanitize_room(str(event.get("room", "general")))
            if not self.store.room_exists(new_room):
                self.store.create_room(new_room)
                await self.broadcast_all({"type": "rooms", "rooms": self.store.list_rooms()})
            old_room = client.room
            client.room = new_room
            await self.send_ws_json(
                client,
                {
                    "type": "room_history",
                    "room": new_room,
                    "messages": self.store.get_messages(new_room),
                    "users": self.room_users(new_room),
                },
            )
            if old_room != new_room:
                await self.broadcast_presence(old_room)
            await self.broadcast_presence(new_room)
            return

        if etype == "create_room":
            name = sanitize_room(str(event.get("name", "")))
            topic = str(event.get("topic", "")).strip()
            self.store.create_room(name, topic)
            await self.broadcast_all({"type": "rooms", "rooms": self.store.list_rooms()})
            return

        if etype == "typing":
            is_typing = bool(event.get("is_typing", False))
            await self.broadcast_room(
                client.room,
                {
                    "type": "typing",
                    "room": client.room,
                    "client_id": client.client_id,
                    "username": client.username,
                    "is_typing": is_typing,
                },
                exclude_id=client.client_id,
            )
            return

        if etype == "message":
            text = str(event.get("text", "")).strip()
            if not text:
                return
            text = text[:MAX_MESSAGE_LENGTH]
            reply_to = event.get("reply_to")
            if reply_to is not None:
                reply_to = str(reply_to)[:32]
            msg = self.store.add_message(
                room=client.room,
                sender=client.username,
                color=client.color,
                text=text,
                reply_to=reply_to,
            )
            await self.broadcast_room(client.room, {"type": "message", "message": msg})
            await self.broadcast_all({"type": "rooms", "rooms": self.store.list_rooms()})
            await self._maybe_bot_reply(client.room, client.username, text, msg["id"])
            return

        if etype == "edit_message":
            msg_id = str(event.get("id", ""))
            new_text = str(event.get("text", "")).strip()[:MAX_MESSAGE_LENGTH]
            if not msg_id or not new_text:
                return
            updated = self.store.edit_message(msg_id, client.username, new_text)
            if updated:
                await self.broadcast_room(updated["room"], {"type": "message_updated", "message": updated})
            return

        if etype == "delete_message":
            msg_id = str(event.get("id", ""))
            deleted = self.store.delete_message(msg_id, client.username)
            if deleted:
                await self.broadcast_room(deleted["room"], {"type": "message_deleted", "id": msg_id, "room": deleted["room"]})
            return

        if etype == "react":
            msg_id = str(event.get("id", ""))
            emoji = str(event.get("emoji", "")).strip()[:12]
            if not msg_id or not emoji:
                return
            updated = self.store.toggle_reaction(msg_id, emoji, client.username)
            if updated:
                await self.broadcast_room(updated["room"], {"type": "message_updated", "message": updated})

    async def _maybe_bot_reply(self, room: str, sender: str, text: str, reply_id: str) -> None:
        lower = text.lower()
        reply_text: str | None = None
        if lower == "/help" or lower.startswith("@bot"):
            prompt = text[4:].strip() if lower.startswith("@bot") else ""
            if lower == "/help" or prompt in ("", "help"):
                reply_text = (
                    "Available commands: `/help` for commands, `/users` to list online members, "
                    "`/time` for server time, or mention `@bot <message>` to test instant replies."
                )
            elif "ping" in prompt.lower():
                reply_text = f"Pong! Latency is crisp, **{sender}**."
            else:
                reply_text = f"Hey **{sender}**, I heard: `{prompt}` — live WebSockets are working!"
        elif lower == "/users":
            names = ", ".join(u["username"] for u in self.room_users(room)) or "none"
            reply_text = f"Online in `#{room}`: {names}"
        elif lower == "/time":
            reply_text = f"Server time: `{time.strftime('%Y-%m-%d %H:%M:%S')}`"

        if reply_text:
            bot_msg = self.store.add_message(
                room=room,
                sender="PulseBot",
                color="#10b981",
                text=reply_text,
                reply_to=reply_id,
                is_bot=True,
            )
            await self.broadcast_room(room, {"type": "message", "message": bot_msg})


async def run_server(host: str, port: int, db_path: Path) -> None:
    app_dir = Path(__file__).resolve().parent
    server = ChatServer(static_dir=app_dir / "static", db_path=db_path)
    actual_port = await server.start(host, port)
    print(f"Chat app running at http://{host}:{actual_port}", flush=True)
    try:
        await asyncio.Future()
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    finally:
        await server.stop()


def main() -> None:
    parser = argparse.ArgumentParser(description="Real-time WebSocket chat web app")
    parser.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8080")))
    parser.add_argument("--db", default=str(Path(__file__).resolve().parent / "chat.db"))
    args = parser.parse_args()
    try:
        asyncio.run(run_server(args.host, args.port, Path(args.db)))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
