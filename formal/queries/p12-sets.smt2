; id: P12
; expect: unsat
; claim: k complete sets always pay exactly k * unit, whatever the resolution, pending included.
; mirrors: spec Appendix A P12; phase.ak:71-73
; show: md e k (payout e (unit md) k k)
(declare-const e Effective) (declare-const k Int)
(assert (terms-ok md))
(assert (>= k 0))
(assert (not (= (payout e (unit md) k k) (Some (* k (unit md))))))
(check-sat)
