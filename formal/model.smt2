; Verdict: the arithmetic of one market, as SMT-LIB 2.6 for z3.
;
; This file mirrors the Aiken that decides how much collateral may enter or
; leave a market's pools, and when: on-chain/lib/verdict/phase.ak (effective
; resolution, fee, payout), on-chain/lib/verdict/accountant.ak (the case
; table), the withdraw handler of on-chain/validators/pool.ak (the three
; modes) and the status arcs of on-chain/validators/outcome.ak. Every
; definition cites the lines it mirrors. Integers are unbounded, as in
; Plutus.
;
; What it does not model: Plutus evaluation, the encoding of datums and
; values, hashing, signatures, and the ledger beyond the facts listed under
; "Ledger facts" below. Those are covered by the Aiken and emulator tests.
; formal/README.md lists every assumption.
;
; formal/prove.mjs prepends this file to each query in formal/queries/.
; formal/controls.json edits single lines of it to show that the theorems
; fail when a rule is dropped, so keep each mirrored rule on its own line.

; ------------------------------------------------------------------ types

; types.ak:16-20
(declare-datatypes ((Outcome 0)) (((Yes) (No) (VoidOutcome))))

; types.ak:31-36
(declare-datatypes ((Status 0))
  (((Open)
    (Proposed (p-outcome Outcome) (finalize-after Int))
    (Disputed (proposed Outcome) (decide-by Int))
    (Decided (d-outcome Outcome)))))

; types.ak:39-43
(declare-datatypes ((Effective 0)) (((Final (final-outcome Outcome)) (TimedOut) (Pending))))

; Option<Int>, for the bounds of a validity range (phase.ak:13-26).
(declare-datatypes ((OptInt 0)) (((None) (Some (some-val Int)))))

; The numeric fields of MarketDatum (types.ak:47-64). The others (ids,
; addresses, credentials) decide who may act, not how much moves.
(declare-datatypes ((Market 0))
  (((mk-market
      (unit Int)
      (cutoff Int)
      (resolve-after Int)
      (resolution-timeout Int)
      (challenge-window Int)
      (claim-deadline Int)
      (mint-fee-bps Int)
      (creator-share-bps Int)
      (status Status)))))

; outcome.ak:83: a continuation changes only `status`.
(define-fun with-status ((md Market) (s Status)) Market
  (mk-market (unit md) (cutoff md) (resolve-after md) (resolution-timeout md)
             (challenge-window md) (claim-deadline md) (mint-fee-bps md)
             (creator-share-bps md) s))

; accountant.ak:10-21
(declare-datatypes ((Label 0))
  (((KMint) (KMintUnequal) (KMixed) (KBurnSet) (KRedeem) (KUnpairedPending)
    (KMerge) (KTouch) (KMintLate) (KAccountAfterDeadline))))

; accountant.ak:24-39
(declare-datatypes ((Obs 0))
  (((mk-obs (yes-minted Int) (no-minted Int) (pools-in Int) (pools-out Int)
            (delta Int) (lo OptInt) (hi OptInt)))))

; --------------------------------------------- phase.ak: resolution, fee, payout

; phase.ak:39-61. Status is evaluated before time.
(define-fun effective ((s Status) (resolution-timeout Int) (lo OptInt)) Effective
  (ite ((_ is Open) s)
       ; phase.ak:41-46
       (ite (and ((_ is Some) lo) (> (some-val lo) resolution-timeout)) TimedOut Pending)
  (ite ((_ is Proposed) s)
       ; phase.ak:47-52
       (ite (and ((_ is Some) lo) (>= (some-val lo) (finalize-after s))) (Final (p-outcome s)) Pending)
  (ite ((_ is Disputed) s)
       ; phase.ak:53-58
       (ite (and ((_ is Some) lo) (>= (some-val lo) (decide-by s))) (Final VoidOutcome) Pending)
       ; phase.ak:59
       (Final (d-outcome s))))))

; phase.ak:64-66. Aiken's `/` is Plutus divideInteger, which rounds towards
; minus infinity; SMT-LIB `div` by a positive constant does the same.
(define-fun fee ((k Int) (u Int) (bps Int)) Int
  (div (+ (* k u bps) 9999) 10000))

; phase.ak:70-83
(define-fun payout ((e Effective) (u Int) (y Int) (n Int)) OptInt
  (ite (= y n)
       ; phase.ak:71-73: complete sets pay `unit` each, whatever the resolution.
       (Some (* y u))
  (ite (= e (Final Yes)) (Some (* y u))
  (ite (= e (Final No)) (Some (* n u))
  (ite (= e (Final VoidOutcome)) (Some (div (* (+ y n) u) 2))
  (ite (= e TimedOut) (Some (div (* (+ y n) u) 2))
       ; phase.ak:80
       None))))))

