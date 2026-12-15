from __future__ import annotations

import asyncio
import logging
import os
import secrets
import signal
import time

from fastapi import APIRouter, Depends, HTTPException, Request, WebSocket, WebSocketDisconnect

from backend.api.routers import _require_engineer
from backend.event_log import record_event
from backend.schemas import TerminalTicketResponse

router = APIRouter(tags=["terminal"])

logger = logging.getLogger("uvicorn.error")


class TerminalTickets:
    def __init__(self):
        self.items: dict[str, tuple[str, float]] = {}

    def issue(self, router_uuid: str) -> str:
        now = time.monotonic()
        self.items = {
            ticket: value for ticket, value in self.items.items() if value[1] > now
        }
        ticket = secrets.token_urlsafe(32)
        self.items[ticket] = (router_uuid, now + 30)
        return ticket

    def consume(self, ticket: str) -> str | None:
        item = self.items.pop(ticket, None)
        if not item or item[1] <= time.monotonic():
            return None
        return item[0]


@router.post(
    "/api/routers/{router_uuid}/terminal/ticket",
    response_model=TerminalTicketResponse,
    dependencies=[Depends(_require_engineer)],
)
def create_terminal_ticket(router_uuid: str, request: Request):
    # Validate access and active session before issuing a browser credential.
    request.app.state.session_manager.terminal_spec(router_uuid)
    ticket = request.app.state.terminal_tickets.issue(router_uuid)
    return TerminalTicketResponse(ticket=ticket)


@router.websocket("/api/terminal/{ticket}")
async def terminal_socket(websocket: WebSocket, ticket: str):
    router_uuid = websocket.app.state.terminal_tickets.consume(ticket)
    if not router_uuid:
        await websocket.close(code=4401)
        return
    try:
        session_id, command = websocket.app.state.session_manager.terminal_spec(router_uuid)
    except HTTPException:
        await websocket.close(code=4403)
        return
    await websocket.accept()
    try:
        process = await asyncio.create_subprocess_exec(
            *command,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            start_new_session=True,
        )
    except OSError as error:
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
    websocket.app.state.session_manager.register_terminal(session_id, process)
    record_event(
        websocket.app.state.database,
        "info",
        "web_terminal",
        f"browser SSH terminal opened; session_id={session_id}, pid={process.pid}",
        router_uuid,
    )

    async def ssh_to_browser():
        while True:
            data = await process.stdout.read(4096)
            if not data:
                break
            await websocket.send_text(data.decode("utf-8", errors="replace"))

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
                process.stdin.write(payload)
                await process.stdin.drain()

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
        websocket.app.state.session_manager.unregister_terminal(session_id, process)
        record_event(
            websocket.app.state.database,
            "info" if process.returncode in (None, 0, -signal.SIGTERM) else "warning",
            "web_terminal",
            f"browser SSH terminal closed; session_id={session_id}, "
            f"exit_code={process.returncode}",
            router_uuid,
        )
        try:
            await websocket.close()
        except RuntimeError:
            pass

