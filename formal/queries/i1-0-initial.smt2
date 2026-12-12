; id: I1.0
; expect: unsat
; claim: A new market is solvent.
; mirrors: spec §6 I1; outcome.ak:119
; show: md t c sy sn
(declare-const t Int) (declare-const c Int) (declare-const sy Int) (declare-const sn Int)
(assert (terms-ok md))
(assert (initial md c sy sn))
(assert (not (and (state-wf c sy sn) (solvent md t c sy sn))))
(check-sat)