; ----------------------------------------------- accountant.ak: the case table

; accountant.ak:43-74
(define-fun classify ((md Market) (ob Obs)) Label
  (let ((y (yes-minted ob)) (n (no-minted ob)))
  ; accountant.ak:46-47 (K12)
  (ite (not (and ((_ is Some) (hi ob)) (<= (some-val (hi ob)) (claim-deadline md))))
       KAccountAfterDeadline
  ; accountant.ak:48
  (ite (or (> y 0) (> n 0))
       ; accountant.ak:49-50 (K3)
       (ite (< (* y n) 0) KMixed
       ; accountant.ak:51-52 (K2)
       (ite (distinct y n) KMintUnequal
       ; accountant.ak:53-54 (K1)
       (ite (and (= (status md) Open) ((_ is Some) (hi ob)) (<= (some-val (hi ob)) (cutoff md)))
            KMint
            ; accountant.ak:55-56 (K11)
            KMintLate)))
  ; accountant.ak:58
  (ite (or (< y 0) (< n 0))
       ; accountant.ak:59-60 (K4)
       (ite (= y n) KBurnSet
       ; accountant.ak:62-67 (K5-K8, K9)
       (ite ((_ is Some) (payout (effective (status md) (resolution-timeout md) (lo ob)) (unit md) 0 1))
            KRedeem
            KUnpairedPending))
  ; accountant.ak:69-72 (K10, K10x)
  (ite (and (>= (pools-in ob) 2) (= (pools-out ob) 1)) KMerge KTouch))))))

; accountant.ak:79-96. `mint-extra` is the thunk of pool.ak:225-244 (Settings
; not paused, K16), evaluated only for a mint.
(define-fun account-ok ((md Market) (ob Obs) (mint-extra Bool)) Bool
  (let ((l (classify md ob)) (u (unit md)))
  (ite (= l KMint)
       ; accountant.ak:81-84
       (and mint-extra (>= (delta ob) (+ (* (yes-minted ob) u) (fee (yes-minted ob) u (mint-fee-bps md)))))
  (ite (= l KBurnSet)
       ; accountant.ak:85
       (>= (delta ob) (* (yes-minted ob) u))
  (ite (= l KRedeem)
       ; accountant.ak:86-92: `expect Some(owed)`, then delta >= -owed.
       (let ((owed (payout (effective (status md) (resolution-timeout md) (lo ob)) u (- (yes-minted ob)) (- (no-minted ob)))))
         (and ((_ is Some) owed) (>= (delta ob) (- (some-val owed)))))
  (ite (= l KMerge)
       ; accountant.ak:93
       (>= (delta ob) 0)
       ; accountant.ak:94
       false))))))

; accountant.ak:99-102: (protocol cut, creator cut).
(define-fun sweep-creator ((residual Int) (bps Int)) Int (div (* residual bps) 10000))
(define-fun sweep-protocol ((residual Int) (bps Int)) Int (- residual (sweep-creator residual bps)))

; ------------------------------------------- pool.ak: one accountant transaction

; The pool inputs of an accountant transaction (pool.ak:118-123), all of the
; redeemer's market (W2). Anyone can pay a UTxO to the pool address with any
; datum, so besides the market's canonical PoolDatum (pool.ak:27-36) there
; may be planted pools, whose datum names the market but differs, for
; example in its claim deadline. The inputs are:
;   NoPools     none;
;   Canonical   all canonical: their collateral is part of C;
;   Planted     all with one planted datum, its claim deadline given;
;   Mixed       canonical and planted together, a planted datum at the head
;               of the list (`d` in pool.ak:141), its claim deadline given.
; Planted pools with several different datums are refused in every mode,
; like Mixed (pool.ak:142, 204), so they are left out.
(declare-datatypes ((PoolsIn 0))
  (((NoPools) (Canonical) (Planted (planted-claim Int)) (Mixed (mixed-claim Int)))))

