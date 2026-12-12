; id: P4
; expect: unsat
; claim: Burning y YES and n NO is never paid more than unit * max(y, n), under any resolution, and never a negative amount.
; mirrors: spec Appendix A P4; phase.ak:70-83
; show: md e y n (payout e (unit md) y n)
(declare-const e Effective) (declare-const y Int) (declare-const n Int)
(assert (terms-ok md))
(assert (and (>= y 0) (>= n 0)))
(define-fun p () OptInt (payout e (unit md) y n))
(assert ((_ is Some) p))
(assert (not (and (>= (some-val p) 0) (<= (some-val p) (* (unit md) (ite (>= y n) y n))))))
(check-sat)
