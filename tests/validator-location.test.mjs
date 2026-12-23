import test from "node:test";
import assert from "node:assert/strict";
import {
  checkLocation,
  decodeUpdateLocation,
  distanceSquared,
  encodeUpdateLocation,
  toEcef,
} from "../shared/validator-location.js";

// SIMD-0674 test vectors. Hex fixtures follow the draft's u32 + three i32 layout.
const frankfurt = { x: 4_051_542, y: 618_526, z: 4_870_645 };
const london = { x: 3_977_778, y: 0, z: 4_969_055 };
const newYork = { x: 1_333_729, y: -4_654_333, z: 4_138_065 };
const tokyo = { x: -3_955_214, y: 3_355_452, z: 3_699_409 };
const origin = { x: 0, y: 0, z: 0 };

for (const [city, lat, lon, point, deviation, hex] of [
  ["Frankfurt", 50.110, 8.680, frankfurt, 116_387_798, "1400000056d23d001e700900f5514a00"],
  ["London", 51.510, 0.000, london, 122_847_190, "1400000032b23c00000000005fd24b00"],
  ["New York", 40.710, -74.010, newYork, 87_098_983, "14000000e159140003fbb8ff51243f00"],
  ["Tokyo", 35.680, 139.690, tokyo, 72_402_516, "14000000f2a5c3ff3c333300d1723800"],
]) {
  test(`SIMD-0674 ${city} coordinates, deviation and instruction bytes`, () => {
    assert.deepEqual(toEcef(lat, lon), point);
    assert.deepEqual(checkLocation(point), { valid: true, reason: "ok", deviation });
    assert.equal(encodeUpdateLocation(point), hex);
    assert.deepEqual(decodeUpdateLocation(hex), { point, trailingBytes: 0 });
  });
}

test("squared chord distance is exact for colocated, distant and opposite points", () => {
  assert.equal(distanceSquared(frankfurt, frankfurt), 0);
  assert.equal(distanceSquared(frankfurt, newYork), 35_726_222_993_250);
  assert.equal(distanceSquared(frankfurt, tokyo), 72_970_699_340_708);
  assert.equal(distanceSquared(tokyo, frankfurt), 72_970_699_340_708);
  assert.equal(distanceSquared({ ...origin, x: -6_378_138 }, { ...origin, x: 6_378_138 }), 162_722_577_388_176);
});

test("SIMD-0674 chord ordering can differ from WGS84 surface ordering", () => {
  // See ../docs/validator-location-ordering.md. North is farther along the
  // surface (6,654,072.819 m vs 6,653,009.367 m), yet its chord is shorter.
  const start = toEcef(0, 0);
  const north = distanceSquared(start, toEcef(60, 0));
  const east = distanceSquared(start, toEcef(0, 59.765));
  assert.equal(north, 40_374_211_812_553);
  assert.equal(east, 40_391_974_565_604);
  assert.ok(north < east);
});

test("coordinate bounds are inclusive and checked before surface deviation", () => {
  for (const axis of ["x", "y"]) {
    for (const value of [6_378_138, -6_378_138]) {
      assert.deepEqual(checkLocation({ ...origin, [axis]: value }), {
        valid: true, reason: "ok", deviation: 12_756_275,
      });
    }
  }
  for (const axis of ["x", "y", "z"]) {
    for (const value of [6_378_139, -6_378_139, -2_147_483_648, 2_147_483_647]) {
      const point = { ...origin, [axis]: value };
      assert.deepEqual(checkLocation(point), { valid: false, reason: "bounds", deviation: null });
      assert.throws(() => encodeUpdateLocation(point), /bounds/);
      assert.throws(() => distanceSquared(point, frankfurt), /bounds/);
    }
  }
});

test("surface tolerance includes both limits and rejects one square meter past each", () => {
  const tolerance = 12_756_274_000;
  for (const [x, y, z, valid, deviation] of [
    [4_875_666, 4_113_547, 2, true, tolerance],
    [4_719_095, 4_292_264, 7, false, tolerance + 1],
    [4_846_432, 4_144_873, 4, true, tolerance],
    [4_554_754, 4_463_417, 19, false, tolerance + 1],
    [0, 0, 0, false, 40_680_631_590_769],
  ]) {
    const point = { x, y, z };
    assert.deepEqual(checkLocation(point), { valid, reason: valid ? "ok" : "surface", deviation });
    if (valid) {
      assert.deepEqual(decodeUpdateLocation(encodeUpdateLocation(point)).point, point);
    } else {
      assert.throws(() => encodeUpdateLocation(point), /surface/);
      assert.throws(() => distanceSquared(london, point), /surface/);
    }
  }
});

test("poles, equator and antimeridian have canonical integer coordinates", () => {
  assert.deepEqual(toEcef(0, 0), { x: 6_378_137, y: 0, z: 0 });
  for (const lon of [-180, 180]) {
    assert.deepEqual(toEcef(-0, lon), { x: -6_378_137, y: 0, z: 0 });
    assert.deepEqual(toEcef(90, lon), { x: 0, y: 0, z: 6_356_752 });
    const south = toEcef(-90, lon);
    assert.deepEqual(south, { x: 0, y: 0, z: -6_356_752 });
    assert.deepEqual(checkLocation(south), { valid: true, reason: "ok", deviation: 193_494_611 });
    assert.deepEqual(decodeUpdateLocation(encodeUpdateLocation(south)).point, south);
  }
});

test("reject malformed coordinates without coercion or longitude wrapping", () => {
  for (const value of [undefined, null, false, "0", NaN, Infinity, -Infinity]) {
    assert.throws(() => toEcef(value, 0), TypeError);
    assert.throws(() => toEcef(0, value), TypeError);
    assert.throws(() => checkLocation({ ...london, y: value }), TypeError);
  }
  for (const sign of [-1, 1]) {
    assert.throws(() => toEcef(sign * 90.001, 0), RangeError);
    assert.throws(() => toEcef(0, sign * 180.001), RangeError);
  }
  for (const bad of [null, {}, { ...london, x: 0.1 }, { ...london, z: 2 ** 53 }]) {
    assert.throws(() => checkLocation(bad), TypeError);
    assert.throws(() => encodeUpdateLocation(bad), TypeError);
    assert.throws(() => distanceSquared(tokyo, bad), TypeError);
  }
});

test("wire decoding accepts trailing bytes and keeps coordinate validation separate", () => {
  assert.deepEqual(decodeUpdateLocation("14000000E159140003FBB8FF51243F00aB00ff"), {
    point: newYork, trailingBytes: 3,
  });
  const { point } = decodeUpdateLocation("1400000000000080ffffff7f00000000");
  assert.deepEqual(point, { x: -2_147_483_648, y: 2_147_483_647, z: 0 });
  assert.equal(checkLocation(point).reason, "bounds");
});

test("wire decoding rejects short data, malformed hex and incorrect u32 discriminants", () => {
  const hex = encodeUpdateLocation(london);
  for (const bad of [null, 20, "", hex.slice(0, -2), hex + "a", hex + "zz", hex + " \n", "0x" + hex]) {
    assert.throws(() => decodeUpdateLocation(bad), TypeError);
  }
  for (const prefix of ["00000014", "14000001", "13000000"]) {
    assert.throws(() => decodeUpdateLocation(prefix + hex.slice(8)), RangeError);
  }
});
