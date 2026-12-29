// Cargo example for socialitehermit/pq-vote-registry/verifier-sdk at 38b2e871.
// Each step delivers one complete vote. No expectations are sent to this adapter.
use pq_vote_verifier_sdk::{
    SIMD_0772_VOTE_CONTEXT,
    crypto::verify_vote,
    finality::{
        EpochInputs, FinalityError, FinalityTracker, FinalityVote, verify_two_epoch_finality,
    },
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Replay {
    synthetic: bool,
    revision: String,
    context: String,
    shred_version: u16,
    vote_accounts: BTreeMap<String, String>,
    public_keys: BTreeMap<String, String>,
    votes: BTreeMap<u64, Packets>,
    cases: Vec<Scenario>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Packets {
    slot: String,
    block_id: String,
    identity: String,
    datagrams: [String; 3],
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Scenario {
    name: String,
    records: BTreeMap<u64, Vec<(String, String, u64)>>,
    peers: BTreeMap<u64, BTreeMap<String, String>>,
    steps: Vec<Step>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Step {
    vote: u64,
}

fn address(s: &str) -> [u8; 32] {
    bs58::decode(s).into_vec().unwrap().try_into().unwrap()
}

fn assemble(input: &Replay, case: &Scenario, epoch: u64) -> FinalityVote {
    let packets = &input.votes[&epoch];
    let slot: u64 = packets.slot.parse().unwrap();
    assert_eq!(slot / 100, epoch);
    let block_id = address(&packets.block_id);
    let mut signature = Vec::new();
    for (i, packet) in packets.datagrams.iter().enumerate() {
        let raw = hex::decode(packet).unwrap();
        assert_eq!(raw.len(), [1124, 1124, 304][i]);
        assert_eq!(raw[..2], [2, i as u8]);
        assert_eq!(raw[2..4], input.shred_version.to_le_bytes());
        assert_eq!(raw[4..12], slot.to_le_bytes());
        assert_eq!(raw[12..44], block_id);
        signature.extend_from_slice(&raw[44..]);
    }

    // The SDK accepts complete votes. Resolve the authenticated peer at the vote slot.
    let mut peers = BTreeMap::new();
    for (alias, _, _) in &case.records[&epoch] {
        let identity = address(&case.peers[&epoch][alias]);
        let account = address(&input.vote_accounts[alias]);
        assert_ne!(account, identity);
        assert!(peers.insert(identity, account).is_none());
    }
    FinalityVote {
        vote_account: peers[&address(&packets.identity)],
        slot,
        block_id,
        signature: signature.try_into().unwrap(),
    }
}

fn run(input: &Replay, case: &Scenario) -> Value {
    let mut epochs = BTreeMap::new();
    for (&epoch, rows) in &case.records {
        let mut stakes = BTreeMap::new();
        let mut keys = BTreeMap::new();
        for (alias, key, stake) in rows {
            let account = address(&input.vote_accounts[alias]);
            let pk = hex::decode(&input.public_keys[key])
                .unwrap()
                .try_into()
                .unwrap();
            assert!(stakes.insert(account, *stake).is_none());
            assert!(keys.insert(account, pk).is_none());
        }
        let record = EpochInputs::try_new(epoch, stakes, keys)
            .unwrap()
            .with_slot_range(epoch * 100, epoch * 100 + 99);
        epochs.insert(epoch, record);
    }

    let mut tracker = FinalityTracker::new(*epochs.keys().next().unwrap());
    let mut steps = Vec::new();
    for &Step { vote: epoch } in &case.steps {
        let vote = assemble(input, case, epoch);
        let current = &epochs[&epoch];
        let next = &epochs[&(epoch + 1)];
        // Independent SDK diagnostics only. All stake and tracker decisions below
        // use the complete unmodified vote and both original epoch records.
        let valid = |record: &EpochInputs| {
            verify_vote(
                &record.keys[&vote.vote_account],
                vote.slot,
                &vote.block_id,
                &vote.signature,
            )
            .is_ok()
        };
        let signatures = [valid(current), valid(next)];
        let report =
            match verify_two_epoch_finality(vote.slot, vote.block_id, current, next, &[vote]) {
                Ok(proof) => {
                    tracker.record_verified(&proof).unwrap();
                    proof.report
                }
                Err(FinalityError::InsufficientStake(report)) => *report,
                Err(error) => panic!("unexpected SDK error in {}: {error}", case.name),
            };
        let last = tracker
            .highest_continuous_epoch()
            .map(|e| tracker.get_checkpoint(e).unwrap().slot.to_string());
        let gap = tracker.missing_epochs().first().map(u64::to_string);
        steps.push(json!({
            "vote": epoch, "current": [report.admitted_stake_e, report.total_stake_e],
            "next": [report.admitted_stake_e1, report.total_stake_e1],
            "direct": report.finalized, "lastSlot": last, "gap": gap,
            "signatureValid": signatures,
        }));
    }
    json!({"name":case.name,"steps":steps})
}

fn main() {
    let input: Replay = serde_json::from_reader(std::io::stdin().lock()).unwrap();
    assert!(input.synthetic);
    assert_eq!(input.revision, "22a89cbdb526db9f08ec05e5cc3f813ade5e5568");
    assert_eq!(input.context.as_bytes(), SIMD_0772_VOTE_CONTEXT);
    let cases: Vec<_> = input.cases.iter().map(|case| run(&input, case)).collect();
    println!("{}", json!({"revision":input.revision,"cases":cases}));
}
