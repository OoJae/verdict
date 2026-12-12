; id: I7.2
; expect: unsat
; claim: Before the claim deadline, once a market is final, a holder can always redeem any unpaired YES and NO for what the resolution owes: the accountant accepts it without Settings, and the pools hold enough to pay it.
; mirrors: spec §6 I7, K5-K8; accountant.ak:62-67, 86-92
; show: md t c sy sn y n npin
(declare-const t Int) (declare-const c Int) (declare-const sy Int) (declare-const sn Int)
(declare-const y Int) (declare-const n Int) (declare-const npin Int)
(assert (terms-ok md))
(assert (state-wf c sy sn))
(assert (solvent md t c sy sn))
(assert (< t (claim-deadline md)))
(assert (distinct (effective (status md) (resolution-timeout md) (Some t)) Pending))
(assert (and (<= 0 y) (<= y sy) (<= 0 n) (<= n sn) (distinct y n)))
(assert (>= npin 1))
(define-fun owed () Int
  (some-val (payout (effective (status md) (resolution-timeout md) (Some t)) (unit md) y n)))
; Paid from every canonical pool, or, when nothing is owed, a pure burn.
(define-fun exit-tx () Acct
  (ite (> owed 0)
       (mk-acct (- y) (- n) Canonical npin 1 c 0 (- c owed) (Some t) (Some (+ t 1)) false false)
       (mk-acct (- y) (- n) NoPools 0 0 0 0 0 (Some t) (Some (+ t 1)) false false)))
(assert (not (and (acct-wf exit-tx t c sy sn) (accountant-accepts md exit-tx))))
(check-sat)
