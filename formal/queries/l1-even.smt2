; id: L1
; expect: unsat
; claim: An integer u satisfies the validator's `u % 2 == 0` (Plutus modInteger) exactly when u = 2 * h for some integer h, the form the model's terms use.
; mirrors: outcome.ak:125; config.ak:52
; show: u h
(declare-const u Int) (declare-const h Int)
(assert (or (and (= (mod u 2) 0) (not (= u (* 2 (div u 2)))))
            (and (= u (* 2 h)) (not (= (mod u 2) 0)))))
(check-sat)
