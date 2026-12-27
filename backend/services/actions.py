"""Fixed router actions. Network commands must arm the local rollback timer first."""

import ipaddress
import re
import shlex

from fastapi import HTTPException

SERVICE = {
    "wan": "ifup wan",
    "renew": "ubus call network.interface.wan renew",
    "dns_restart": "/etc/init.d/dnsmasq restart && pidof dnsmasq",
    "dhcp_restart": "/etc/init.d/odhcpd restart && pidof odhcpd",
    "wifi_restart": "wifi reload",
    "web_restart": "/etc/init.d/uhttpd restart && pidof uhttpd",
    "agent_restart": "/etc/init.d/router-support restart",
    "ntp": "/etc/init.d/sysntpd restart && pidof ntpd",
    "reboot": "reboot",
}
CHECKS = {
    "internet": "ping -c 3 -W 2 1.1.1.1 && nslookup openwrt.org",
    "ipv6": "ip -6 route show default; ping6 -c 3 -W 2 2606:4700:4700::1111",
    "speed": "dd if=/dev/zero bs=65536 count=64 2>/dev/null",
    "ssh": "printf SSH_OK",
}
GUARDED = {"dns", "channel", "ssid", "key", "width", "radio", "guest"}


def script(kind, value, ident=0):
    error = HTTPException(422, "Недопустимый параметр действия")
    if kind in SERVICE and not value:
        command = SERVICE[kind]
        if kind in ("reboot", "agent_restart", "wan", "wifi_restart"):
            return f"command -v {command.split()[0]} >/dev/null || exit 1; (sleep 3; {command}) </dev/null >/dev/null 2>&1 &"
        return command
    if kind in CHECKS and not value:
        return CHECKS[kind]
    if kind not in GUARDED:
        raise error
    pkg = "network" if kind == "dns" else "wireless"
    before = "set -e\n"
    if kind == "dns":
        try:
            ips = [str(ipaddress.IPv4Address(x)) for x in value.split()]
        except ValueError:
            ips = []
        if value != "auto" and not 1 <= len(ips) <= 2:
            raise error
        before += """command -v ifup >/dev/null
command -v ubus >/dev/null
test "$(uci -q get network.wan)" = interface
uci -q get network.wan.dns || echo auto
"""
        changes = "uci -q delete network.wan.dns || :\n"
        changes += (
            "uci set network.wan.peerdns=1"
            if not ips
            else "uci set network.wan.peerdns=0\n"
            + "\n".join("uci add_list network.wan.dns=" + ip for ip in ips)
        )
        reload = "ubus call network reload && ifup wan"
    else:
        section, _, arg = value.partition(" ")
        if not re.fullmatch(r"[a-zA-Z0-9_]{1,48}", section):
            raise error
        path = "wireless." + section
        before += "command -v wifi >/dev/null\n"
        if kind in ("ssid", "guest", "key"):
            before += (
                f'test "$(uci -q get {path})" = wifi-iface\ntest "$(uci -q get {path}.mode)" = ap\n'
            )
        else:
            if not re.fullmatch("radio[0-9]{1,2}", section):
                raise error
            before += f'test "$(uci -q get {path})" = wifi-device\n'
        if kind == "channel":
            if arg not in ["auto", "36", "40", "44", "48", *[str(i) for i in range(1, 14)]]:
                raise error
            before += f"""band="$(uci -q get {path}.band || :)"
case "$band:{arg}" in
*:auto|2g:[1-9]|2g:1[0-3]|5g:36|5g:40|5g:44|5g:48) ;;
*) exit 1 ;;
esac
"""
            opt = "channel"
        elif kind == "width":
            if arg not in ["20", "40", "80"]:
                raise error
            before += f"""old="$(uci -q get {path}.htmode)"
family="$(echo "$old" | sed 's/[0-9].*//')"
case "$family:{arg}" in HT:20|HT:40|VHT:*|HE:*|EHT:*) ;; *) exit 1 ;; esac
if [ {arg} = 80 ]; then test "$(uci -q get {path}.band)" = 5g; fi
"""
            opt = "htmode"
        elif kind in ("radio", "guest"):
            if arg not in ("on", "off"):
                raise error
            if kind == "guest":
                before += f'test "$(uci -q get {path}.network)" = guest\n'
            opt = "disabled"
            arg = "0" if arg == "on" else "1"
        elif kind == "ssid":
            if not 1 <= len(arg.encode()) <= 32 or not arg.isprintable():
                raise error
            opt = "ssid"
        else:
            if arg:
                raise error
            opt = "key"
            before += f"""case "$(uci -q get {path}.encryption)" in psk2|sae|sae-mixed|psk-mixed) ;; *) exit 1 ;; esac
IFS= read -r pass
"""
        if kind != "key":
            before += f"uci -q get {path}.{opt} || echo default\n"
        target = {"key": '"$pass"', "width": '"$family"' + arg}.get(kind, shlex.quote(arg))
        changes = f"uci set {path}.{opt}={target}"
        reload = "wifi reload"
    return (
        before
        + f"""/usr/sbin/router-support guard-begin {int(ident)} {pkg}
trap 'uci revert {pkg}' EXIT
{changes}
uci commit {pkg}
trap - EXIT
(sleep 2; {reload}) </dev/null >/dev/null 2>&1 &
"""
    )
