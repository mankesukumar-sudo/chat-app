"""Automated HTTP, WebSocket, and SQLite persistence tests for PulseChat."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import secrets
import struct
import tempfile
import unittest
from pathlib import Path

from server import ChatServer, read_ws_frame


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

    def __init__(self, port: int, username: str, room: str = "general") -> None:
        self.port = port
        self.username = username
        self.room = room
        self.reader: asyncio.StreamReader
        self.writer: asyncio.StreamWriter

    async def connect(self) -> dict:
        self.reader, self.writer = await asyncio.open_connection("127.0.0.1", self.port)
        key = base64.b64encode(secrets.token_bytes(16)).decode("ascii")
        req = (
            f"GET /ws?username={self.username}&room={self.room} HTTP/1.1\r\n"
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
        updated_evt = await alice.recv_until("message_updated")
        self.assertEqual(updated_evt["message"]["reactions"], {"🔥": ["Bob"]})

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


if __name__ == "__main__":
    unittest.main(verbosity=2)
