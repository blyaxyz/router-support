from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request, status
from fastapi.responses import FileResponse, RedirectResponse

from backend import __version__
from backend.access import LoginAttemptLimiter, PanelAccessMiddleware
from backend.api import operations, accounts, desk, fleet, maintenance, migration
from backend.api.auth import router as auth_router
from backend.api.inventory import router as inventory_router
from backend.api.logs import router as logs_router
from backend.api.routers import router as routers_router
from backend.api.sessions import router as sessions_router
from backend.api.terminal import TerminalTickets
from backend.api.terminal import router as terminal_router
from backend.api.transfers import router as transfers_router
from backend.api.updates import router as updates_router
from backend.auth import ENGINEER_COOKIE, identify
from backend.config import Settings
from backend.database import Database
from backend.event_log import record_event
from backend.proxy import SupportProxyMiddleware, proxy_http_client
from backend.services import server_update
from backend.services.availability import monitor
from backend.services.releases import ReleaseChecker
from backend.services.rollout import worker
from backend.services.session_manager import SessionManager


class Audit:
    def __init__(self, app, database):
        self.app, self.database = app, database

    async def __call__(self, scope, receive, send):
        async def audited(message):
            if message["type"] == "http.response.start":
                actor = scope.get("state", {}).get("actor")
                if actor and (scope["method"] != "GET" or scope["path"].endswith("/download")):
                    await asyncio.to_thread(
                        record_event,
                        self.database,
                        "info",
                        "audit",
                        f"{actor['name']} {scope['method']} {scope['path']} {message['status']}",
                        scope.get("path_params", {}).get("router_uuid"),
                    )
            await send(message)

        await self.app(scope, receive, audited)


