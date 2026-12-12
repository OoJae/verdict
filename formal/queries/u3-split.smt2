; id: U3
; expect: unsat
; claim: Once final, redeeming in two parts pays exactly what redeeming at once pays, so splitting or batching redemptions gains nothing and loses nothing.
; mirrors: spec §1; phase.ak:70-83; outcome.ak:125 (unit is even)
; show: md e y1 n1 y2 n2 (payout e (unit md) (+ y1 y2) (+ n1 n2)) (payout e (unit md) y1 n1) (payout e (unit md) y2 n2)
(declare-const e Effective)
(declare-const y1 Int) (declare-const n1 Int) (declare-const y2 Int) (declare-const n2 Int)
(assert (terms-ok md))
(assert (and (>= y1 0) (>= n1 0) (>= y2 0) (>= n2 0)))
(assert (distinct e Pending))
(define-fun u () Int (unit md))
(assert (not (= (some-val (payout e u (+ y1 y2) (+ n1 n2)))
                (+ (some-val (payout e u y1 n1)) (some-val (payout e u y2 n2))))))
(check-sat)
