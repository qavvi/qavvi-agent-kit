import Percolator.Oracles.Proofs.AdapterCrank
import Percolator.Core.Audit.Positions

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
    rw [if_pos mode] at hq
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
  rw [Percolator.Oracles.Audit.AdapterRead.Young, if_pos pyth] at fresh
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

/-- If the same deadline governed both age tests, no slot would be in
    neither. This only partitions time and grants no wind-down authority. -/
theorem afterDeadline (now last window base quote budget : Nat) :
    deadline last window base quote budget < now ↔
      last + window < now ∨ base + budget < now ∨ quote + budget < now := by
  rw [← Nat.not_le, bothLegs]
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
end Qavvi.MarkAge
