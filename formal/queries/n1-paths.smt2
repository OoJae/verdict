; id: N1
; expect: sat sat sat sat sat sat sat sat sat sat sat sat sat
; claim: Every path the proof covers can actually be taken from a solvent market: a mint, a set burn, a redemption under Yes, No, Void and a timeout, a merge, a pure burn, a sweep, a sweep of planted pools before the deadline, and each status arc. Without this, a contradiction in the model would make every theorem hold vacuously.
; mirrors: spec §5
(declare-const t Int) (declare-const c Int) (declare-const sy Int) (declare-const sn Int)
(declare-const md2 Market) (declare-const t2 Int) (declare-const c2 Int) (declare-const sy2 Int) (declare-const sn2 Int)
(declare-const tx Acct) (declare-const o Outcome) (declare-const vlo OptInt) (declare-const vhi OptInt)
(assert (terms-ok md))
(assert (state-wf c sy sn))
(assert (solvent md t c sy sn))
(define-fun account-mode () Bool (and (not (pure-burn tx)) (not (sweep-mode md tx))))
(define-fun label () Label (classify md (acct-obs tx)))
(define-fun view () Effective (effective (status md) (resolution-timeout md) (a-lo tx)))
(define-fun acct () Bool (and (step-acct md t c sy sn tx md2 t2 c2 sy2 sn2) (<= t (claim-deadline md))))
; mint
(push) (assert (and acct account-mode (= label KMint))) (check-sat) (pop)
; set burn
(push) (assert (and acct account-mode (= label KBurnSet))) (check-sat) (pop)
; redeem under each resolution, paying something
(push) (assert (and acct account-mode (= label KRedeem) (= view (Final Yes)) (< c2 c))) (check-sat) (pop)
(push) (assert (and acct account-mode (= label KRedeem) (= view (Final No)) (< c2 c))) (check-sat) (pop)
(push) (assert (and acct account-mode (= label KRedeem) (= view (Final VoidOutcome)) (< c2 c))) (check-sat) (pop)
(push) (assert (and acct account-mode (= label KRedeem) (= view TimedOut) (< c2 c))) (check-sat) (pop)
; merge
(push) (assert (and acct account-mode (= label KMerge))) (check-sat) (pop)
; pure burn
(push) (assert (and acct (pure-burn tx))) (check-sat) (pop)
; sweep of the market's own pools, after the claim deadline
(push) (assert (and (step-acct md t c sy sn tx md2 t2 c2 sy2 sn2) (sweep-mode md tx) (= (a-pools tx) Canonical) (> (a-in tx) 0))) (check-sat) (pop)
; sweep of planted pools before the claim deadline, burning positions
(push) (assert (and acct (sweep-mode md tx) ((_ is Planted) (a-pools tx)) (< (a-yes tx) 0))) (check-sat) (pop)
; the three status arcs
(push) (assert (and (step-propose md t c sy sn o vlo vhi md2 t2 c2 sy2 sn2) (<= t (claim-deadline md)))) (check-sat) (pop)
(push) (assert (and (step-veto md t c sy sn vlo vhi md2 t2 c2 sy2 sn2) (<= t (claim-deadline md)))) (check-sat) (pop)
(push) (assert (and (step-arbitrate md t c sy sn o vlo vhi md2 t2 c2 sy2 sn2) (<= t (claim-deadline md)))) (check-sat) (pop)
