// Offline coordinate and instruction-data checks for draft SIMD-0674.
// https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0674-validator-location-registration.md
const A = 6_378_137;
const E2 = 6.694_379_990_14e-3;
const A2 = 40_680_631_590_769n;
const K = 442n;
const TOL = 12_756_274_000n;
const UPDATE_LOCATION = 20;
const SIZE = 16;

function radians(degrees, limit, name) {
  if (!Number.isFinite(degrees)) throw new TypeError(`${name} must be a finite number.`);
  if (Math.abs(degrees) > limit) {
    throw new RangeError(`${name} must be between -${limit} and ${limit} degrees.`);
  }
  return (degrees * Math.PI) / 180;
}

/** WGS84 degrees at ellipsoid height zero to integer ECEF meters. */
export function toEcef(lat, lon) {
  const phi = radians(lat, 90, "Latitude");
  const lambda = radians(lon, 180, "Longitude");
  const sin = Math.sin(phi);
  const n = A / Math.sqrt(1 - E2 * sin * sin);
  const radius = n * Math.cos(phi);
  // Normalize negative zero at the poles, equator and antimeridian.
  return {
    x: Math.round(radius * Math.cos(lambda)) || 0,
    y: Math.round(radius * Math.sin(lambda)) || 0,
    z: Math.round(n * (1 - E2) * sin) || 0,
  };
}

/** Deviation is |q - A²| in squared meters, not altitude. */
export function checkLocation({ x, y, z }) {
  const components = [x, y, z];
  if (!components.every(Number.isSafeInteger)) {
    throw new TypeError("ECEF coordinates must be safe integer meters.");
  }
  if (components.some((v) => Math.abs(v) > A + 1)) {
    return { valid: false, reason: "bounds", deviation: null };
  }
  // K * z² can exceed Number.MAX_SAFE_INTEGER. The bounded result fits exactly.
  const [xx, yy, zz] = components.map((v) => BigInt(v) ** 2n);
  const q = xx + yy + zz + ((K * zz) >> 16n);
  const deviation = q >= A2 ? q - A2 : A2 - q;
  const valid = deviation <= TOL;
  return { valid, reason: valid ? "ok" : "surface", deviation: Number(deviation) };
}

function validCoordinates({ x, y, z }) {
  const { valid, reason } = checkLocation({ x, y, z });
  if (!valid) throw new RangeError(`Invalid SIMD-0674 location (${reason}).`);
  return [x, y, z];
}

/** Squared chord length between two valid points in m². */
export function distanceSquared(a, b) {
  const [x, y, z] = validCoordinates(a).map(BigInt);
  const [u, v, w] = validCoordinates(b).map(BigInt);
  return Number((x - u) ** 2n + (y - v) ** 2n + (z - w) ** 2n);
}

/** Encode only the 16-byte UpdateLocation instruction data. */
export function encodeUpdateLocation(point) {
  const coordinates = validCoordinates(point);
  const bytes = new Uint8Array(SIZE);
  const data = new DataView(bytes.buffer);
  data.setUint32(0, UPDATE_LOCATION, true);
  coordinates.forEach((v, i) => data.setInt32(4 + i * 4, v, true));
  return Array.from(bytes, (v) => v.toString(16).padStart(2, "0")).join("");
}

/** Decode the wire format only. Check the returned point with checkLocation. */
export function decodeUpdateLocation(hex) {
  if (typeof hex !== "string" || hex.length < SIZE * 2 || hex.length % 2 || /[^0-9a-f]/i.test(hex)) {
    throw new TypeError("Expected at least 16 bytes of hexadecimal instruction data.");
  }
  const bytes = new Uint8Array(SIZE);
  for (let i = 0; i < SIZE; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  const data = new DataView(bytes.buffer);
  if (data.getUint32(0, true) !== UPDATE_LOCATION) {
    throw new RangeError("Expected UpdateLocation discriminant 20.");
  }
  return {
    point: {
      x: data.getInt32(4, true),
      y: data.getInt32(8, true),
      z: data.getInt32(12, true),
    },
    trailingBytes: hex.length / 2 - SIZE,
  };
}
