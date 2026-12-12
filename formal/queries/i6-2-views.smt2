; id: I6.2
; expect: unsat
; claim: A transaction valid at time t, whatever lower bound it picks (or none), sees either Pending or the market's effective resolution at t. No one can choose a different final answer by choosing a bound.
; mirrors: spec §6 I6, I12; phase.ak:39-61
; show: s rt t vlo (effective s rt vlo) (effective s rt (Some t))
(declare-const s Status) (declare-const rt Int) (declare-const t Int) (declare-const vlo OptInt)
(assert (valid-at vlo None t))
(assert (distinct (effective s rt vlo) Pending))
(assert (distinct (effective s rt vlo) (effective s rt (Some t))))
(check-sat)