; What the withdraw handler reads from one transaction for market m.
;   a-yes, a-no     signed YES and NO quantities minted (pool.ak:129-130)
;   a-npin          number of pool inputs (pool.ak:118-121)
;   a-npout         number of outputs at the pool credential (pool.ak:131-134)
;   a-in            collateral in the canonical pool inputs
;   a-pin           collateral in the planted pool inputs
;   a-out           collateral in the pool outputs
;   a-lo, a-hi      finite validity bounds, if any (pool.ak:135-136)
;   a-extra         the mint-only checks of pool.ak:225-244
;   a-oplanted      the pool output carries a datum other than canonical(md),
;                   for example a PoolDatum for the market with an earlier
;                   claim deadline or other payees. Its collateral is then not
;                   part of C, since a sweep reads that datum (pool.ak:141-145)
(declare-datatypes ((Acct 0))
  (((mk-acct (a-yes Int) (a-no Int) (a-pools PoolsIn) (a-npin Int) (a-npout Int)
             (a-in Int) (a-pin Int) (a-out Int) (a-lo OptInt) (a-hi OptInt) (a-extra Bool)
             (a-oplanted Bool)))))

; pool.ak:137-139
(define-fun pure-burn ((tx Acct)) Bool
  (and (= (a-pools tx) NoPools) (= (a-npout tx) 0)
       (<= (a-yes tx) 0) (<= (a-no tx) 0)
       (or (distinct (a-yes tx) 0) (distinct (a-no tx) 0))))

; The claim deadline in the datum at the head of the pool inputs (`d` in
; pool.ak:141): the market's own for a canonical pool (pool.ak:31).
(define-fun pools-claim ((md Market) (p PoolsIn)) Int
  (ite ((_ is Planted) p) (planted-claim p)
  (ite ((_ is Mixed) p) (mixed-claim p)
       (claim-deadline md))))

; pool.ak:140-151
(define-fun sweep-mode ((md Market) (tx Acct)) Bool
  (and (distinct (a-pools tx) NoPools)
       ; pool.ak:142: every pool input carries the same datum.
       (not ((_ is Mixed) (a-pools tx)))
       ((_ is Some) (a-lo tx))
       (> (some-val (a-lo tx)) (pools-claim md (a-pools tx)))))

; pool.ak:170-173. The two cuts (pool.ak:174-185) are paid by outputs away
; from the pool, so they decide where the residual goes, not how much leaves.
(define-fun sweep-ok ((tx Acct)) Bool
  (and (= (a-npout tx) 0) (<= (a-yes tx) 0) (<= (a-no tx) 0)))

; pool.ak:208-220 (AC4: delta = collateral out - collateral in, over every
; pool input).
(define-fun acct-obs ((tx Acct)) Obs
  (mk-obs (a-yes tx) (a-no tx) (a-npin tx) (a-npout tx)
          (- (a-out tx) (+ (a-in tx) (a-pin tx))) (a-lo tx) (a-hi tx)))

; pool.ak:188-246
(define-fun account-mode-ok ((md Market) (tx Acct)) Bool
  (and
    ; pool.ak:204 (AC2): every pool input carries canonical(md).
    (or (= (a-pools tx) NoPools) (= (a-pools tx) Canonical))
    ; pool.ak:205 (AC3): at most one pool output.
    (<= (a-npout tx) 1)
    ; pool.ak:206 with pool.ak:52 (AC3): the pool output is clean, so it
    ; carries canonical(md) and its collateral stays part of C.
    (not (a-oplanted tx))
    ; pool.ak:222-245
    (account-ok md (acct-obs tx) (a-extra tx))))

; pool.ak:152-157: PURE_BURN, then SWEEP, then ACCOUNT.
(define-fun accountant-accepts ((md Market) (tx Acct)) Bool
  (ite (pure-burn tx) true
  (ite (sweep-mode md tx) (sweep-ok tx)
       (account-mode-ok md tx))))

