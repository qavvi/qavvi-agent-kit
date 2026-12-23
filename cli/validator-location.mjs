#!/usr/bin/env node
import {
  checkLocation,
  decodeUpdateLocation,
  distanceSquared,
  encodeUpdateLocation,
  toEcef,
} from "../shared/validator-location.js";

const draft = { proposal: "SIMD-0674", status: "draft" };
const help = `Check draft SIMD-0674 coordinates and UpdateLocation data offline.
  node cli/validator-location.mjs --lat-lon LAT LON
  node cli/validator-location.mjs --ecef X Y Z
  node cli/validator-location.mjs --decode HEX
  node cli/validator-location.mjs --stdin < locations.json

Use degrees at height zero or integer ECEF meters. Append --to followed by
another coordinate or decode option to compare squared chord distance.
For private input, use --stdin with one JSON object (16 KiB maximum).
Use {"lat":50.11,"lon":8.68}, {"x":4051542,"y":618526,"z":4870645}
or {"hex":"1400000056d23d001e700900f5514a00"}. Add an optional "to" object.

This checks coordinates only. It cannot prove a validator's physical location
or verify network activation, vote accounts or signatures. Output contains
coordinates. Keep it private. Exit codes are 0 valid, 1 invalid, 2 malformed.`;

class InputError extends Error {}

function decimal(value) {
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value))
    throw new InputError("Expected a decimal coordinate.");
  return Number(value);
}

function parseArgs([mode, ...values]) {
  if (mode === "--lat-lon" && values.length === 2)
    return { lat: decimal(values[0]), lon: decimal(values[1]) };
  if (mode === "--ecef" && values.length === 3) {
    const [x, y, z] = values.map(decimal);
    return { x, y, z };
  }
  if (mode === "--decode" && values.length === 1) return { hex: values[0] };
  throw new InputError("Expected one location. See --help for examples.");
}

async function readInput(args) {
  if (args.length === 1 && args[0] === "--stdin") {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 16384) throw new InputError("Input exceeds 16 KiB.");
      chunks.push(chunk);
    }
    // JSON parser errors can include private fragments from stdin.
    try {
      const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (data && typeof data === "object" && !Array.isArray(data)) return data;
    } catch {}
    throw new InputError("Expected one JSON object on stdin.");
  }
  const split = args.indexOf("--to");
  if (split < 0) return parseArgs(args);
  return {
    ...parseArgs(args.slice(0, split)),
    to: parseArgs(args.slice(split + 1)),
  };
}

function inspect(input) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new InputError("Expected a location object.");
  const keys = Object.keys(input);
  const hasOnly = (...names) =>
    keys.length === names.length && names.every((key) => keys.includes(key));
  let point;
  let trailingBytes = 0;
  if (hasOnly("lat", "lon")) {
    if (
      !Number.isFinite(input.lat) ||
      !Number.isFinite(input.lon) ||
      Math.abs(input.lat) > 90 ||
      Math.abs(input.lon) > 180
    )
      throw new InputError(
        "Expected latitude within ±90 and longitude within ±180 degrees.",
      );
    point = toEcef(input.lat, input.lon);
  } else if (hasOnly("x", "y", "z")) {
    if (!Object.values(input).every(Number.isSafeInteger))
      throw new InputError("Expected integer ECEF meters.");
    point = input;
  } else if (hasOnly("hex") && typeof input.hex === "string") {
    try {
      ({ point, trailingBytes } = decodeUpdateLocation(input.hex));
    } catch {
      throw new InputError("Invalid UpdateLocation instruction hex.");
    }
  } else {
    throw new InputError(
      "Each location needs exactly {lat,lon}, {x,y,z} or {hex}.",
    );
  }
  const result = { point, ...checkLocation(point), trailingBytes };
  if (result.valid) result.instructionHex = encodeUpdateLocation(point);
  return result;
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--help") {
  console.log(help);
} else {
  try {
    const { to, ...input } = await readInput(args);
    const from = inspect(input);
    const report = { ...draft, valid: from.valid, from };
    if (to !== undefined) {
      report.to = inspect(to);
      report.valid = from.valid && report.to.valid;
      if (report.valid)
        report.distanceSquaredMeters = distanceSquared(
          from.point,
          report.to.point,
        );
    }
    console.log(JSON.stringify(report));
    if (!report.valid) process.exitCode = 1;
  } catch (error) {
    const message =
      error instanceof InputError ? error.message : "Unable to check location.";
    console.error(JSON.stringify({ ...draft, error: message }));
    process.exitCode = 2;
  }
}
