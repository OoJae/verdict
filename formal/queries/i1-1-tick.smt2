; id: I1.1
; expect: unsat
; claim: Time passing keeps a solvent market solvent: a liability can only fall when the market becomes final, and a final resolution does not change.
; mirrors: spec §6 I1; phase.ak:39-61
; show: md t c sy sn t2 (liability md t sy sn) (liability md2 t2 sy2 sn2)
(declare-const t Int) (declare-const c Int) (declare-const sy Int) (declare-const sn Int)
(declare-const md2 Market) (declare-const t2 Int) (declare-const c2 Int) (declare-const sy2 Int) (declare-const sn2 Int)
(assert (terms-ok md))
(assert (state-wf c sy sn))
(assert (solvent md t c sy sn))
(assert (step-tick md t c sy sn md2 t2 c2 sy2 sn2))
(assert (not (and (state-wf c2 sy2 sn2) (solvent md2 t2 c2 sy2 sn2))))
(check-sat)