def create_app(settings: Settings | None = None) -> FastAPI:
    configured = settings or Settings.from_env()
    releases = ReleaseChecker(configured.release_interval_hours)
    database = Database(configured.database_path)
    session_manager = SessionManager(database, configured)
    # One connection pool for the whole API process; it is closed on shutdown
    # and shared with the support proxy middleware.
    support_proxy_client = proxy_http_client()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        database.initialize()
        if configured.migration_relay:
            yield
            await support_proxy_client.aclose()
            return
        session_manager.reap_orphan_support_processes()
        session_manager.mark_interrupted_sessions()
        await asyncio.to_thread(monitor, session_manager)

        async def cleanup_sessions():
            while True:
                await asyncio.sleep(30)
                for operation in (
                    session_manager.cleanup_expired,
                    lambda: monitor(session_manager),
                    lambda: desk.evaluate(session_manager),
                ):
                    try:
                        await asyncio.to_thread(operation)
                    except Exception:
                        logging.getLogger("uvicorn.error").exception("Maintenance task failed")

        app.state.rollout_ready = asyncio.Event()
        tasks = [
            asyncio.create_task(operations.worker(session_manager)),
            asyncio.create_task(cleanup_sessions()),
            asyncio.create_task(worker(session_manager, releases, app.state.rollout_ready)),
        ]
        if releases.hours:
            tasks.append(asyncio.create_task(releases.run()))
        try:
            yield
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await support_proxy_client.aclose()

    app = FastAPI(
        title="Router Support Panel",
        version=__version__,
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    app.state.releases = releases
    app.state.settings = configured
    app.state.database = database
    app.state.session_manager = session_manager
    app.state.terminal_tickets = TerminalTickets()
    app.state.login_attempt_limiter = LoginAttemptLimiter()
    app.state.support_login_attempt_limiter = LoginAttemptLimiter()
    app.state.support_proxy_client = support_proxy_client
    app.include_router(accounts.router)
    app.include_router(fleet.router)
    app.include_router(desk.router)
    app.include_router(operations.router)
    app.include_router(maintenance.router)
    app.include_router(migration.router)
    app.include_router(updates_router)
    app.include_router(auth_router)
    app.include_router(logs_router)
    app.include_router(routers_router)
    app.include_router(inventory_router)
    app.include_router(transfers_router)
    app.include_router(sessions_router)
    app.include_router(terminal_router)
    app.add_middleware(
        SupportProxyMiddleware,
        database=database,
        settings=configured,
        client=support_proxy_client,
        login_limiter=app.state.support_login_attempt_limiter,
    )
    app.add_middleware(Audit, database=database)
    app.add_middleware(PanelAccessMiddleware, settings=configured)

    @app.get("/healthz", tags=["system"])
    def healthcheck():
        marker = Path("/etc/router-support/migration-proof")
        result = {"status": "ok"}
        if server_update.running():
            result["version"] = __version__
        if marker.is_file():
            result["migration"] = marker.read_text().strip()
        return result

    frontend = Path(__file__).resolve().parent.parent / "frontend"
    if frontend.is_dir():

        @app.get("/login", include_in_schema=False)
        def login_page():
            return FileResponse(frontend / "login.html", headers={"Cache-Control": "no-store"})

        @app.get("/login.js", include_in_schema=False)
        def login_script():
            return FileResponse(frontend / "login.js", headers={"Cache-Control": "no-store"})

        def redirect_to_login():
            response = RedirectResponse("/login", status_code=303)
            response.headers["Cache-Control"] = "no-store"
            response.delete_cookie(
                ENGINEER_COOKIE,
                httponly=True,
                secure=True,
                samesite="strict",
                path="/",
            )
            return response

        def protected_file(request: Request, filename: str):
            cookie = request.cookies.get(ENGINEER_COOKIE)
            if not cookie:
                if filename == "index.html":
                    return redirect_to_login()
                raise HTTPException(
                    status.HTTP_403_FORBIDDEN,
                    "engineer access denied",
                    headers={"Cache-Control": "no-store"},
                )
            if not identify(request):
                if filename == "index.html":
                    return redirect_to_login()
                raise HTTPException(
                    status.HTTP_403_FORBIDDEN,
                    "engineer access denied",
                    headers={"Cache-Control": "no-store"},
                )
            return FileResponse(frontend / filename, headers={"Cache-Control": "no-store"})

        @app.get("/", include_in_schema=False)
        def index(request: Request):
            return protected_file(request, "index.html")

        @app.get("/index.html", include_in_schema=False)
        def index_html(request: Request):
            return protected_file(request, "index.html")

        @app.get("/app.js", include_in_schema=False)
        def app_script(request: Request):
            return protected_file(request, "app.js")

        @app.get("/journal.js", include_in_schema=False)
        def journal_script(request: Request):
            return protected_file(request, "journal.js")

        @app.get("/server.js", include_in_schema=False)
        def server_script(request: Request):
            return protected_file(request, "server.js")

        @app.get("/updates.js", include_in_schema=False)
        def updates_script(request: Request):
            return protected_file(request, "updates.js")

        @app.get("/support.js", include_in_schema=False)
        def support_script(request: Request):
            return protected_file(request, "support.js")

        @app.get("/vendor/{asset}", include_in_schema=False)
        def vendor(request: Request, asset: str):
            if asset not in {"xterm.css", "xterm.js", "addon-fit.js"}:
                raise HTTPException(404)
            return protected_file(request, "vendor/" + asset)

        @app.get("/operations.js", include_in_schema=False)
        def operations_script(request: Request):
            return protected_file(request, "operations.js")

        @app.get("/overview.js", include_in_schema=False)
        def overview_script(request: Request):
            return protected_file(request, "overview.js")

        @app.get("/desk.js", include_in_schema=False)
        def desk_script(request: Request):
            return protected_file(request, "desk.js")

        @app.get("/workspace.js", include_in_schema=False)
        def workspace(request: Request):
            return protected_file(request, "workspace.js")

        @app.get("/styles.css", include_in_schema=False)
        def styles(request: Request):
            return protected_file(request, "styles.css")

    return app


app = create_app()
