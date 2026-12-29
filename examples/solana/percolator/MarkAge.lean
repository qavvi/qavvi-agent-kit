import Percolator.Oracles.Proofs.AdapterCrank
import Percolator.Core.Proofs.Cranks

/-!
Age at observation, given the adapter decision which supplied the current mark.
All additions below are in Nat. A slot horizon cannot bound elapsed Unix time.
-/
set_option autoImplicit false

namespace Qavvi.MarkAge

open LeanSVM.Verify Percolator.Oracle Percolator.Oracles.Audit.AdapterCrank
open Percolator.Core.Audit.Positions (Young)
open Percolator.Oracles.Proofs.AdapterCrank (thePrice)

/-- Link a successful adapter decision to the Core observation being checked.
    Establishing this witness for a complete chain history is separate work. -/
structure Linked (x : Facts) (c : Chain) (m : Percolator.Rec.Market) : Prop where
  decision : x.decides = .ok m.markPrice
  last : m.lastOracleSlot = x.now.slot
  horizon : x.limits.horizon = m.maxStaleness
  ordered : x.now.slot ≤ c.slot
  young : Young c m

variable {x : Facts} {c : Chain} {m : Percolator.Rec.Market}

/-- The live base and the quote side of a ratio both require Good at the
    crank. Hybrid mode exempts only the base. -/
theorem goodSide (h : Linked x c m) (q : Bool)
    (mode : if q then x.hasQuote = true else x.limits.hybrid = false) :
    x.Good q := by
  obtain ⟨_, ⟨_, hb, _, _, hq⟩, _, _⟩ := thePrice x m.markPrice h.decision
  cases q
  · change x.limits.hybrid = false at mode
    simp [Facts.Base, mode] at hb
    exact hb.1
  · change x.hasQuote = true at mode
    rw [ite_eq_left mode] at hq
    exact hq.1

theorem coreWindow (h : Linked x c m) :
    c.slot.toNat ≤ x.now.slot.toNat + m.maxStaleness.toNat := by
  have upper := h.young.2
  rw [h.last] at upper
  exact upper

/-- Age of the required live publication, in slots. This does not date
    every term of a smoothed price. -/
theorem liveSlots (h : Linked x c m) (q : Bool)
    (mode : if q then x.hasQuote = true else x.limits.hybrid = false)
    (slots : x.pyth q = false) :
    c.slot.toNat ≤ (x.side q).time.toNat + x.limits.maxAge.toNat + m.maxStaleness.toNat := by
  have fresh := (goodSide h q mode).2.2.1
  simp [Percolator.Oracles.Audit.AdapterRead.Young, slots] at fresh
  exact Nat.le_trans (coreWindow h) (Nat.add_le_add_right fresh.2 _)

/-- A Pyth timestamp may be 30 seconds ahead. Retain separate clocks. -/
theorem pythAtCrank (h : Linked x c m) (q : Bool)
    (mode : if q then x.hasQuote = true else x.limits.hybrid = false)
    (pyth : x.pyth q = true) :
    (x.side q).time.toNat ≤ x.now.time.toNat + 30 ∧
    x.now.time.toNat ≤ (x.side q).time.toNat + x.limits.maxAge.toNat ∧
    c.slot.toNat ≤ x.now.slot.toNat + m.maxStaleness.toNat := by
  have fresh := (goodSide h q mode).2.2.1
  rw [Percolator.Oracles.Audit.AdapterRead.Young, ite_eq_left pyth] at fresh
  exact ⟨fresh.1, fresh.2, coreWindow h⟩

/-- The crank's stored average can already be a full window old when it
    sets the market's clock. No assumption about a change in mark value. -/
theorem hybridMovedAt (h : Linked x c m) (hybrid : x.limits.hybrid = true) :
    c.slot.toNat ≤ x.average.movedAt.toNat + 2 * m.maxStaleness.toNat := by
  obtain ⟨_, ⟨_, hb, _, _, _⟩, _, _⟩ := thePrice x m.markPrice h.decision
  simp [Facts.Base, hybrid] at hb
  obtain ⟨_, _, _, past, near⟩ := hb
  rw [UInt64.le_iff_toNat_le, UInt64.toNat_sub_of_le _ _ past, h.horizon] at near
  have upper := coreWindow h
  omega

