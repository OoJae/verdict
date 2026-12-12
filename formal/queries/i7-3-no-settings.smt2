; id: I7.3
; expect: unsat
; claim: Only a mint depends on Settings and the role checks: every other transaction is accepted or refused the same way whether they pass or fail.
; mirrors: spec §6 I7, I8; pool.ak:222-245; accountant.ak:79-96
; show: md tx (classify md (acct-obs tx))
(declare-const tx Acct)
(define-fun with-extra ((b Bool)) Acct
  (mk-acct (a-yes tx) (a-no tx) (a-pools tx) (a-npin tx) (a-npout tx) (a-in tx) (a-pin tx) (a-out tx) (a-lo tx) (a-hi tx) b (a-oplanted tx)))
(assert (not (and (not (pure-burn tx)) (not (sweep-mode md tx)) (= (classify md (acct-obs tx)) KMint))))
(assert (distinct (accountant-accepts md (with-extra true)) (accountant-accepts md (with-extra false))))
(check-sat)
