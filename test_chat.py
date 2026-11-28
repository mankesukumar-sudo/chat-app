"""Automated HTTP, WebSocket, and SQLite persistence tests for PulseChat."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import secrets
import sqlite3
import struct
import tempfile
import unittest
from pathlib import Path
from urllib.parse import urlencode

from server import ChatServer, ChatStore, make_dm_room_id, read_ws_frame


def build_masked_ws_frame(opcode: int, payload: bytes) -> bytes:
    """Build a client-to-server masked RFC 6455 frame."""
    header = bytearray([0x80 | (opcode & 0x0F)])
    length = len(payload)
    if length < 126:
        header.append(0x80 | length)
    elif length < 65536:
        header.append(0x80 | 126)
        header.extend(struct.pack("!H", length))
    else:
        header.append(0x80 | 127)
        header.extend(struct.pack("!Q", length))
    mask = secrets.token_bytes(4)
    header.extend(mask)
    masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
    return bytes(header) + masked


class WsTestClient:
    """Minimal asyncio WebSocket client for testing."""

    def __init__(self, port: int, username: str, room: str = "general", user_id: str | None = None) -> None:
        self.port = port
        self.username = username
        self.room = room
        self.user_id = user_id or secrets.token_hex(8)
        self.reader: asyncio.StreamReader
        self.writer: asyncio.StreamWriter

    async def connect(self) -> dict:
        self.reader, self.writer = await asyncio.open_connection("127.0.0.1", self.port)
        key = base64.b64encode(secrets.token_bytes(16)).decode("ascii")
        query = urlencode({"user_id": self.user_id, "username": self.username, "room": self.room})
        req = (
            f"GET /ws?{query} HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{self.port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        ).encode("ascii")
        self.writer.write(req)
        await self.writer.drain()
        raw = await self.reader.readuntil(b"\r\n\r\n")
        assert b"101 Switching Protocols" in raw, raw
        return await self.recv_json()

    async def send_json(self, data: dict) -> None:
        payload = json.dumps(data).encode("utf-8")
        self.writer.write(build_masked_ws_frame(0x1, payload))
        await self.writer.drain()

    async def recv_json(self, timeout: float = 3.0) -> dict:
        frame = await asyncio.wait_for(read_ws_frame(self.reader), timeout=timeout)
        assert frame is not None
        opcode, payload = frame
        assert opcode == 0x1
        return json.loads(payload.decode("utf-8"))

    async def recv_until(self, event_type: str, timeout: float = 3.0) -> dict:
        deadline = asyncio.get_running_loop().time() + timeout
        while True:
            remaining = deadline - asyncio.get_running_loop().time()
            if remaining <= 0:
                raise TimeoutError(f"Did not receive event {event_type!r}")
            msg = await self.recv_json(timeout=remaining)
            if msg.get("type") == event_type:
                return msg

    async def close(self) -> None:
        try:
            self.writer.write(build_masked_ws_frame(0x8, b""))
            await self.writer.drain()
            self.writer.close()
        except Exception:
            pass


async def http_request(port: int, method: str, path: str, body: dict | None = None) -> tuple[int, bytes]:
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    payload = json.dumps(body).encode("utf-8") if body is not None else b""
    headers = (
        f"{method} {path} HTTP/1.1\r\n"
        f"Host: 127.0.0.1:{port}\r\n"
        f"Content-Length: {len(payload)}\r\n"
        "Content-Type: application/json\r\n"
        "Connection: close\r\n\r\n"
    ).encode("ascii")
    writer.write(headers + payload)
    await writer.drain()
    raw = await reader.read()
    writer.close()
    head, _, resp_body = raw.partition(b"\r\n\r\n")
    status = int(head.split(b" ")[1])
    return status, resp_body


class ChatAppTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmpdir.name) / "test_chat.db"
        self.static_dir = Path(__file__).resolve().parent / "static"
        self.server = ChatServer(static_dir=self.static_dir, db_path=self.db_path)
        self.port = await self.server.start("127.0.0.1", 0)

    async def asyncTearDown(self) -> None:
        await self.server.stop()
        self.tmpdir.cleanup()

    async def test_http_static_and_api(self) -> None:
        status, html = await http_request(self.port, "GET", "/")
        self.assertEqual(status, 200)
        self.assertIn(b"PulseChat", html)

        status, health = await http_request(self.port, "GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(health)["ok"])

        status, created = await http_request(
            self.port, "POST", "/api/rooms", {"name": "Design-Team", "topic": "UI review"}
        )
        self.assertEqual(status, 201)
        self.assertEqual(json.loads(created)["room"]["name"], "design-team")

        status, rooms_body = await http_request(self.port, "GET", "/api/rooms")
        self.assertEqual(status, 200)
        names = [r["name"] for r in json.loads(rooms_body)["rooms"]]
        self.assertIn("design-team", names)

    async def test_realtime_chat_reactions_edit_delete_and_bot(self) -> None:
        alice = WsTestClient(self.port, "Alice")
        bob = WsTestClient(self.port, "Bob")

        welcome_a = await alice.connect()
        self.assertEqual(welcome_a["type"], "welcome")
        self.assertEqual(welcome_a["room"], "general")

        welcome_b = await bob.connect()
        self.assertEqual(welcome_b["type"], "welcome")
        self.assertEqual({u["username"] for u in welcome_b["users"]}, {"Alice", "Bob"})

        # Typing indicator
        await alice.send_json({"type": "typing", "is_typing": True})
        typing_evt = await bob.recv_until("typing")
        self.assertEqual(typing_evt["username"], "Alice")
        self.assertTrue(typing_evt["is_typing"])

        # Send message from Alice -> Bob receives it
        await alice.send_json({"type": "message", "text": "Hello Bob!"})
        msg_evt = await bob.recv_until("message")
        msg = msg_evt["message"]
        self.assertEqual(msg["sender"], "Alice")
        self.assertEqual(msg["text"], "Hello Bob!")

        # Reaction toggle
        await bob.send_json({"type": "react", "id": msg["id"], "emoji": "🔥"})
        await bob.recv_until("message_updated")
        updated_evt = await alice.recv_until("message_updated")
        self.assertEqual(updated_evt["message"]["reactions"], {"🔥": [bob.user_id]})

        # Edit own message
        await alice.send_json({"type": "edit_message", "id": msg["id"], "text": "Hello Bob (edited)!"})
        edited_evt = await bob.recv_until("message_updated")
        self.assertEqual(edited_evt["message"]["text"], "Hello Bob (edited)!")
        self.assertIsNotNone(edited_evt["message"]["edited_at"])

        # Bot reply via /help
        await alice.send_json({"type": "message", "text": "/help"})
        bot_evt = await bob.recv_until("message")
        # First message is /help, second is PulseBot reply
        if bot_evt["message"]["sender"] != "PulseBot":
            bot_evt = await bob.recv_until("message")
        self.assertEqual(bot_evt["message"]["sender"], "PulseBot")

        # Delete message
        await alice.send_json({"type": "delete_message", "id": msg["id"]})
        del_evt = await bob.recv_until("message_deleted")
        self.assertEqual(del_evt["id"], msg["id"])

        await alice.close()
        await bob.close()

    async def test_persistence_across_restart(self) -> None:
        alice = WsTestClient(self.port, "Alice")
        await alice.connect()
        await alice.send_json({"type": "message", "text": "Persisted message"})
        await alice.recv_until("message")
        await alice.close()

        await self.server.stop()
        self.server = ChatServer(static_dir=self.static_dir, db_path=self.db_path)
        self.port = await self.server.start("127.0.0.1", 0)

        bob = WsTestClient(self.port, "Bob")
        welcome = await bob.connect()
        texts = [m["text"] for m in welcome["messages"]]
        self.assertIn("Persisted message", texts)
        await bob.close()

    async def test_rename_preserves_message_ownership_and_reactions(self) -> None:
        alice = WsTestClient(self.port, "Alice", user_id="user-alice-1")
        bob = WsTestClient(self.port, "Bob", user_id="user-bob-1")

        welcome_a = await alice.connect()
        self.assertEqual(welcome_a["user_id"], "user-alice-1")
        await bob.connect()

        await alice.send_json({"type": "message", "text": "Before rename"})
        msg_evt = await alice.recv_until("message")
        await bob.recv_until("message")
        msg = msg_evt["message"]
        self.assertEqual(msg["sender"], "Alice")
        self.assertEqual(msg["sender_id"], "user-alice-1")

        # React before rename
        await alice.send_json({"type": "react", "id": msg["id"], "emoji": "👍"})
        react_evt = await alice.recv_until("message_updated")
        await bob.recv_until("message_updated")
        self.assertEqual(react_evt["message"]["reactions"], {"👍": ["user-alice-1"]})

        # Rename Alice via set_profile
        await alice.send_json({"type": "set_profile", "username": "Alicia", "color": "#10b981"})
        presence_evt = await bob.recv_until("presence")
        await alice.recv_until("presence")
        self.assertIn("Alicia", {u["username"] for u in presence_evt["users"]})

        # Toggle same reaction off after rename -> should remove rather than duplicate
        await alice.send_json({"type": "react", "id": msg["id"], "emoji": "👍"})
        unreact_evt = await bob.recv_until("message_updated")
        await alice.recv_until("message_updated")
        self.assertEqual(unreact_evt["message"]["reactions"], {})

        # Bob cannot edit Alice's message
        await bob.send_json({"type": "edit_message", "id": msg["id"], "text": "Hijacked"})

        # Alice can still edit her earlier message after renaming
        await alice.send_json({"type": "edit_message", "id": msg["id"], "text": "Edited as Alicia"})
        edited_evt = await bob.recv_until("message_updated")
        await alice.recv_until("message_updated")
        self.assertEqual(edited_evt["message"]["text"], "Edited as Alicia")

        # Alice can still delete her earlier message after renaming
        await alice.send_json({"type": "delete_message", "id": msg["id"]})
        deleted_evt = await bob.recv_until("message_deleted")
        await alice.recv_until("message_deleted")
        self.assertEqual(deleted_evt["id"], msg["id"])

        await alice.close()
        await bob.close()

    def test_sqlite_migration_and_foreign_keys(self) -> None:
        legacy_db = Path(self.tmpdir.name) / "legacy.db"
        conn = sqlite3.connect(legacy_db)
        with conn:
            conn.execute(
                "CREATE TABLE rooms (name TEXT PRIMARY KEY, topic TEXT NOT NULL DEFAULT '', created_at REAL NOT NULL)"
            )
            conn.execute(
                """
                CREATE TABLE messages (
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
            conn.execute("INSERT INTO rooms(name, topic, created_at) VALUES ('general', 'Topic', 1.0)")
            conn.execute(
                "INSERT INTO messages(id, room, sender, color, text, created_at) VALUES ('m1', 'general', 'OldUser', '#6366f1', 'Legacy', 2.0)"
            )
        conn.close()

        store = ChatStore(legacy_db)
        try:
            fk = store.conn.execute("PRAGMA foreign_keys").fetchone()[0]
            self.assertEqual(fk, 1)
            msgs = store.get_messages("general")
            self.assertEqual(len(msgs), 1)
            self.assertEqual(msgs[0]["sender_id"], "")
            self.assertIsNone(store.edit_message("m1", "", "Should fail"))
            with self.assertRaises(sqlite3.IntegrityError):
                store.add_message("nonexistent-room", "Alice", "#6366f1", "Orphan", sender_id="u1")
        finally:
            store.close()

    async def test_dm_creation_and_receipt_transitions(self) -> None:
        alice = WsTestClient(self.port, "Alice", user_id="user-a")
        bob = WsTestClient(self.port, "Bob", user_id="user-b")
        charlie = WsTestClient(self.port, "Charlie", user_id="user-c")

        await alice.connect()
        await bob.connect()
        welcome_c = await charlie.connect()
        self.assertIn("user-a", {c["user_id"] for c in welcome_c["contacts"]})
        self.assertIn("user-b", {c["user_id"] for c in welcome_c["contacts"]})

        dm_room = make_dm_room_id("user-b", "user-a")
        self.assertEqual(dm_room, "dm:user-a_user-b")

        # Alice opens DM and sends a message while Bob is still in #general
        await alice.send_json({"type": "join_room", "room": dm_room})
        hist_a = await alice.recv_until("room_history")
        self.assertEqual(hist_a["room"], dm_room)

        # Charlie should NOT see Alice-Bob DM in his rooms list
        await charlie.send_json({"type": "join_room", "room": "random"})
        await charlie.recv_until("room_history")
        status, charlie_rooms_raw = await http_request(self.port, "GET", "/api/rooms?user_id=user-c")
        self.assertEqual(status, 200)
        charlie_rooms = [r["name"] for r in json.loads(charlie_rooms_raw)["rooms"]]
        self.assertNotIn(dm_room, charlie_rooms)

        await alice.send_json({"type": "message", "text": "Secret DM hello"})
        sent_evt = await alice.recv_until("message")
        self.assertEqual(sent_evt["message"]["status"], "sent")
        msg_id = sent_evt["message"]["id"]

        # Bob receives the DM message even while in #general, and sends ack_delivered
        dm_recv_b = await bob.recv_until("message")
        self.assertEqual(dm_recv_b["message"]["id"], msg_id)
        self.assertEqual(dm_recv_b["message"]["room"], dm_room)

        await bob.send_json({"type": "ack_delivered", "id": msg_id})
        delivered_evt = await alice.recv_until("receipt_updated")
        self.assertEqual(delivered_evt["id"], msg_id)
        self.assertEqual(delivered_evt["status"], "delivered")

        # Bob opens the DM and sends ack_read -> status transitions to read
        await bob.send_json({"type": "join_room", "room": dm_room})
        hist_b = await bob.recv_until("room_history")
        self.assertEqual([m["text"] for m in hist_b["messages"]], ["Secret DM hello"])

        await bob.send_json({"type": "ack_read", "room": dm_room})
        read_evt = await alice.recv_until("receipt_updated")
        self.assertEqual(read_evt["id"], msg_id)
        self.assertEqual(read_evt["status"], "read")

        # Verify persisted status and offline presence update in SQLite
        persisted = self.server.store.get_message(msg_id)
        self.assertIsNotNone(persisted)
        self.assertEqual(persisted["status"], "read")

        await bob.close()
        contacts_evt = await alice.recv_until("contacts")
        bob_contact = next(c for c in contacts_evt["contacts"] if c["user_id"] == "user-b")
        self.assertFalse(bob_contact["is_online"])

        await alice.close()
        await charlie.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
