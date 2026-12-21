import { isIPv6 } from "node:net";

/**
 * What a per-IP limit counts. One IPv6 subscriber usually holds a whole /64 and can use a new address
 * for every request, so IPv6 is counted by /64. IPv4 (also IPv4-mapped) is counted as is.
 */
export function ipBucket(ip: string): string {
  if (!isIPv6(ip) || ip.includes("%")) return ip;
  const [head, tail] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  const net = groups.slice(0, 4);
  return net.every((g) => g === "0") ? ip : `${net.join(":")}::/64`;
}
