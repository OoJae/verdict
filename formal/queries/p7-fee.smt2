; id: P7
; expect: unsat
; claim: The mint fee rounds up, by less than one base unit, and is never negative.
; mirrors: spec Appendix A P7, K1; phase.ak:64-66; config.ak:55
; show: md k (fee k (unit md) (mint-fee-bps md))
(declare-const k Int)
(assert (terms-ok md))
(assert (> k 0))
(define-fun f () Int (fee k (unit md) (mint-fee-bps md)))
(define-fun exact () Int (* k (unit md) (mint-fee-bps md)))
(assert (not (and (>= (* 10000 f) exact) (< (* 10000 (- f 1)) exact) (>= f 0))))
(check-sat)
