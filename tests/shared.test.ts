import { describe, expect, it } from "vitest";
import {
  createAppId,
  createId,
  createPublicId,
  createUlid,
  fromMinorUnits,
  fromUnixSecondsUtc,
  getMinorUnitExponent,
  ID_PREFIXES,
  isPublicId,
  isUlid,
  nowUtc,
  normalizePublicId,
  parseUtcIso,
  randomToken,
  sha256Hex,
  toMinorUnits,
  toUtcIso,
} from "../packages/shared/src";

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i;

describe("shared ids (ULID)", () => {
  it("generates time-sortable ULIDs and prefixed ids", () => {
    const id = createUlid();
    expect(id).toMatch(ULID_RE);
    expect(isUlid(id)).toBe(true);

    for (const [kind, prefix] of Object.entries(ID_PREFIXES)) {
      const value = createId(kind as keyof typeof ID_PREFIXES);
      expect(value.startsWith(`${prefix}_`)).toBe(true);
      expect(value.slice(prefix.length + 1)).toMatch(ULID_RE);
    }
  });

  it("produces lexicographically sortable ids over time", async () => {
    const a = createUlid();
    await new Promise((resolve) => setTimeout(resolve, 2));
    const b = createUlid();
    expect(b >= a).toBe(true);
  });

  it("generates canonical app ULIDs", () => {
    const appId = createAppId();
    expect(appId).toMatch(ULID_RE);
    expect(isUlid(appId)).toBe(true);
    expect(isUlid("not-a-ulid")).toBe(false);
    expect(isUlid("00000000000000000000000000")).toBe(true);
  });
});

describe("shared public ids", () => {
  it("generates seven-character alphanumeric public ids", () => {
    const value = createPublicId();
    expect(value).toHaveLength(7);
    expect(isPublicId(value)).toBe(true);
    expect(isPublicId("short")).toBe(false);
    expect(isPublicId("TOOLONG7")).toBe(false);
    expect(isPublicId("ABC-123")).toBe(false);
  });

  it("normalizes public ids for lookup", () => {
    expect(normalizePublicId("  abc123 ")).toBe("ABC123");
    expect(isPublicId(normalizePublicId("abc1234"))).toBe(true);
  });
});

describe("shared auth primitives", () => {
  it("hashes tokens deterministically and generates opaque tokens", () => {
    const token = randomToken(32);
    expect(token.length).toBeGreaterThan(10);
    expect(sha256Hex(token)).toBe(sha256Hex(token));
    expect(sha256Hex(token)).not.toBe(sha256Hex(`${token}x`));
  });
});

describe("shared money (minor units)", () => {
  it("converts major amounts to minor units for write", () => {
    expect(toMinorUnits("500.00", "NGN")).toBe(50000);
    expect(toMinorUnits(10.5, "USD")).toBe(1050);
    expect(toMinorUnits("1000", "JPY")).toBe(1000);
    expect(toMinorUnits("1.234", "KWD")).toBe(1234);
  });

  it("converts minor units to major amounts for retrieval", () => {
    expect(fromMinorUnits(50000, "NGN")).toBe("500.00");
    expect(fromMinorUnits(1050, "USD")).toBe("10.50");
    expect(fromMinorUnits(-7, "NGN")).toBe("-0.07");
    expect(fromMinorUnits(1000, "JPY")).toBe("1000");
  });

  it("round-trips and rejects invalid precision/values", () => {
    expect(fromMinorUnits(toMinorUnits("123.45", "USD"), "USD")).toBe("123.45");
    expect(() => toMinorUnits("1.001", "NGN")).toThrow(/precision|decimal/i);
    expect(() => fromMinorUnits(1.5 as unknown as number, "NGN")).toThrow(/safe integer/i);
    expect(getMinorUnitExponent("NGN")).toBe(2);
    expect(getMinorUnitExponent("BHD")).toBe(3);
  });
});

describe("shared time (UTC)", () => {
  it("formats and parses UTC ISO timestamps", () => {
    const iso = toUtcIso(nowUtc());
    expect(iso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(parseUtcIso(iso).toISOString()).toBe(iso);
  });

  it("round-trips unix seconds in UTC and rejects invalid input", () => {
    const date = fromUnixSecondsUtc(1700000000);
    expect(date.toISOString()).toBe("2023-11-14T22:13:20.000Z");
    expect(() => fromUnixSecondsUtc(1.2)).toThrow(/integer/i);
    expect(() => parseUtcIso("not-a-date")).toThrow(/Invalid UTC/);
  });
});
