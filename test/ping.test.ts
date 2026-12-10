import { describe, expect, it } from "vitest";
import { PING_SHIPS, pingEnabled, render, sprite } from "../src/ping.js";
import { pipeTerm, ttyTerm } from "./helpers.js";

describe("Ping", () => {
  it("every state is a rectangle of known pixels", () => {
    for (const s of ["idle", "excited", "exploring", "onit"] as const) {
      const g = sprite(s);
      expect(new Set(g.map((r) => r.length)).size).toBe(1);
      expect(g.join("")).toMatch(/^[.BLWKG]+$/);
    }
  });
  it("renders two pixel rows per line, ≤ 8 lines", () => {
    const lines = render(ttyTerm({ color: true }), "idle");
    expect(lines.length).toBe(Math.ceil(sprite("idle").length / 2));
    expect(lines.length).toBeLessThanOrEqual(8);
    expect(lines.join("")).toMatch(/[▀▄█]/);
  });
  it("is not drawn before the AI assistant ships (owner, 10.12), even in a colour terminal", () => {
    expect(PING_SHIPS).toBe(false);
    expect(pingEnabled(ttyTerm({ color: true }))).toBe(false);
  });
  it("is off in a pipe, without colour, with --quiet and in CI", () => {
    expect(pingEnabled(pipeTerm({ color: true }))).toBe(false);
    expect(pingEnabled(ttyTerm({ color: false }))).toBe(false);
    expect(pingEnabled(ttyTerm({ color: true, quiet: true }))).toBe(false);
    expect(pingEnabled(ttyTerm({ color: true, ci: true }))).toBe(false);
    // stdout piped but stderr a terminal: an agent's capture, not a person — no Ping (owner, 09.12)
    expect(pingEnabled(pipeTerm({ color: true, errTTY: true }))).toBe(false);
  });
});
