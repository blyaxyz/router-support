#!/bin/sh
set -eu

[ "$(id -u)" -eq 0 ] || {
    echo "Run this updater as root on OpenWrt" >&2
    exit 1
}

SOURCE_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
[ -r /etc/router-support/config ] && [ -r /etc/router-support/state ] || {
    echo "A registered Router Support agent was not found; run install.sh" >&2
    exit 1
}

# The agent may be running right now, and a shell executing its own script
# reads that script lazily. Copying over the destination would truncate the file
# under the running daemon, so every file is written beside it and renamed into
# place; the rename swaps the inode and leaves the running instance intact.
install_agent_file() {
    source_file="$1"
    destination="$2"
    temporary="$destination.tmp.$$"
    cp "$source_file" "$temporary"
    chmod 0755 "$temporary"
    mv "$temporary" "$destination"
}

install_agent_file "$SOURCE_DIR/files/router-support" /usr/sbin/router-support
install_agent_file "$SOURCE_DIR/files/router-support.init" /etc/init.d/router-support
install_agent_file "$SOURCE_DIR/uninstall.sh" /usr/sbin/router-support-uninstall
if [ ! -e /usr/sbin/routersupport-client ]; then
    ln -s router-support /usr/sbin/routersupport-client
fi

/etc/init.d/router-support enable
/etc/init.d/router-support restart
echo "Router Support agent updated and restarted. Verifying connection..."
if /usr/sbin/router-support verify 15; then
    echo "Update completed successfully; heartbeat and SSH tunnel are online."
else
    echo "Update installed, but SSH tunnel verification failed." >&2
    exit 1
fi
