; id: I1.4
; expect: unsat
; claim: A veto keeps a solvent market solvent.
; mirrors: spec §6 I1; outcome.ak:211-229
; show: md t c sy sn vlo vhi md2 (liability md t sy sn) (liability md2 t2 sy2 sn2)
(declare-const t Int) (declare-const c Int) (declare-const sy Int) (declare-const sn Int)
(declare-const md2 Market) (declare-const t2 Int) (declare-const c2 Int) (declare-const sy2 Int) (declare-const sn2 Int)
(declare-const vlo OptInt) (declare-const vhi OptInt)
(assert (terms-ok md))
(assert (state-wf c sy sn))
(assert (solvent md t c sy sn))
(assert (step-veto md t c sy sn vlo vhi md2 t2 c2 sy2 sn2))
(assert (not (and (state-wf c2 sy2 sn2) (solvent md2 t2 c2 sy2 sn2))))
(check-sat)
