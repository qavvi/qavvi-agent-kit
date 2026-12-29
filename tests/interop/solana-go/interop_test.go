package interop_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"testing"

	"github.com/gagliardetto/solana-go/experimental/txv2"
)

const (
	ml = txv2.SignatureSchemeMLDSA44
	ed = txv2.SignatureSchemeEd25519
)

type signer struct {
	address string
	scheme  txv2.SignatureScheme
}

func read(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func verify(t *testing.T, wire []byte, messageLength int, wantID string, want ...signer) *txv2.Transaction {
	t.Helper()
	tx, err := txv2.TransactionFromBytes(wire)
	if err != nil {
		t.Fatal(err)
	}
	if err := tx.Message.Sanitize(); err != nil {
		t.Fatal(err)
	}
	if err := tx.VerifySignatures(); err != nil {
		t.Fatal(err)
	}
	// The draft SDK stores a v1 message internally. MarshalMessage restores v2.
	message, err := tx.MarshalMessage()
	if err != nil || len(message) != messageLength || !bytes.HasPrefix(wire, message) {
		t.Fatalf("signed message differs (got %d bytes, want %d, error %v)", len(message), messageLength, err)
	}
	encoded, err := tx.MarshalBinary()
	if err != nil || !bytes.Equal(encoded, wire) {
		t.Fatalf("wire round trip failed (error %v)", err)
	}
	id, err := tx.ID()
	if err != nil || id.String() != wantID {
		t.Fatalf("got ID %s, want %s (error %v)", id, wantID, err)
	}
	signers := tx.Message.Signers()
	if len(signers) != len(want) || len(tx.Signatures) != len(want) {
		t.Fatalf("got %d signers and %d signatures, want %d", len(signers), len(tx.Signatures), len(want))
	}
	for i, expected := range want {
		sig := tx.Signatures[i]
		if signers[i].String() != expected.address || sig.Scheme != expected.scheme {
			t.Fatalf("signer %d got %s scheme %d, want %s scheme %d", i, signers[i], sig.Scheme, expected.address, expected.scheme)
		}
		// Each slot must be checked even when the other signature is valid.
		sig.Signature[0] ^= 1
		err := tx.VerifySignatures()
		sig.Signature[0] ^= 1
		if err == nil {
			t.Fatalf("accepted modified signature %d", i)
		}
	}
	return tx
}

func TestKitFixtures(t *testing.T) {
	type row struct {
		Name, ID, Payer, WireSHA256 string
		WireBase64                  []byte
		Bytes, MessageLength        int
	}
	// Qavvi's inspectReadiness supplies IDs where the fixture only has a wire digest.
	const originalID = "fcc5f0e28d42ac273daa8d4110fa3226a5a746702313a16b23e843ffbeee9f03"
	mixedIDs := map[string]string{
		"original":  originalID,
		"resigned":  originalID,
		"refreshed": "8131e9653ce2b8bd926ebfd01c6f173e7f82e4735f47f147b7a272304bc35f49",
	}
	seenWires := make(map[[32]byte]bool)
	seenIDs := make(map[string]bool)
	for _, file := range []string{"edgenet", "mixed"} {
		var rows []row
		if err := json.Unmarshal(read(t, "../solana-kit/fixtures/"+file+".json"), &rows); err != nil {
			t.Fatal(err)
		}
		count := 33
		if file == "mixed" {
			count = len(mixedIDs)
		}
		if len(rows) != count {
			t.Fatalf("%s has %d rows, want %d", file, len(rows), count)
		}
		for i, r := range rows {
			name := fmt.Sprintf("edgenet/%02d", i)
			if file == "mixed" {
				name = "mixed/" + r.Name
			}
			t.Run(name, func(t *testing.T) {
				wire := r.WireBase64
				digest := sha256.Sum256(wire)
				if len(wire) != r.Bytes || seenWires[digest] {
					t.Fatal("wrong wire length or duplicate transaction")
				}
				seenWires[digest] = true
				payer := signer{r.Payer, ml}
				if file == "edgenet" {
					if seenIDs[r.ID] {
						t.Fatalf("duplicate Edgenet ID %s", r.ID)
					}
					seenIDs[r.ID] = true
					verify(t, wire, r.MessageLength, r.ID, payer)
					return
				}
				if fmt.Sprintf("%x", digest) != r.WireSHA256 {
					t.Fatal("mixed wire digest mismatch")
				}
				id, ok := mixedIDs[r.Name]
				if !ok {
					t.Fatalf("unknown or duplicate mixed case %q", r.Name)
				}
				delete(mixedIDs, r.Name)
				sender := signer{"Bow1CGKGDB9mNxeWdw85E2aCthQ1oZX4oFEe7fYT17ew", ed}
				verify(t, wire, r.MessageLength, id, payer, sender)
			})
		}
	}
}

func TestEdgenetTwoSigners(t *testing.T) {
	wire := read(t, "../../../examples/solana/edgenet-two-signers.bin")
	if fmt.Sprintf("%x", sha256.Sum256(wire)) != "f179d4e8668895511a6b2b59bfbac91d269b0178f39bbb79995654a6be017dbf" {
		t.Fatal("archived Edgenet wire digest mismatch")
	}
	verify(t, wire, 391, "04bf4e3b9ea3e01e52b99a37a39eb52e37c445d29e1570ca60fdf5ec9bfade39",
		signer{"3ZC9ikBk91NyCH5aAznoHSCfS15HMun5Lzb2v3XoZWqQ", ml},
		signer{"6Lxzsw936CNQvhp9JNvGDFRuMQBGrtGzkGLbmq9r3xvp", ml})
}

func TestPQPay(t *testing.T) {
	var payment struct {
		Transaction struct {
			ID   string
			Wire []byte
		}
		Signatures []struct {
			Role, Scheme, Address string
			PublicKey, Signature  []byte
		}
	}
	if err := json.Unmarshal(read(t, "../../../examples/pqpay/fixtures/payment.json"), &payment); err != nil {
		t.Fatal(err)
	}
	// The archive lists buyer first. The wire has the fee payer first and omits the receipt.
	sigs := payment.Signatures
	if len(sigs) != 3 || sigs[0].Role != "buyer" || sigs[1].Role != "fee payer" || sigs[2].Role != "receipt" {
		t.Fatal("unexpected PQPay roles")
	}
	tx := verify(t, payment.Transaction.Wire, 164, payment.Transaction.ID,
		signer{sigs[1].Address, ml}, signer{sigs[0].Address, ml})
	for slot, index := range []int{1, 0} {
		want, got := sigs[index], tx.Signatures[slot]
		if want.Scheme != "ML-DSA-44" || !bytes.Equal(got.PublicKey, want.PublicKey) || !bytes.Equal(got.Signature, want.Signature) {
			t.Fatalf("slot %d differs from the archived %s signature", slot, want.Role)
		}
	}
}
