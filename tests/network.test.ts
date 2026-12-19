import { describe, it, expect } from "vitest";
import { NetworkGuard, NetworkInterruptedError, isNetworkError } from "../src/network.js";

function make(online: (call: number, clock: { t: number }) => boolean, deadline: number | null = null) {
  const clock = { t: 0 };
  const logs: string[] = [];
  const sleeps: number[] = [];
  let calls = 0;
  const guard = new NetworkGuard({
    urls: ["http://a"],
    log: (m) => logs.push(m),
    probe: async () => online(calls++, clock),
    sleep: async (ms) => { sleeps.push(ms); clock.t += ms; },
    now: () => clock.t,
    pollMs: 15000,
    deadline,
  });
  return { guard, logs, sleeps, clock };
}

describe("isNetworkError", () => {
  it("matches network failures case-insensitively", () => {
    for (const s of ["fetch failed", "getaddrinfo ENOTFOUND x", "read econnreset", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "Socket Hang Up", "Could not resolve host: github.com", "Network is unreachable"]) {
      expect(isNetworkError(s)).toBe(true);
    }
    expect(isNetworkError("tests failed")).toBe(false);
  });
  it("NetworkInterruptedError carries recovered", () => {
    expect(new NetworkInterruptedError("x", true).recovered).toBe(true);
  });
});

describe("NetworkGuard", () => {
  it("returns immediately when online", async () => {
    const { guard, logs, sleeps } = make(() => true);
    expect(await guard.waitUntilOnline("x")).toEqual({ online: true, waited: false });
    expect(logs).toEqual([]);
    expect(sleeps).toEqual([]);
  });

  it("ignores a blip without logging", async () => {
    const { guard, logs, sleeps } = make((n) => n !== 0);
    expect(await guard.waitUntilOnline("x")).toEqual({ online: true, waited: false });
    expect(logs).toEqual([]);
    expect(sleeps).toEqual([2000]);
  });

  it("logs exactly one network_down and one network_up for an outage", async () => {
    // probes 0,1 offline (initial + blip check), then offline for 3 polls, then online
    const { guard, logs } = make((n) => n >= 5);
    expect(await guard.waitUntilOnline("tirion")).toEqual({ online: true, waited: true });
    expect(logs).toHaveLength(2);
    expect(logs[0]).toBe("network_down: tirion");
    expect(logs[1]).toMatch(/^network_up: tirion after \d+s$/);
  });

  it("gives up at the deadline", async () => {
    const { guard, logs } = make(() => false, 60000);
    expect(await guard.waitUntilOnline("gate")).toEqual({ online: false, waited: true });
    expect(logs).toHaveLength(2);
    expect(logs[0]).toBe("network_down: gate");
    expect(logs[1]).toMatch(/^network_gave_up: gate after \d+s$/);
  });

  it("isOnline requires every url to be reachable", async () => {
    const guard = new NetworkGuard({ urls: ["a", "b"], log: () => {}, probe: async (u) => u === "a" });
    expect(await guard.isOnline()).toBe(false);
  });
});
