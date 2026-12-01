h07 WireGuard tunnel on this Mac — how it works

The tunnel is NOT managed by the WireGuard.app any more. The app keeps its
configuration in the iOS-style data-protection keychain, which macOS recreates
on every reboot; only the sandboxed app itself can write there, so the tunnel
definition disappears after a reboot and cannot be restored over SSH.

Instead a root LaunchDaemon runs a userspace tunnel:

  /Library/LaunchDaemons/space.an3tocom.h07wg0.plist
  /usr/local/libexec/h07wg0            (supervisor script)
  /usr/local/etc/wireguard/wg0.conf    (tunnel config, root-only, 0600)
  /usr/local/bin/wireguard-go          (userspace daemon, built from source)
  /usr/local/bin/wg, wg-quick          (wireguard-tools)
  /var/log/wireguard/wg0.log           (bring-up + health log)

It starts before login, waits for an IPv6 default route and for
vpn.an3tocom.space to resolve, brings the tunnel up, then pings 10.8.0.1 every
15 s and rebuilds the tunnel after 4 consecutive failures. That covers the IP
prefix changing after a power cut.

Useful commands (need the admin password):

  sudo launchctl print system/space.an3tocom.h07wg0     # daemon state
  sudo /usr/local/bin/wg show                          # handshake + endpoint
  sudo launchctl kickstart -k system/space.an3tocom.h07wg0   # force restart
  sudo tail -f /var/log/wireguard/wg0.log              # watch it work

wg-quick needs bash 4+, so the daemon calls it through /opt/homebrew/bin/bash;
macOS ships bash 3.2.

The WireGuard.app is unused now. Re-enabling it would need one manual
double-click to import huou07-mac(5)-domain.conf after every reboot.