/-- The origin premise is about the publication which last updated the
    average. The current side's lookedAt slot is not an origin witness. -/
theorem hybridSlots (h : Linked x c m) (hybrid : x.limits.hybrid = true)
    (publication : Nat) (origin : x.average.movedAt.toNat ≤ publication + x.limits.maxAge.toNat) :
    c.slot.toNat ≤ publication + x.limits.maxAge.toNat + 2 * m.maxStaleness.toNat :=
  Nat.le_trans (hybridMovedAt h hybrid) (Nat.add_le_add_right origin _)

/-- Proposed app policy for a slot-based pair. The crank can shorten
    eligibility, but can never extend the older publication's deadline. -/
def deadline (last window base quote budget : Nat) : Nat :=
  min (last + window) (min (base + budget) (quote + budget))

theorem bothLegs (now last window base quote budget : Nat) :
    now ≤ deadline last window base quote budget ↔
      now ≤ last + window ∧ now ≤ base + budget ∧ now ≤ quote + budget := by
  simp only [deadline, Nat.le_min]

theorem noRenewal (now base budget : Nat) (expired : base + budget < now)
    (anyCrank anyWindow anyQuote : Nat) :
    ¬ now ≤ deadline anyCrank anyWindow base anyQuote budget := by
  intro live
  exact Nat.not_le_of_lt expired ((bothLegs _ _ _ _ _ _).mp live).2.1

theorem quoteNoRenewal (now quote budget : Nat) (expired : quote + budget < now)
    (anyCrank anyWindow anyBase : Nat) :
    ¬ now ≤ deadline anyCrank anyWindow anyBase quote budget := by
  intro live
  exact Nat.not_le_of_lt expired ((bothLegs _ _ _ _ _ _).mp live).2.2

/-- Using one cutoff for both age tests leaves no gap between them.
    This only partitions time and grants no wind-down authority. -/
theorem afterDeadline (now last window base quote budget : Nat) :
    deadline last window base quote budget < now ↔
      last + window < now ∨ base + budget < now ∨ quote + budget < now := by
  have test := bothLegs now last window base quote budget
  omega

theorem hybridBudget (s f b : Nat) :
    f + 2 * s ≤ b ↔ f ≤ b ∧ s ≤ (b - f) / 2 := by omega

example : deadline 1105 100 1000 1105 150 = 1150 := by decide

#print axioms liveSlots
#print axioms pythAtCrank
#print axioms hybridMovedAt
#print axioms hybridSlots
#print axioms noRenewal
#print axioms quoteNoRenewal
#print axioms afterDeadline
#print axioms hybridBudget

/-- Merely shortening Young leaves a time interval where Op 14's original
    age predicate is false. This is about a hypothetical partial change.
    Other rules for Op 14 are independent of the age test. -/
theorem oneSidedGap (last window now : UInt64) (base quote budget : Nat)
    (past : deadline last.toNat window.toNat base quote budget < now.toNat)
    (core : now.toNat ≤ last.toNat + window.toNat) :
    ¬ now.toNat ≤ deadline last.toNat window.toNat base quote budget ∧
    ¬ (last ≤ now ∧ window < now - last) := by
  rw [Percolator.Core.Audit.Cranks.stale_iff]
  exact ⟨Nat.not_le_of_lt past, Nat.not_lt_of_le core⟩

/-- A conservative check if only the last average update and its
    feed-age guarantee are available. Slot feeds only. -/
theorem conservativeBase (movedAt feedAge publication budget now : Nat)
    (origin : movedAt ≤ publication + feedAge)
    (check : now ≤ movedAt - feedAge + budget) :
    now ≤ publication + budget := by omega

#print axioms oneSidedGap
#print axioms conservativeBase
end Qavvi.MarkAge

