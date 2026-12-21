import { describe, expect, it } from "vitest";
import { ipBucket } from "../src/ip-bucket.js";

describe("ipBucket", () => {
  it("counts every address of one IPv6 /64 together, however it is written", () => {
    expect(ipBucket("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("2001:0DB8:0001:0002:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ipBucket("2001:db8:1:3::1")).not.toBe(ipBucket("2001:db8:1:2::1"));
  });

  it("leaves IPv4, IPv4-mapped and non-address values alone", () => {
    for (const ip of ["203.0.113.7", "::ffff:203.0.113.7", "::1", "unknown"]) expect(ipBucket(ip)).toBe(ip);
  });
});
