/**
 * @quantum-ready/vector-kit: a `@solana/kit` client and judge-side parser for Vector, Blueshift's
 * account-abstraction program, and its verifier programs, as deployed on devnet by Airlock's fork
 * (Vector DbtwJUKgyCDmYds6k1137Pq28hX9g12LtfCWLkDHAzib).
 *
 * A port of the Vector TypeScript SDK (https://github.com/tiago18c/vector, branch
 * airlock/multi-repo, `sdk/ts`), Copyright (c) 2026 Blueshift Labs Limited, MIT License,
 * rewritten for Kit. Vector, the verifiers and this kit are UNAUDITED. Devnet only.
 */
export * from './bytes.ts';
export * from './identity.ts';
export * from './scheme.ts';
export * from './instructions.ts';
export * from './message.ts';
export * from './keys.ts';
export * from './transaction.ts';
export * from './vector.ts';
export * from './landed.ts';
export * from './parse.ts';
