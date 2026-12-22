import { client, rpc, devnet } from "../devnet";
import { RPC_URL } from "../env";
import { exclusive } from "../vault";
import { program } from "./instructions";
import { check } from "./receipts";
import { create, issue } from "./token";
import { checkStack } from "./stack";

export function command(argv: string[]) {
  const [action, ...args] = argv;
  const send = args.includes("--send");
  if (action === "create" || action === "mint") {
    check(
      args.length === (send ? 1 : 0),
      "Use create or mint with optional --send",
    );
    return { action, send } as const;
  }
  check(
    action === "handover" || action === "audit",
    "Specify create, mint, handover or audit",
  );
  const [id, binary, ...flags] = args;
  check(
    id === program && binary && !binary.startsWith("-"),
    "Expected pinned devnet program ID and its binary",
  );
  check(
    send
      ? action === "handover" &&
          flags.length === 2 &&
          flags.includes("--confirm-upgrade") &&
          flags.includes("--send")
      : !flags.length,
    "Sending the upgrade change requires both --send and --confirm-upgrade",
  );
  return { action, send, binary } as const;
}

if (import.meta.main) {
  const cmd = command(process.argv.slice(2));
  check(
    RPC_URL === "https://api.devnet.solana.com" &&
      (await rpc.getGenesisHash().send()) === devnet,
    "Public Solana devnet only",
  );
  if (cmd.action === "audit") await checkStack(cmd.binary);
  else
    await exclusive(async () => {
      const payer = await client();
      if (cmd.action === "create") await create(payer);
      else if (cmd.action === "mint") await issue(payer);
      else if (cmd.action === "handover") await checkStack(cmd.binary, payer);
    });
}
