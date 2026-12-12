; id: I6.1
; expect: unsat
; claim: While the status stays the same, a final effective resolution stays final and unchanged as time passes.
; mirrors: spec §4 effective resolution, §6 I6, P10; phase.ak:39-61
; show: s rt t t2 (effective s rt (Some t)) (effective s rt (Some t2))
(declare-const s Status) (declare-const rt Int) (declare-const t Int) (declare-const t2 Int)
(assert (<= t t2))
(assert (distinct (effective s rt (Some t)) Pending))
(assert (distinct (effective s rt (Some t2)) (effective s rt (Some t))))
(check-sat)
