; id: U1
; expect: unsat
; claim: No resolution pays more than the unit for a YES and a NO: redeemed separately, k YES and k NO together get exactly k * unit, under Yes, No, Void and a timeout.
; mirrors: spec §1; phase.ak:70-83
; show: md e k (payout e (unit md) k 0) (payout e (unit md) 0 k)
(declare-const e Effective) (declare-const k Int)
(assert (terms-ok md))
(assert (>= k 0))
(assert (distinct e Pending))
(assert (not (= (+ (some-val (payout e (unit md) k 0)) (some-val (payout e (unit md) 0 k))) (* k (unit md)))))
(check-sat)
