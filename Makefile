.PHONY: test lint package

test:
	.venv/bin/pytest -q

lint:
	shellcheck bootstrap-server.sh bootstrap-openwrt.sh openwrt-agent/*.sh openwrt-agent/files/router-support openwrt-agent/files/router-support.init deploy/*.sh deploy/routersupport-server scripts/*.sh
	node --check frontend/app.js
	node --check frontend/operations.js
	node --check frontend/overview.js
	node --check frontend/desk.js
	node --check frontend/journal.js
	node --check frontend/workspace.js
	node --check frontend/support.js
	node --check frontend/updates.js
	node --check frontend/server.js
	node --check frontend/login.js
	python3 -m compileall -q backend tests

package:
	./scripts/package-release.sh

