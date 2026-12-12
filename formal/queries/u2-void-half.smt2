; id: U2
; expect: unsat
; claim: Under Void or a timeout every token pays exactly unit / 2: burning y YES and n NO pays (y + n) * unit / 2, with nothing rounded away and nothing extra.
; mirrors: spec §1; phase.ak:78-79; outcome.ak:125 (unit is even)
; show: md e y n (payout e (unit md) y n)
(declare-const e Effective) (declare-const y Int) (declare-const n Int)
(assert (terms-ok md))
(assert (and (>= y 0) (>= n 0)))
(assert (or (= e (Final VoidOutcome)) (= e TimedOut)))
(assert (not (= (* 2 (some-val (payout e (unit md) y n))) (* (unit md) (+ y n)))))
(check-sat)
