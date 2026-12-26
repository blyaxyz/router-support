from __future__ import annotations

import asyncio
import codecs
import pty
import struct
import termios
import tty
import logging
import os
import secrets
import signal
import time

from fastapi import APIRouter, Depends, HTTPException, Request, WebSocket, WebSocketDisconnect

from backend.auth import require_engineer
from backend.event_log import record_event
from backend.schemas import TerminalTicketResponse

router = APIRouter(tags=["terminal"])

logger = logging.getLogger("uvicorn.error")


class TerminalTickets:
    def __init__(self):
        self.items: dict[str, tuple[str, int, float]] = {}

    def issue(self, router_uuid: str, session_id: int) -> str:
        now = time.monotonic()
        self.items = {ticket: value for ticket, value in self.items.items() if value[2] > now}
        ticket = secrets.token_urlsafe(32)
        self.items[ticket] = (router_uuid, session_id, now + 30)
        return ticket

    def consume(self, ticket: str) -> tuple[str, int] | None:
        item = self.items.pop(ticket, None)
        if not item or item[2] <= time.monotonic():
            return None
        return item[0], item[1]


@router.post(
    "/api/routers/{router_uuid}/terminal/ticket",
    response_model=TerminalTicketResponse,
    dependencies=[Depends(require_engineer)],
)
async def create_terminal_ticket(router_uuid: str, request: Request):
    # Validate access and active session before issuing a browser credential.
    session_id, _ = await asyncio.to_thread(
        request.app.state.session_manager.terminal_spec, router_uuid
    )
    ticket = request.app.state.terminal_tickets.issue(router_uuid, session_id)
    return TerminalTicketResponse(ticket=ticket)


@router.websocket("/api/terminal/{ticket}")
async def terminal_socket(websocket: WebSocket, ticket: str):
    grant = websocket.app.state.terminal_tickets.consume(ticket)
    if not grant:
        await websocket.close(code=4401)
        return
    router_uuid, expected_session = grant
    manager = websocket.app.state.session_manager
    try:
        session_id, command = await asyncio.to_thread(manager.terminal_spec, router_uuid)
        if session_id != expected_session:
            await websocket.close(code=4403)
            return
    except HTTPException:
        await websocket.close(code=4403)
        return
    await websocket.accept()
    # OpenSSH propagates local TTY resize signals to the remote PTY.
    master, slave = pty.openpty()
    tty.setraw(slave)
    # OpenSSH copies stdin's terminal modes to the remote PTY. Keep keystrokes
    # raw locally, but let the remote shell turn LF into CRLF on output.
    modes = termios.tcgetattr(slave)
    modes[1] |= termios.OPOST | termios.ONLCR
    termios.tcsetattr(slave, termios.TCSANOW, modes)
    termios.tcsetwinsize(slave, (24, 80))
    try:
        process = await asyncio.create_subprocess_exec(
            *command,
            stdin=slave,
            env={**os.environ, "TERM": "xterm-256color"},
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            start_new_session=True,
        )
    except OSError as error:
        os.close(master)
        record_event(
            websocket.app.state.database,
            "error",
            "web_terminal",
            f"could not start browser SSH terminal: {error}",
            router_uuid,
        )
        await websocket.send_text(f"Could not start SSH terminal: {error}\n")
        await websocket.close(code=1011)
        return
    finally:
        os.close(slave)
    if not manager.register_child(session_id, process):
        os.close(master)
        process.kill()
        await process.wait()
        await websocket.close(code=4403)
        return
    record_event(
        websocket.app.state.database,
        "info",
        "web_terminal",
        f"browser SSH terminal opened; session_id={session_id}, pid={process.pid}",
        router_uuid,
    )

    async def ssh_to_browser():
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        while True:
            data = await process.stdout.read(4096)
            text = decoder.decode(data, final=not data)
            if text:
                await websocket.send_text(text)
            if not data:
                return

    async def browser_to_ssh():
        # receive() rather than receive_text(): a disconnect arrives as a
        # message instead of raising, and binary frames stay usable.
        while True:
            message = await websocket.receive()
            if message["type"] == "websocket.disconnect":
                return
            payload = message.get("text")
            if payload is None:
                payload = message.get("bytes")
            if payload:
                if isinstance(payload, bytes) and len(payload) == 8 and payload.startswith(b"SIZE"):
                    cols, rows = struct.unpack(">HH", payload[4:])
                    if 1 <= rows <= 500 and 1 <= cols <= 1000:
                        termios.tcsetwinsize(master, (rows, cols))
                        process.send_signal(signal.SIGWINCH)
                    continue
                buffer = memoryview(payload.encode() if isinstance(payload, str) else payload)
                while buffer:
                    sent = await asyncio.to_thread(os.write, master, buffer[:4096])
                    buffer = buffer[sent:]

    tasks = [asyncio.create_task(ssh_to_browser()), asyncio.create_task(browser_to_ssh())]
    try:
        # asyncio.wait() never re-raises: without inspecting the finished tasks
        # a broken stream would disappear into "exception was never retrieved".
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            error = task.exception()
            if error is not None and not isinstance(error, WebSocketDisconnect):
                logger.warning("browser SSH terminal stream failed: %s", error)
        for task in pending:
            task.cancel()
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        os.close(master)
        if process.returncode is None:
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                await asyncio.wait_for(process.wait(), timeout=2)
            except asyncio.TimeoutError:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            await process.wait()
        manager.unregister_child(session_id, process)
        record_event(
            websocket.app.state.database,
            "info" if process.returncode in (None, 0, -signal.SIGTERM) else "warning",
            "web_terminal",
            f"browser SSH terminal closed; session_id={session_id}, exit_code={process.returncode}",
            router_uuid,
        )
        try:
            await websocket.close(code=1011 if process.returncode == 255 else 1000)
        except RuntimeError:
            pass
