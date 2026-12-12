; id: P8
; expect: unsat
; claim: The sweep's two cuts add up to the residual, neither is negative, and the creator's is not the larger.
; mirrors: spec Appendix A P8, K13; accountant.ak:99-102; config.ak:56
; show: md r (sweep-protocol r (creator-share-bps md)) (sweep-creator r (creator-share-bps md))
(declare-const r Int)
(assert (terms-ok md))
(assert (>= r 0))
(define-fun pc () Int (sweep-protocol r (creator-share-bps md)))
(define-fun cc () Int (sweep-creator r (creator-share-bps md)))
(assert (not (and (= (+ pc cc) r) (>= cc 0) (<= cc pc))))
(check-sat)