; ------------------------------------------------------------- ledger facts
;
; L1 A transaction is valid at time t only if lo <= t < hi for each bound it
;    sets (the ledger's validity interval; hi is exclusive, spec I12).
; L2 Burning needs the tokens, so a supply never goes below zero.
; L3 Spent pool collateral is part of what the pools held; quantities in
;    outputs are not negative.
; L4 Time never goes backwards.
; L5 A pool UTxO is spent and a position minted or burnt only in a
;    transaction that runs the accountant (K15: pool.ak:95-97, 100-109), for
;    exactly one market (W1: pool.ak:115), touching only that market's pools
;    and names (W2, W3: pool.ak:123, 128). So every other transaction leaves
;    C, S_Y and S_N alone, except that anyone may pay collateral into a UTxO
;    at the pool credential with the canonical datum.

; L1
(define-fun valid-at ((lo OptInt) (hi OptInt) (t Int)) Bool
  (and (=> ((_ is Some) lo) (<= (some-val lo) t))
       (=> ((_ is Some) hi) (< t (some-val hi)))))

; L1-L3 for one accountant transaction at time t, on pools holding c and
; supplies sy, sn.
(define-fun acct-wf ((tx Acct) (t Int) (c Int) (sy Int) (sn Int)) Bool
  (and (valid-at (a-lo tx) (a-hi tx) t)
       (>= (a-npin tx) 0)
       (= (= (a-pools tx) NoPools) (= (a-npin tx) 0))
       (>= (a-npout tx) 0)
       (>= (a-out tx) 0)
       (=> (= (a-npout tx) 0) (= (a-out tx) 0))
       (=> (= (a-npout tx) 0) (not (a-oplanted tx)))
       (=> ((_ is Mixed) (a-pools tx)) (>= (a-npin tx) 2))
       (>= (a-in tx) 0)
       (<= (a-in tx) c)
       (=> (or (= (a-pools tx) NoPools) ((_ is Planted) (a-pools tx))) (= (a-in tx) 0))
       (>= (a-pin tx) 0)
       (=> (or (= (a-pools tx) NoPools) (= (a-pools tx) Canonical)) (= (a-pin tx) 0))
       (>= (+ sy (a-yes tx)) 0)
       (>= (+ sn (a-no tx)) 0)))

; ----------------------------------------------------- the market's terms

; What CreateMarket and the config bounds guarantee about the terms the
; arithmetic reads. The terms never change afterwards (outcome.ak:83).
;
; `md-half` is the witness that the unit is even: unit = 2 * md-half. Lemma
; L1 shows this is the validator's `unit % 2 == 0`. z3 reasons about the
; witness far more reliably than about `mod`.
(declare-const md-half Int)
(define-fun terms-ok ((md Market)) Bool
  (and
    ; outcome.ak:124 with config.ak:50 (unit >= min_unit > 0)
    (> (unit md) 0)
    ; outcome.ak:125 (C6), with config.ak:52
    (= (unit md) (* 2 md-half))
    ; outcome.ak:127 with config.ak:55 (C7, CF5)
    (>= (mint-fee-bps md) 0)
    (<= (mint-fee-bps md) 200)
    ; outcome.ak:128 with config.ak:56 (C7, CF6)
    (>= (creator-share-bps md) 0)
    (<= (creator-share-bps md) 5000)))

; --------------------------------------------- a market with free terms
;
; The queries reason about `md`, one market whose terms are all free
; variables. They are declared one by one, rather than `md` itself, so that
; z3's non-linear arithmetic sees the unit as a plain integer.
(declare-const md-unit Int)
(declare-const md-cutoff Int)
(declare-const md-resolve-after Int)
(declare-const md-resolution-timeout Int)
(declare-const md-challenge-window Int)
(declare-const md-claim-deadline Int)
(declare-const md-mint-fee-bps Int)
(declare-const md-creator-share-bps Int)
(declare-const md-status Status)
(define-fun md () Market
  (mk-market md-unit md-cutoff md-resolve-after md-resolution-timeout md-challenge-window
             md-claim-deadline md-mint-fee-bps md-creator-share-bps md-status))

; ------------------------------------------- outcome.ak: the three status arcs
;
; Who may act (PR3, VT2, AR2) is left free: the model lets anyone propose,
; veto or decide any outcome, so it covers a resolver or guardian that lies.

; outcome.ak:189-210 (PR1, PR2; PR4 writes `propose-status`)
(define-fun propose-ok ((md Market) (lo OptInt) (hi OptInt)) Bool
  (and (= (status md) Open)
       ((_ is Some) lo)
       ((_ is Some) hi)
       (>= (some-val lo) (resolve-after md))
       (<= (some-val hi) (resolution-timeout md))))

; outcome.ak:207
(define-fun propose-status ((md Market) (o Outcome) (hi OptInt)) Status
  (Proposed o (+ (some-val hi) (challenge-window md))))

; outcome.ak:211-229 (VT1; VT3 writes `veto-status`)
(define-fun veto-ok ((md Market) (hi OptInt)) Bool
  (and ((_ is Proposed) (status md))
       ((_ is Some) hi)
       (< (some-val hi) (finalize-after (status md)))))

; outcome.ak:226
(define-fun veto-status ((md Market) (hi OptInt)) Status
  (Disputed (p-outcome (status md)) (+ (some-val hi) (challenge-window md))))

; outcome.ak:230-242 (AR1; AR3 writes Decided{o})
(define-fun arbitrate-ok ((md Market) (hi OptInt)) Bool
  (and ((_ is Disputed) (status md))
       ((_ is Some) hi)
       (< (some-val hi) (decide-by (status md)))))

; ------------------------------------------------------- invariant I1
;
; spec/verdict.md §6 I1: until the claim deadline, the market's collateral C
; is at least its liability L: unit * max(S_Y, S_N) while pending, and once
; final, what every outstanding token is owed by spec §1. This is written
; from the spec, not from `payout`, so the proof also checks that `payout`
; pays what the spec says. "Pending" and "final" are the effective
; resolution at the current time t, the latest lower bound any transaction
; can have (L1).

(define-fun liability ((md Market) (t Int) (sy Int) (sn Int)) Int
  (let ((e (effective (status md) (resolution-timeout md) (Some t))) (u (unit md)))
    (ite (= e Pending) (ite (>= sy sn) (* sy u) (* sn u))
    ; spec §1: a winning token pays unit, a losing token 0, ...
    (ite (= e (Final Yes)) (* sy u)
    (ite (= e (Final No)) (* sn u)
    ; ... and under Void or a timeout every token pays unit / 2.
         (* (+ sy sn) (div u 2)))))))

(define-fun solvent ((md Market) (t Int) (c Int) (sy Int) (sn Int)) Bool
  (=> (<= t (claim-deadline md)) (>= c (liability md t sy sn))))

(define-fun state-wf ((c Int) (sy Int) (sn Int)) Bool
  (and (>= c 0) (>= sy 0) (>= sn 0)))

; ------------------------------------------------------ the step relation
;
; One step from (md, t, c, sy, sn) to (md2, t2, c2, sy2, sn2). Every way the
; state can change is one of these (L5).

; Time passes (L4).
(define-fun step-tick ((md Market) (t Int) (c Int) (sy Int) (sn Int)
                       (md2 Market) (t2 Int) (c2 Int) (sy2 Int) (sn2 Int)) Bool
  (and (= md2 md) (>= t2 t) (= c2 c) (= sy2 sy) (= sn2 sn)))

; Anyone pays collateral to the pool credential with the canonical datum (L5).
(define-fun step-donate ((md Market) (t Int) (c Int) (sy Int) (sn Int)
                         (md2 Market) (t2 Int) (c2 Int) (sy2 Int) (sn2 Int)) Bool
  (and (= md2 md) (= t2 t) (>= c2 c) (= sy2 sy) (= sn2 sn)))

; ProposeResolution{o}.
(define-fun step-propose ((md Market) (t Int) (c Int) (sy Int) (sn Int)
                          (o Outcome) (lo OptInt) (hi OptInt)
                          (md2 Market) (t2 Int) (c2 Int) (sy2 Int) (sn2 Int)) Bool
  (and (valid-at lo hi t) (propose-ok md lo hi)
       (= md2 (with-status md (propose-status md o hi)))
       (= t2 t) (= c2 c) (= sy2 sy) (= sn2 sn)))

; Veto.
(define-fun step-veto ((md Market) (t Int) (c Int) (sy Int) (sn Int)
                       (lo OptInt) (hi OptInt)
                       (md2 Market) (t2 Int) (c2 Int) (sy2 Int) (sn2 Int)) Bool
  (and (valid-at lo hi t) (veto-ok md hi)
       (= md2 (with-status md (veto-status md hi)))
       (= t2 t) (= c2 c) (= sy2 sy) (= sn2 sn)))

; Arbitrate{o}.
(define-fun step-arbitrate ((md Market) (t Int) (c Int) (sy Int) (sn Int)
                            (o Outcome) (lo OptInt) (hi OptInt)
                            (md2 Market) (t2 Int) (c2 Int) (sy2 Int) (sn2 Int)) Bool
  (and (valid-at lo hi t) (arbitrate-ok md hi)
       (= md2 (with-status md (Decided o)))
       (= t2 t) (= c2 c) (= sy2 sy) (= sn2 sn)))

; One accountant transaction: C loses the canonical collateral spent and
; gains what the pool output holds if that output carries canonical(md); the
; supplies move by what was minted (negative: burnt).
(define-fun step-acct ((md Market) (t Int) (c Int) (sy Int) (sn Int) (tx Acct)
                       (md2 Market) (t2 Int) (c2 Int) (sy2 Int) (sn2 Int)) Bool
  (and (acct-wf tx t c sy sn) (accountant-accepts md tx)
       (= md2 md) (= t2 t)
       (= c2 (+ (- c (a-in tx)) (ite (a-oplanted tx) 0 (a-out tx))))
       (= sy2 (+ sy (a-yes tx)))
       (= sn2 (+ sn (a-no tx)))))

; A new market: CreateMarket writes status Open (outcome.ak:119); there are
; no positions yet, and whatever was paid to its pool address early counts.
(define-fun initial ((md Market) (c Int) (sy Int) (sn Int)) Bool
  (and (= (status md) Open) (>= c 0) (= sy 0) (= sn 0)))
