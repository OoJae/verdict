; id: I7.1
; expect: unsat
; claim: Before the claim deadline, a holder of k complete sets can always burn them for k * unit: the accountant accepts the burn without Settings, and the pools hold enough to pay it.
; mirrors: spec §6 I7, K4; accountant.ak:59-60, 85
; show: md t c sy sn k npin
(declare-const t Int) (declare-const c Int) (declare-const sy Int) (declare-const sn Int)
(declare-const k Int) (declare-const npin Int)
(assert (terms-ok md))
(assert (state-wf c sy sn))
(assert (solvent md t c sy sn))
(assert (< t (claim-deadline md)))
(assert (and (> k 0) (<= k sy) (<= k sn)))
(assert (>= npin 1))
; Spend every canonical pool (npin of them, holding c), write back one pool
; with the rest and the canonical datum, no lower bound, upper bound t + 1,
; Settings checks failing.
(define-fun exit-tx () Acct
  (mk-acct (- k) (- k) Canonical npin 1 c 0 (- c (* k (unit md))) None (Some (+ t 1)) false false))
(assert (not (and (acct-wf exit-tx t c sy sn) (accountant-accepts md exit-tx))))
(check-sat)
