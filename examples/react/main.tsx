import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createTransferMessage } from "@qavvi/capsules";
import { usePaymentReview } from "@qavvi/capsules/react";

// A real encrypted review of a sample message. No RPC, wallet or submission.
// A real checkout supplies independent terms, a fresh blockhash, and a
// server-issued, single-use challenge. Never sign this example message.
const terms = {
  sender: "8VkYENhMpecLZhdqyz94rSraFByaLMKP1ojhnRmGKDo9",
  recipient: "8TT2EwWMSs4s4jtVzwki1c4HCDvF4shACDEL6VcRagPh",
  lamports: "1000000",
};

function Example() {
  const { status, guard, review, reset } = usePaymentReview();
  function start() {
    const challenge = Array.from(
      crypto.getRandomValues(new Uint8Array(32)),
      (value) => value.toString(16).padStart(2, "0"),
    ).join("");
    const message = createTransferMessage({
      ...terms,
      format: "v0",
      // Placeholder blockhash for a review that will never be submitted.
      recentBlockhash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
    });
    void review({ ...terms, message, challenge });
  }

  return (
    <>
      <strong>Qavvi Capsules</strong>
      <h1>Review a sample payment</h1>
      <p>
        Your browser checks Qavvi’s Intel TDX worker and encrypts a sample
        message for review. No wallet connects and no SOL moves.
      </p>
      <dl>
        <dt>Recipient</dt>
        <dd>{terms.recipient}</dd>
        <dt>Sample amount</dt>
        <dd>0.001 SOL</dd>
      </dl>
      <button onClick={start} disabled={status === "reviewing"}>
        {status === "reviewing" ? "Reviewing…" : "Run hardware review"}
      </button>
      {status !== "idle" && <button onClick={reset}>Clear</button>}
      <section role="status">
        {status === "ready" && (
          <>
            <p>
              <mark>Review verified</mark>
            </p>
            <dl>
              <dt>Reviewed amount</dt>
              <dd>
                {BigInt(guard.transfer.lamports).toLocaleString()} lamports
              </dd>
              <dt>ML-DSA-65 signing key fingerprint</dt>
              <dd>{guard.workerPin}</dd>
              <dt>Review expires</dt>
              <dd>{new Date(guard.expiresAt).toLocaleTimeString()}</dd>
            </dl>
          </>
        )}
        {status === "error" && (
          <p>
            Could not verify this review. Check your connection and browser
            settings.
          </p>
        )}
        {status === "expired" && (
          <p>The review expired. You can run a new check.</p>
        )}
      </section>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Example />
  </StrictMode>,
);
