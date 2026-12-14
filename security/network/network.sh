#!/bin/sh
# Own only the new sandbox's network namespace. The workload never has
# NET_ADMIN and joins by container ID only after the rules are installed.
set -eu
test "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6)" = 1
iptables -P FORWARD DROP
iptables -P OUTPUT DROP
iptables -P INPUT DROP
iptables -A INPUT -i lo -j ACCEPT
iptables -A INPUT -m conntrack --ctstate ESTABLISHED -j ACCEPT
if [ "$1" != 0 ]; then
  iptables -A INPUT -p tcp --dport "$1" -j ACCEPT
fi
shift
# Keep localhost usable without opening Docker's embedded resolver.
iptables -A OUTPUT -o lo -d 127.0.0.1 -j ACCEPT
iptables -A OUTPUT -o lo -j DROP
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED -j ACCEPT
iptables -A OUTPUT -d 169.254.0.0/16 -j DROP
for address do
  iptables -A OUTPUT -d "$address" -j ACCEPT
done
touch /run/ready
exec sleep infinity
