; id: T1
; expect: unsat
; claim: The accountant's classify gives every observation the row the spec's case table gives it, reading the table top to bottom.
; mirrors: spec §5 accountant case table, P13; accountant.ak:43-74
; show: md ob (classify md ob) (spec-row md ob)
(declare-const ob Obs)

; The rows of the spec's table, as its Shape column states them.
(define-fun spec-row ((md Market) (ob Obs)) Label
  (let ((Y (yes-minted ob)) (N (no-minted ob)))
  ; K12 after_deadline: `hi` missing or > claim_deadline
  (ite (or ((_ is None) (hi ob)) (> (some-val (hi ob)) (claim-deadline md))) KAccountAfterDeadline
  ; K3 mixed: one side minted, the other burnt
  (ite (or (and (> Y 0) (< N 0)) (and (< Y 0) (> N 0))) KMixed
  ; K2 mint_unequal: Y != N, at least one positive
  (ite (and (distinct Y N) (or (> Y 0) (> N 0))) KMintUnequal
  ; K1 mint: Y = N = k > 0, Open, hi <= cutoff
  (ite (and (= Y N) (> Y 0) (= (status md) Open) (<= (some-val (hi ob)) (cutoff md))) KMint
  ; K11 mint_late: Y = N > 0, not Open or hi > cutoff
  (ite (and (= Y N) (> Y 0)) KMintLate
  ; K4 burn_set: Y = N = -k
  (ite (and (= Y N) (< Y 0)) KBurnSet
  ; K5-K8 redeem: unpaired burn, effective resolution final
  (ite (and (<= Y 0) (<= N 0) (distinct Y N)
            (distinct (effective (status md) (resolution-timeout md) (lo ob)) Pending)) KRedeem
  ; K9 unpaired_pending: unpaired burn, effective resolution pending
  (ite (and (<= Y 0) (<= N 0) (distinct Y N)) KUnpairedPending
  ; K10 merge: Y = N = 0, >= 2 pools in, 1 out
  (ite (and (= Y 0) (= N 0) (>= (pools-in ob) 2) (= (pools-out ob) 1)) KMerge
  ; K10x touch: no mint, any other shape
  KTouch)))))))))))

(assert (distinct (classify md ob) (spec-row md ob)))
(check-sat)
