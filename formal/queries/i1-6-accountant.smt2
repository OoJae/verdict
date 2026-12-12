; id: I1.6
; expect: unsat
; claim: Every transaction the accountant accepts keeps a solvent market solvent: mint, set burn, redeem under each resolution, merge, pure burn and sweep.
; mirrors: spec §5 case table, §6 I1; pool.ak:111-249; accountant.ak:43-96; phase.ak:39-83
; show: md t c sy sn tx c2 sy2 sn2 (classify md (acct-obs tx)) (liability md t sy sn) (liability md2 t2 sy2 sn2)
(declare-const t Int) (declare-const c Int) (declare-const sy Int) (declare-const sn Int)
(declare-const md2 Market) (declare-const t2 Int) (declare-const c2 Int) (declare-const sy2 Int) (declare-const sn2 Int)
(declare-const tx Acct)
(assert (terms-ok md))
(assert (state-wf c sy sn))
(assert (solvent md t c sy sn))
(assert (step-acct md t c sy sn tx md2 t2 c2 sy2 sn2))
(assert (not (and (state-wf c2 sy2 sn2) (solvent md2 t2 c2 sy2 sn2))))
(check-sat)
