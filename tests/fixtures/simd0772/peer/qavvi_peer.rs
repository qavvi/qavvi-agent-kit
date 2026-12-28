// Offline Cargo example for 0xNyk/simd-0772-verifier at ec45f9b6.
// Read only the exported synthetic inputs. Expected results stay in the JS checker.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use simd_0772_verifier::{
    crypto::MlDsa44PublicKey,
    error::{ReassemblyError, VerifyError},
    reassembly::{PeerMap, VoteReassembler},
    verifier::{AdmittedValidator, CrossEpochFinalityTracker, EpochRecord},
    wire::{PqfVote, PqfVoteChunk},
};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Replay {
    synthetic: bool,
    revision: String,
    context: String,
    shred_version: u16,
    vote_accounts: BTreeMap<String, String>,
    public_keys: BTreeMap<String, String>,
    votes: BTreeMap<u64, PacketSet>,
    cases: Vec<Scenario>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PacketSet {
    slot: String,
    block_id: String,
    identity: String,
    datagrams: [String; 3],
}

#[derive(Deserialize)]
struct Scenario {
    name: String,
    records: BTreeMap<u64, Vec<(String, String, u64)>>,
    peers: BTreeMap<u64, BTreeMap<String, String>>,
    #[serde(default, rename = "maxPending", deserialize_with = "pending_limit")]
    max_pending: Option<usize>,
    steps: Vec<Step>,
}

// Only omission selects the original replay. Reject null and other limits.
fn pending_limit<'de, D: serde::Deserializer<'de>>(value: D) -> Result<Option<usize>, D::Error> {
    match usize::deserialize(value)? {
        1 => Ok(Some(1)),
        _ => Err(serde::de::Error::custom("expected maxPending of 1")),
    }
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Step {
    Full { vote: u64 },
    Explicit { vote: u64, arrivals: Vec<Arrival> },
}

// Untagged struct variants require JSON objects for arrivals.
#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Arrival {
    Packet { packet: usize, identity: String },
}

fn address(text: &str) -> [u8; 32] {
    bs58::decode(text).into_vec().unwrap().try_into().unwrap()
}

fn run(input: &Replay, case: &Scenario) -> Value {
    let first = *case.records.keys().next().unwrap();
    let mut tracker = CrossEpochFinalityTracker::new(first);
    let mut ranks = PeerMap::default();
    let mut records = BTreeMap::new();
    for (&epoch, members) in &case.records {
        let slots = epoch * 100..(epoch + 1) * 100;
        let mut identities = BTreeMap::new();
        let mut admitted = Vec::new();
        for (name, key, stake) in members {
            let account = address(&input.vote_accounts[name]);
            let peer = address(&case.peers[&epoch][name]);
            assert_ne!(account, peer);
            assert!(identities.insert(peer, account).is_none());
            let raw = STANDARD.decode(&input.public_keys[key]).unwrap();
            admitted.push(AdmittedValidator {
                vote_account: account,
                public_key: MlDsa44PublicKey::from_bytes(raw.try_into().unwrap()).unwrap(),
                stake: *stake,
            });
        }
        ranks.insert_epoch(slots.clone(), identities);
        let record = EpochRecord::new(epoch, slots, admitted);
        assert_eq!(record.len(), members.len());
        tracker.insert_epoch_record(record.clone());
        records.insert(epoch, record);
    }

    let mut collector = VoteReassembler::new(input.shred_version, case.max_pending.unwrap_or(8));
    let mut completed = BTreeMap::new();
    let mut steps = Vec::new();
    for step in &case.steps {
        let (&vote, packets) = match step {
            Step::Full { vote } => (vote, None),
            Step::Explicit { vote, arrivals } => (vote, Some(arrivals)),
        };
        let set = &input.votes[&vote];
        let block = address(&set.block_id);
        let slot: u64 = set.slot.parse().unwrap();
        let epoch = slot / 100;
        assert_eq!(vote, epoch);
        let votes = completed
            .entry((slot, block))
            .or_insert_with(Vec::<PqfVote>::new);
        let explicit = packets.is_some();
        assert!(
            explicit || case.max_pending.is_none(),
            "maxPending requires arrivals"
        );
        let fresh = !explicit && collector.in_flight_len() == 0;
        let mut unknown_peers = 0usize;
        let mut refused = 0usize;
        let mut ingest = |i: usize, peer: &[u8; 32]| {
            let bytes = STANDARD.decode(&set.datagrams[i]).unwrap();
            assert_eq!(bytes.len(), [1124, 1124, 304][i]);
            let header = PqfVoteChunk::decode(&bytes, input.shred_version).unwrap();
            assert_eq!(usize::from(header.chunk_index), i);
            assert_eq!((header.slot, header.block_id), (slot, block));
            let result = match collector.ingest_datagram(&ranks, peer, &bytes) {
                Ok(vote) => vote,
                Err(ReassemblyError::UnknownPeer { slot: s }) if explicit && s == slot => {
                    unknown_peers += 1;
                    return;
                }
                Err(ReassemblyError::BufferFull { max_entries })
                    if case.max_pending == Some(max_entries) =>
                {
                    refused += 1;
                    return;
                }
                Err(error) => panic!("unexpected packet error in {}: {error}", case.name),
            };
            if fresh {
                assert_eq!(result.is_some(), i == 2);
            }
            if let Some(vote) = result {
                assert_eq!((vote.slot, vote.block_id), (slot, block));
                votes.push(vote);
            }
        };
        if let Some(arrivals) = packets {
            assert!(!arrivals.is_empty());
            for Arrival::Packet { packet, identity } in arrivals {
                ingest(*packet, &address(identity));
            }
        } else {
            let peer = address(&set.identity);
            for i in 0..set.datagrams.len() {
                ingest(i, &peer);
            }
        }

        // A rejected proof reports only one failed threshold. Compute both
        // tallies with the crate's verifier, including for repeated arrivals.
        let a = &records[&epoch];
        let b = &records[&(epoch + 1)];
        let mut current = [0, a.total_stake()];
        let mut next = [0, b.total_stake()];
        let mut signed = BTreeSet::new();
        for v in votes.iter() {
            let owner = v.vote_account;
            if let (Some(x), Some(y)) = (a.get(&owner), b.get(&owner)) {
                if x.public_key.verify_pqf_vote(slot, &block, &v.signature) && signed.insert(owner)
                {
                    current[0] += u128::from(x.stake);
                    next[0] += u128::from(y.stake);
                }
            }
        }

        let direct = match tracker.submit_direct_proof(epoch, slot, block, votes) {
            Ok(_) => true,
            Err(
                VerifyError::InsufficientCurrentEpochStake { .. }
                | VerifyError::InsufficientNextEpochStake { .. },
            ) => false,
            Err(error) => panic!("unexpected verifier error in {}: {error}", case.name),
        };
        let last = tracker.highest_reportable().map(|c| c.slot.to_string());
        let gap = tracker.has_pending_epochs().then(|| {
            tracker
                .highest_contiguous_epoch()
                .map_or(first, |n| n + 1)
                .to_string()
        });
        let mut trace = json!({"vote": epoch, "current": current, "next": next,
            "direct": direct, "lastSlot": last, "gap": gap});
        if explicit {
            trace["pending"] = json!(collector.in_flight_len());
            trace["unknownPeers"] = json!(unknown_peers);
            if case.max_pending.is_some() {
                trace["refused"] = json!(refused);
            }
        }
        steps.push(trace);
    }
    json!({"name":case.name, "steps":steps})
}

fn main() {
    let input: Replay = serde_json::from_reader(std::io::stdin().lock()).unwrap();
    assert!(input.synthetic);
    assert_eq!(input.context, "ALPENGLOW_PQF");
    assert_eq!(input.revision, "22a89cbdb526db9f08ec05e5cc3f813ade5e5568");
    let cases: Vec<_> = input.cases.iter().map(|c| run(&input, c)).collect();
    println!("{}", json!({"revision":input.revision, "cases":cases}));
}
