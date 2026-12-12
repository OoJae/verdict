; id: I6.3
; expect: unsat
; claim: Once a market is final at time t, no status arc (propose, veto, decide) can run at t or later, so a final effective resolution never changes.
; mirrors: spec §6 I6; outcome.ak:189-242
; show: md t t2 vlo vhi (effective (status md) (resolution-timeout md) (Some t))
(declare-const t Int) (declare-const t2 Int) (declare-const vlo OptInt) (declare-const vhi OptInt)
(assert (distinct (effective (status md) (resolution-timeout md) (Some t)) Pending))
(assert (<= t t2))
(assert (valid-at vlo vhi t2))
(assert (or (propose-ok md vlo vhi) (veto-ok md vhi) (arbitrate-ok md vhi)))
(check-sat)
