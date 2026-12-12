; id: I1.2
; expect: unsat
; claim: Collateral paid into the market's pools from outside keeps it solvent.
; mirrors: spec §6 I1; ledger fact L5
; show: md t c sy sn c2
(declare-const t Int) (declare-const c Int) (declare-const sy Int) (declare-const sn Int)
(declare-const md2 Market) (declare-const t2 Int) (declare-const c2 Int) (declare-const sy2 Int) (declare-const sn2 Int)
(assert (terms-ok md))
(assert (state-wf c sy sn))
(assert (solvent md t c sy sn))
(assert (step-donate md t c sy sn md2 t2 c2 sy2 sn2))
(assert (not (and (state-wf c2 sy2 sn2) (solvent md2 t2 c2 sy2 sn2))))
(check-sat)
