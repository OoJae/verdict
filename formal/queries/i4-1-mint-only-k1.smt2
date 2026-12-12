; id: I4.1
; expect: unsat
; claim: Positions are created only by a K1 mint: equal YES and NO, on an Open market, strictly before the cutoff, with the Settings and role checks passing, and the pools' collateral growing by the unit plus the fee for each set.
; mirrors: spec §6 I4, K1; accountant.ak:48-57, 81-84; pool.ak:137-139, 170-173, 206
; show: md t c sy sn tx c2 sy2 sn2
(declare-const t Int) (declare-const c Int) (declare-const sy Int) (declare-const sn Int)
(declare-const md2 Market) (declare-const t2 Int) (declare-const c2 Int) (declare-const sy2 Int) (declare-const sn2 Int)
(declare-const tx Acct)
(assert (terms-ok md))
(assert (state-wf c sy sn))
(assert (step-acct md t c sy sn tx md2 t2 c2 sy2 sn2))
(assert (or (> sy2 sy) (> sn2 sn)))
(define-fun k () Int (- sy2 sy))
(assert (not (and (= (- sy2 sy) (- sn2 sn))
                  (= (status md) Open)
                  (< t (cutoff md))
                  (a-extra tx)
                  (>= (- c2 c) (+ (* k (unit md)) (fee k (unit md) (mint-fee-bps md)))))))
(check-sat)
