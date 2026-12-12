; id: N2
; expect: sat
; claim: The steps compose into a whole market with terms CreateMarket accepts: mint 4 sets, wait, propose Yes, veto, let the decision window lapse to Void, redeem 3 YES for half a unit each, then burn a set for a unit. Every state on the way is solvent.
; mirrors: spec §1, §4; outcome.ak:133-136
; show: md t1 c1 t2 phi vhi t5 c5 c6 c7 sy7 sn7
(declare-const t0 Int) (declare-const c0 Int) (declare-const sy0 Int) (declare-const sn0 Int)
(declare-const md1 Market) (declare-const t1 Int) (declare-const c1 Int) (declare-const sy1 Int) (declare-const sn1 Int)
(declare-const md2 Market) (declare-const t2 Int) (declare-const c2 Int) (declare-const sy2 Int) (declare-const sn2 Int)
(declare-const md3 Market) (declare-const t3 Int) (declare-const c3 Int) (declare-const sy3 Int) (declare-const sn3 Int)
(declare-const md4 Market) (declare-const t4 Int) (declare-const c4 Int) (declare-const sy4 Int) (declare-const sn4 Int)
(declare-const md5 Market) (declare-const t5 Int) (declare-const c5 Int) (declare-const sy5 Int) (declare-const sn5 Int)
(declare-const md6 Market) (declare-const t6 Int) (declare-const c6 Int) (declare-const sy6 Int) (declare-const sn6 Int)
(declare-const md7 Market) (declare-const t7 Int) (declare-const c7 Int) (declare-const sy7 Int) (declare-const sn7 Int)
(declare-const mint Acct) (declare-const redeem Acct) (declare-const burn Acct)
(declare-const plo OptInt) (declare-const phi OptInt) (declare-const vlo OptInt) (declare-const vhi OptInt)
(assert (terms-ok md))
; Timing CreateMarket accepts (outcome.ak:133-136) for a market created at
; time 0, with a positive challenge window (config.ak:58). The theorems do
; not need these.
(assert (and (> (challenge-window md) 0) (>= (cutoff md) 1) (>= (resolve-after md) (cutoff md))
             (> (resolution-timeout md) (resolve-after md))
             (> (claim-deadline md) (+ (resolution-timeout md) (* 2 (challenge-window md))))))
(assert (initial md c0 sy0 sn0))
(assert (and (= c0 0) (= t0 0)))
(assert (and (step-acct md t0 c0 sy0 sn0 mint md1 t1 c1 sy1 sn1) (= (a-yes mint) 4)))
(assert (step-tick md1 t1 c1 sy1 sn1 md2 t2 c2 sy2 sn2))
(assert (step-propose md2 t2 c2 sy2 sn2 Yes plo phi md3 t3 c3 sy3 sn3))
(assert (step-veto md3 t3 c3 sy3 sn3 vlo vhi md4 t4 c4 sy4 sn4))
(assert (step-tick md4 t4 c4 sy4 sn4 md5 t5 c5 sy5 sn5))
(assert (= (effective (status md5) (resolution-timeout md5) (Some t5)) (Final VoidOutcome)))
(assert (and (step-acct md5 t5 c5 sy5 sn5 redeem md6 t6 c6 sy6 sn6) (= (a-yes redeem) (- 3)) (= (a-no redeem) 0)
             (= c6 (- c5 (div (* 3 (unit md)) 2)))))
(assert (and (step-acct md6 t6 c6 sy6 sn6 burn md7 t7 c7 sy7 sn7) (= (a-yes burn) (- 1)) (= (a-no burn) (- 1))
             (= c7 (- c6 (unit md)))))
(assert (<= t7 (claim-deadline md)))
(assert (and (solvent md1 t1 c1 sy1 sn1) (solvent md2 t2 c2 sy2 sn2) (solvent md3 t3 c3 sy3 sn3)
             (solvent md4 t4 c4 sy4 sn4) (solvent md5 t5 c5 sy5 sn5) (solvent md6 t6 c6 sy6 sn6)
             (solvent md7 t7 c7 sy7 sn7)))
(check-sat)