/-!
Synthetic inputs to the upstream adapter decision. These examples establish
arithmetic at that boundary only. Reachability and Core acceptance are separate.
-/
namespace Qavvi.RatioFixture

open Percolator.Oracle
open Percolator.Oracles.Audit.AdapterCrank (Facts)

deriving instance DecidableEq for Except

set_option maxRecDepth 4096

/-- Both feeds use slots. The stale base was published at 1000 and incorporated
    at 1005. Each crank looks at both sides and gets a new quote. -/
def frame (slot previousMark quotePrice : UInt64) : Facts :=
  { side := fun isQuote =>
      if isQuote then
        ⟨slot, true, slot, quotePrice, 0, slot, slot⟩
      else
        ⟨1000, false, 1000, 1000000, 0, 1000, slot⟩
    pyth := fun _ => false
    hasQuote := true
    average := ⟨1000000, 1005⟩
    limits := ⟨5, 100, true, true, 100⟩
    market := ⟨previousMark, 10, slot - 1, false⟩
    now := ⟨slot, 0⟩ }

def at1104 : Facts := frame 1104 999999 1000000
def at1105 : Facts := frame 1105 1000000 999999

theorem initialLag : freshAt false ⟨1005, 0⟩ (at1105.side false).time at1105.limits.maxAge = true :=
  by decide +kernel

theorem staleBaseFreshQuote :
    liveNow (at1105.side false) false at1105.limits at1105.now = false ∧
    liveNow (at1105.side true) false at1105.limits at1105.now = true := by decide +kernel

theorem firstDecision : at1104.decides = .ok 1000000 := by decide +kernel

/-- The quote falls by one unit. The rounded ratio rises by one, within the step limit. -/
theorem secondDecision : at1105.decides = .ok 1000001 := by decide +kernel

theorem unchangedQuote : (frame 1105 1000000 1000000).decides = .ok 1000000 := by decide +kernel

/-- A new quote one slot later cannot extend the adapter's average horizon. -/
theorem pastHorizon :
    (frame 1106 1000001 999999).decides = .error Percolator.OracleAdapter.OErr.feedStale :=
  by decide +kernel

/-- Same slot, prior mark, quote and base value. The base was just published and incorporated. -/
def freshTwin : Facts :=
  { at1105 with
    side := fun isQuote =>
      if isQuote then at1105.side true else ⟨1105, true, 1105, 1000000, 0, 1105, 1105⟩
    average := ⟨1000000, 1105⟩ }

theorem sameDecision : at1105.decides = freshTwin.decides := by decide +kernel

theorem differentAges :
    at1105.now.slot.toNat - (at1105.side false).time.toNat = 105 ∧
    freshTwin.now.slot.toNat - (freshTwin.side false).time.toNat = 0 := by decide +kernel

open Qavvi.MarkAge

/-- Here the fixtures identify which publication supplied the average. -/
def withinBudget (x : Facts) : Prop :=
  1151 ≤ deadline x.now.slot.toNat x.limits.horizon.toNat
    (x.side false).time.toNat (x.side true).time.toNat 150

/-- A rule seeing only the decision, crank slot and window cannot recover
    the 150-slot publication-age policy even for these two inputs.
    The observation slot (1151) and the budget are the same in both. -/
theorem noMarkOnlyRule :
    ¬ ∃ rule : Except UInt64 UInt64 → UInt64 → UInt64 → Prop,
      ∀ x : Facts, (x = at1105 ∨ x = freshTwin) →
        (rule x.decides x.now.slot x.limits.horizon ↔ withinBudget x) := by
  rintro ⟨rule, correct⟩
  have stale : ¬ withinBudget at1105 := by
    unfold withinBudget
    decide
  have fresh : withinBudget freshTwin := by
    unfold withinBudget
    decide
  have a := (correct at1105 (.inl rfl)).mp
  rw [sameDecision] at a
  exact stale (a ((correct freshTwin (.inr rfl)).mpr fresh))

#print axioms firstDecision
#print axioms secondDecision
#print axioms pastHorizon
#print axioms noMarkOnlyRule
end Qavvi.RatioFixture
