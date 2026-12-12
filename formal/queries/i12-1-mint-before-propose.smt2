; id: I12.1
; expect: unsat
; claim: Where resolve_after is at or after the cutoff, every mint happens strictly before any proposal can, because a validity range's upper bound is exclusive.
; mirrors: spec §6 I12; accountant.ak:53; outcome.ak:197
; show: md t tp tx plo phi
(declare-const t Int) (declare-const c Int) (declare-const sy Int) (declare-const sn Int)
(declare-const md2 Market) (declare-const t2 Int) (declare-const c2 Int) (declare-const sy2 Int) (declare-const sn2 Int)
(declare-const tx Acct) (declare-const tp Int) (declare-const plo OptInt) (declare-const phi OptInt)
(assert (terms-ok md))
(assert (>= (resolve-after md) (cutoff md)))
; A transaction at t that mints positions ...
(assert (step-acct md t c sy sn tx md2 t2 c2 sy2 sn2))
(assert (> sy2 sy))
; ... and a proposal the market accepts at tp.
(assert (and (valid-at plo phi tp) (propose-ok md plo phi)))
(assert (not (< t tp)))
(check-sat)
