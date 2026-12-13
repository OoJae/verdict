# Preprod evidence

The transactions of Verdict's live runs on preprod, linked to Cardanoscan. The scripts' hashes, policy ids and addresses are in the README's [Preprod deployment](../README.md#preprod-deployment) section, and what each part does is in the README's short sections and in [`spec/verdict.md`](../spec/verdict.md).

The tables between `<!-- name:begin -->` and `<!-- name:end -->` markers are generated from `deployments/*.json` by `node scripts/gen-readme.mjs`, and CI fails if they drift. The other tables are kept by hand.

- [Staged markets on preprod](#staged-markets-on-preprod): one market in each phase of the lifecycle, and governance and exits while paused
- [Markets to trade now](#markets-to-trade-now)
- [A second stablecoin](#a-second-stablecoin): the committee allows USDCx
- [The venue and the keepers, live](#the-venue-and-the-keepers-live)
- [Resolution by a DAO poll](#resolution-by-a-dao-poll)
- [Resolution by an attestor group](#resolution-by-an-attestor-group)
- [Open disputes](#open-disputes)
- [Resolution by other markets](#resolution-by-other-markets)
- [Results as credentials](#results-as-credentials)
- [Range events, combos and derived markets, end to end](#range-events-combos-and-derived-markets-end-to-end)
- [Curves, wrapped ADA and collect orders](#curves-wrapped-ada-and-collect-orders)

## Staged markets on preprod

`just stage-demo` (a keeper in [`off-chain/src/stage-demo.ts`](../off-chain/src/stage-demo.ts)) staged one market in each phase of the lifecycle on preprod. Every market asks whether ADA/USD is at or above a threshold at a given minute, and resolves from public Kraken and Coinbase candles. The rows below are generated from [`deployments/preprod.stage.json`](../deployments/preprod.stage.json). The question documents are in [`deployments/preprod.questions.json`](../deployments/preprod.questions.json).

<!-- staged:begin -->
| Market | Phase | Question | Observed (Kraken / Coinbase) | Resolution | Transactions |
|---|---|---|---|---|---|
| **M-FINAL** `a42638fd48…` | Final: the proposal stood | Will ADA/USD be at or above 0.1248 USD at 2026-12-11 11:49 UTC? | 0.125488 / 0.12546 → Yes | proposed Yes | [create](https://preprod.cardanoscan.io/transaction/fcb383c28f87fd152b63f9b17de6e0576b2227bc99c99b3882e540a57338dff5) · [propose](https://preprod.cardanoscan.io/transaction/dd385f10168457f0a4bff5682f5b3f13fabdb37f9c16abcab7ac06e81d480a41) · [redeem](https://preprod.cardanoscan.io/transaction/8aaaedcc5ffff8af7e0446a42ee0043e488b70d53250d913a9738ba7b68d519d) |
| **M-VOID** `527eb457cd…` | Void: vetoed, never decided | Will ADA/USD be at or above 0.1258 USD at 2026-12-11 11:49 UTC? | 0.125488 / 0.12546 → No | proposed Yes | [create](https://preprod.cardanoscan.io/transaction/c15ec80f4ef1880bdb2eabbd567254a25a991022bea01cf9ef2b770e694b4b4b) · [propose](https://preprod.cardanoscan.io/transaction/433e03ebc98a8549065ee5ebd89818985d9cc87f5dfafc9d6c2c9e08563e1360) · [veto](https://preprod.cardanoscan.io/transaction/2d07c483de3ce740454ae441ece0ec1d180032bed504c1de695b4274ad56f1c1) · [redeem](https://preprod.cardanoscan.io/transaction/242e97bec543a51be45dd41f97c33d14d4443f3dc3e74d5454d63a38e244e65c) |
| **M-ARB** `dc6435fc2c…` | Decided by the guardian | Will ADA/USD be at or above 0.1262 USD at 2026-12-11 11:49 UTC? | 0.125488 / 0.12546 → No | proposed Yes, decided No | [create](https://preprod.cardanoscan.io/transaction/d975fa510ddbe7118d04b2e24b9843a6203c82f27247c765ce9392f955570b4c) · [propose](https://preprod.cardanoscan.io/transaction/234d5f08438d1c3fa4d16c5137355dddaf6e6074d51ff9225d3a3f029ddc45f3) · [veto](https://preprod.cardanoscan.io/transaction/889c89fb4776e74d28d57fc5d18890d16346b3db7383e0c1bf09e193048ccad2) · [decide](https://preprod.cardanoscan.io/transaction/a80a04da470807e561907508622f986347fbcf65baedba04ab5aa6b80c0d51a9) · [redeem](https://preprod.cardanoscan.io/transaction/9693148d52dc14ff63f496069c8602bcdc2a0c83a05fd8eff869f4d74291e37f) |
| **M-TIMEOUT** `5c255a0cb1…` | Timed out: ½ per token | Will ADA/USD be at or above 0.1257 USD at 2026-12-11 11:49 UTC? | — | — | [create](https://preprod.cardanoscan.io/transaction/2ac18cd0377904ecad481320bc4a36458e9168b0e2ac2f12b6b20a8de91c58d0) · [redeem](https://preprod.cardanoscan.io/transaction/990087849deee7effcd24646cfb6bef2893a219d5cbeb999611c44c5da9f58b6) |
| **M-SWEPT** `56efb97246…` | Swept and retired | Will ADA/USD be at or above 0.1252 USD at 2026-12-11 11:49 UTC? | 0.125488 / 0.12546 → Yes | proposed Yes | [create](https://preprod.cardanoscan.io/transaction/89bf081fa9642606fd3ea4c9693ddd3ee1f7d19bf8366d80d00bf7d46f391a29) · [propose](https://preprod.cardanoscan.io/transaction/814209a267529311a5e361e9413398e0258537027f3f959bb9af4648b101b057) · [redeem](https://preprod.cardanoscan.io/transaction/3d2ce21ca763bfd798cc46117e10fe4b42db22355a4a77d6f98064729fa665ef) · [sweep](https://preprod.cardanoscan.io/transaction/ad8c9b1ce2c646fd0274eb1314a76534ee2e18e7e011fc5bbf09155e6218b4b8) · [retire](https://preprod.cardanoscan.io/transaction/7171232dcd1c4480b92617c2888688896300a151f344578e35f6cd8ec940aa3c) · [sweep rest](https://preprod.cardanoscan.io/transaction/1c1b2aa781cee4de5dcad06134accbd8b9e8d6a8dd5c03c8db1e1add8b2900c5) |
| **M-OPEN** `9962d97c59…` | Trading (24 h challenge window) | Will ADA/USD be at or above 0.1300 USD at 2026-12-31 00:00 UTC? | — | — | [create](https://preprod.cardanoscan.io/transaction/a4dd0485a116609c3aef21f33a6c092a0578964d388c0289c1b67319ba4a6ca6) |
| **M-CLOSED** `2bfdfc02d9…` | Trading closed (24 h challenge window) | Will ADA/USD be at or above 0.1200 USD at 2026-12-16 00:00 UTC? | — | — | [create](https://preprod.cardanoscan.io/transaction/89bd7c0a29e49a159eb7f689ff658085a582c73ca06452613bf69625207cc14f) |

| Governance and exits while paused | Transaction |
|---|---|
| Committee proposes a 24 h challenge window | [ed6efddd13…](https://preprod.cardanoscan.io/transaction/ed6efddd1385322e5163f270e7f37ef6a02c6dc84255ec09dff79839d5208f07) |
| Committee applies it after the delay | [bbebd132b4…](https://preprod.cardanoscan.io/transaction/bbebd132b4010c279cd2f1adf7998d48245e74fef8ba48a9980381d4b3248548) |
| Committee proposes pausing S_M (15 min window restored) | [b63b96ffb3…](https://preprod.cardanoscan.io/transaction/b63b96ffb36a8109d5e9667cf5acbff686f84514d41b308558f614a2ae3e4e5e) |
| Committee applies the pause | [7ec21c4f4b…](https://preprod.cardanoscan.io/transaction/7ec21c4f4bcd7955db55efb2bdd6539fe1e307328bd1bf45a805fe85f814e709) |
| Committee proposes unpausing | [5a72d7376a…](https://preprod.cardanoscan.io/transaction/5a72d7376ace1fbe48dc73e4d88256d98f993a48c3b7e4d4eaf2c5280788758c) |
| Committee applies the unpause | [ae31ea76a1…](https://preprod.cardanoscan.io/transaction/ae31ea76a181bd7df6dbd45a0132bb96f815adc26fdec52a0cfdce28dc3cf55e) |
| Burn of a complete set while S_M is paused | [8a608e3532…](https://preprod.cardanoscan.io/transaction/8a608e35326f295f1bf3c6277f3cd99592d281e4a554b5caac30f47005201634) |
| Redemption while S_M is paused | [990087849d…](https://preprod.cardanoscan.io/transaction/990087849deee7effcd24646cfb6bef2893a219d5cbeb999611c44c5da9f58b6) |
<!-- staged:end -->

## Markets to trade now

Three markets stay open for trading past 15 December, one for each kind of resolver. Each has a market maker's YES and NO bids and asks, up to 10 tokens each, good until its cutoff unless filled. A fourth takes USDCx instead of tUSD; its book is empty. A fifth is settled in ADA through wADA, with a book and a curve.

| Market | Resolver | Question | Trading until (UTC) | Transactions |
|---|---|---|---|---|
| `9962d97c59…` (M-OPEN) | a resolver key | Will ADA/USD be at or above 0.1300 USD at 2026-12-31 00:00 UTC? | 2026-12-30 00:00 | [create](https://preprod.cardanoscan.io/transaction/a4dd0485a116609c3aef21f33a6c092a0578964d388c0289c1b67319ba4a6ca6) · [quote](https://preprod.cardanoscan.io/transaction/9bc178705937858aa77e49fc3ab5d495e92eb5a745d7a4e420495cb2e36c623b) |
| `3893060c04…` | the 3-of-5 attestor group | Will ADA/USD be at or above 0.1250 USD at 2026-12-17 00:54 UTC? | 2026-12-17 00:54 | [create](https://preprod.cardanoscan.io/transaction/0372c1be5d8580e17c4f626c43eb61a0930a3c0aef160c823af3ebf42dc94614) · [quote](https://preprod.cardanoscan.io/transaction/fda97db286c9edb77e8d50d8265b6f74175660f627a3502987d627485b9800ef) |
| `cb93b7463a…` | a DAO poll | Will ADA/USD be at or above 0.1300 USD at 2026-12-17 00:56 UTC? | 2026-12-17 00:56 | [create](https://preprod.cardanoscan.io/transaction/9504c7d1c72567cea0e5576cf5b215710b11925859fede9d072ecdd6e607bf6b) · [quote](https://preprod.cardanoscan.io/transaction/67400b443551d7f8c81dcc6a8ec4478944d8009f2a05f9a825bf88b6186308d0) |
| `cfe756cebe…`, in USDCx | the 3-of-5 attestor group | Will ADA/USD be at or above 0.1270 USD at 2026-12-17 01:55 UTC? | 2026-12-17 01:55 | [create](https://preprod.cardanoscan.io/transaction/abeaa91d9a1e15a6610c909196aa8ec2bb222975db1ab2059a6f3773c704ee0f) |
| `9cbb0ab893…`, in wADA | a resolver key | Will ADA/USD be at or above 0.13 USD at 2026-12-17 05:36 UTC? | 2026-12-17 05:36 | [create](https://preprod.cardanoscan.io/transaction/83cc504505a91bff15e505b5ce1a9b1e43a0bdcf0631b20fa32ebf1ac5841336) · [quotes](https://preprod.cardanoscan.io/transaction/96aa6b788b0b2b3f846ff0d9e401db9b70165508e8baa5fa8deb50cdf9be3705) · [curve](https://preprod.cardanoscan.io/transaction/f54e7460effbc70b46962a8165045f5b2d4d45150e65ef8872ddd733a21d417a) |

## A second stablecoin

Collateral is a list in the market config, so adding one is a committee decision, not a new contract. On 12 December the committee (2 of 3) [proposed](https://preprod.cardanoscan.io/transaction/467ee83943a470dadf23e0d088dfa0e424ee3481382d49163749f16dd6b1c078) and, after the 5-minute delay, [allowed](https://preprod.cardanoscan.io/transaction/65f34b4c454c162f7581ec412e5a1ad6f76b77440030f8fb0f6a7d74edb89292) USDCx, the asset Circle [lists for Cardano Preprod](https://developers.circle.com/xreserve/references/supported-blockchains-and-domains) (`31dde3db…b0bf66.USDCx`). A market settles in the collateral it was created with, and an order priced in anything else is not in its book. Test E13 runs a USDCx market from that committee decision through to redemption.

## The venue and the keepers, live

These ran on preprod with the commands shown, after staging. M-OPEN keeps its book open until its cutoff, so anyone can trade against it in the app.

| Step | Command | Transaction |
|---|---|---|
| The market maker quotes M-OPEN: YES 0.33 / 0.37 and NO 0.63 / 0.67, 10 each, four orders in one transaction | `just mm-quote <M-OPEN> --mid 0.35 --spread 0.04 --size 10 --as mm` | [`9bc1787059…`](https://preprod.cardanoscan.io/transaction/9bc178705937858aa77e49fc3ab5d495e92eb5a745d7a4e420495cb2e36c623b) |
| Bob bids 0.66 for 3 NO | `just order-place <M-OPEN> no bid 3 0.66 --as bob` | [`836eacca58…`](https://preprod.cardanoscan.io/transaction/836eacca585a19d6079e228a24efd107f4ff36243f3395faad533855cc2b075b) |
| Alice buys 3 YES in one signature. The router mints 3 sets and sells the NO into Bob's bid: 1.035 tUSD, against 1.11 from the asks | `just buy <M-OPEN> yes 3 --max-price 0.37 --as alice` | [`4e09f1bd38…`](https://preprod.cardanoscan.io/transaction/4e09f1bd3816bf5a8a3a58aaed9117f77927886d996c57664187ab191d8b0d67) |
| Alice sells 2 NO into the market maker's bid, a partial fill. The continuation is tagged with the order it replaces | `just sell <M-OPEN> no 2 --min-price 0.6 --as alice` | [`dddd50f5de…`](https://preprod.cardanoscan.io/transaction/dddd50f5ded6d75fccf513587bfdf327ab819aed10a9b52ea1d6971d100a742f) |
| Bob collects his filled order: 3 NO | `just order-cancel <order> --as bob` | [`d45077e44c…`](https://preprod.cardanoscan.io/transaction/d45077e44c33c39a78448ef0c688a21de2d7275a87d5a66d79e6210d3f7f8941) |
| M-KEEPER is created with the standard ADA/USD question, observed at its cutoff | `just market-create --ada-usd 0.1250 --trading 20m --resolution 30m --claim 90d --unit 1000000` | [`2665980203…`](https://preprod.cardanoscan.io/transaction/26659802039cd5b67284e8c735bf6ba557fdb294b9fdfb4aff3796ae32482a9a) |
| Alice mints 5 sets and Bob 3 on M-KEEPER | `just market-mint <M-KEEPER> 5 --as alice`, then `3 --as bob` | [`00f6b0398c…`](https://preprod.cardanoscan.io/transaction/00f6b0398c8d6a0319ecf17e189d0c07dbc171d11fa227e2d6e90cf7f92c58af), [`8e10f0466e…`](https://preprod.cardanoscan.io/transaction/8e10f0466e64d6a19a6d5148804a7d75272a8411e2c0f26aed8b83953c1d27da) |
| At the cutoff the resolver keeper fetches both sources and proposes Yes: Kraken 0.125026, Coinbase 0.12506, mean 0.125043 ≥ 0.1250. The proposal's CIP-20 message carries the evidence, and the app's "Check the resolution" recomputes it and shows a match | `just resolver-run --every 1m` | [`e16960e0e1…`](https://preprod.cardanoscan.io/transaction/e16960e0e1415762dd3ea6a2a9550bd32217ea4b0015c84c823aa4f2d1e3a21c) |
| The guardian keeper fetches the same sources, agrees, and so submits nothing | `just guardian-watch --veto` | none |
| After the 15-minute challenge window, with no transaction to finalize, Alice redeems 5 YES for 5 tUSD and Bob 3 YES for 3 tUSD. Their NO tokens are burned with them | `just market-redeem <M-KEEPER> --as alice` | [`0548256e0b…`](https://preprod.cardanoscan.io/transaction/0548256e0be14c21c83b8a33bb99eaedcd601f1a54cb23aeab1fd4c4474b9162), [`a917d7ca6d…`](https://preprod.cardanoscan.io/transaction/a917d7ca6d8b7f011ef5c9f98dd90497fbe4a8cd621c52d97725ada2f8809d3a) |
<!-- keeper-rows -->

## Resolution by a DAO poll

How it works: [README, Resolution by a DAO poll](../README.md#resolution-by-a-dao-poll) and `resolve_effect` in [`spec/verdict.md`](../spec/verdict.md#resolve_effect-l2-dao-resolved-markets). On preprod the stake token is VGOV, minted by the deployer's key, as a demo distribution. Its Settings are governed by `A_ns`, like the committee's.

<!-- dao:begin -->
| DAO script (ContractsLibrary, from `@contracts-library/meshjs`) | Hash / policy id | Address |
|---|---|---|
| Settings (thresholds and phase lengths; governed by `A_ns`) | `41ef28116500c85f6eace66e1c927ef1fb8ed94dee967c91a95c4f4f` | [`addr_test1wpq772q3v5qvshmw4nnxu8yj0mclhrkefhhfvly349wy7ncwdm40r`](https://preprod.cardanoscan.io/address/addr_test1wpq772q3v5qvshmw4nnxu8yj0mclhrkefhhfvly349wy7ncwdm40r) |
| `stake` (stake positions) | `3a779109275ad93db03613df248780e2354032758fe7a57a544439b9` | [`addr_test1wqa80ygfyaddj0dsxcfa7fy8sr3r2spjwk870ft623zrnwgf4jyn7`](https://preprod.cardanoscan.io/address/addr_test1wqa80ygfyaddj0dsxcfa7fy8sr3r2spjwk870ft623zrnwgf4jyn7) |
| `proposal` (polls; every market's effects are bound to this hash) | `39694e22dc732276f808767a5030ae28698dc67e451e7c4f40120852` | [`addr_test1wqukjn3zm3ejyahcppm855ps4c5xnrwx0ez3ulz0gqfqs5st2yax9`](https://preprod.cardanoscan.io/address/addr_test1wqukjn3zm3ejyahcppm855ps4c5xnrwx0ez3ulz0gqfqs5st2yax9) |
| `vote` (ballots) | `f7c77a3843723f07e443767c82449af3117d2e6bf28745ad9b7f74aa` | [`addr_test1wrmuw73cgder7plygdm8eqjynte3zlfwd0egw3ddndlhf2sm23ys8`](https://preprod.cardanoscan.io/address/addr_test1wrmuw73cgder7plygdm8eqjynte3zlfwd0egw3ddndlhf2sm23ys8) |

| Item | Value |
|---|---|
| Stake token (VGOV, minted by the deployer's key) | `ccb99e670f5002fdabc19e673ec6b89c67e6c1b4e33b21510df712ca56474f56` |
| DAO Settings NFT | `41ef28116500c85f6eace66e1c927ef1fb8ed94dee967c91a95c4f4f73657474696e6773` |
| Thresholds (VGOV) | create 1, accept 1, vote 1; a winner needs at least 150 |
| Phase lengths | draft 2 min, voting 6 min, tally 6 min |
| Settings launch | [`38d3291006…`](https://preprod.cardanoscan.io/transaction/38d3291006af7509ca2a47b117687f7bb16bf8732eb36d6770e6695dce7a9025) |
<!-- dao:end -->

**Live run, original build.** M-DAO was created with `--dao` and resolved by its poll on preprod before RE4. Its resolver names the original effects (`b6549f52…`).

| Step | Command | Transaction |
|---|---|---|
| M-DAO is created with `--dao`. Its resolver is the three `resolve_effect` instances, registered in the same transaction | `just market-create --doc m-dao.json --dao --trading 4m --resolution 45m --claim 90d --unit 1000000` | [`6f26fd8ce2…`](https://preprod.cardanoscan.io/transaction/6f26fd8ce268069c79fa997ff5c354d113bdd0e7915139734e0975400c9adb25) |
| Alice mints 2 sets and Bob 1 | `just market-mint <M-DAO> 2 --as alice`, then `1 --as bob` | [`fe42454d2a…`](https://preprod.cardanoscan.io/transaction/fe42454d2a44274106378a21a536b1b50455872c1edbec2e1525ba1b3a9ad3cd), [`df7489f486…`](https://preprod.cardanoscan.io/transaction/df7489f4860587e2e776eab06c8a51d300e2b782a6f36b9ef444acb6414d6db1) |
| The creator, Alice, Bob and the market maker each open a 100 VGOV stake position. The deployer's key mints the VGOV in the same transaction | `just dao-stake 100 --as alice` | [`788fc8e0e7…`](https://preprod.cardanoscan.io/transaction/788fc8e0e7703a12c6a1c2539147b33a4d781dc3da6b35222550462603116727), [`a3c19c427c…`](https://preprod.cardanoscan.io/transaction/a3c19c427cc196214be87efd5a57f420cd0978b5c1c146be84941262e4a9a4ff), [`db6cb80b2c…`](https://preprod.cardanoscan.io/transaction/db6cb80b2ca8daaf6c59897d0ef9801930abd2811a9fd2a3f31852813affcce1), [`fa16413415…`](https://preprod.cardanoscan.io/transaction/fa1641341512ddfd8506319436e711983a584c2ebd7812b146577ffc3058b1ac) |
| The creator opens a poll on M-DAO, then accepts its draft. Its options are the market's three `resolve_effect` hashes | `just dao-poll <M-DAO> --as creator` | [`7c6fb7651e…`](https://preprod.cardanoscan.io/transaction/7c6fb7651ec74e45fa2a90e434952f7effc6401eb23abeda9068d3a18799fad4), [`38d44c2901…`](https://preprod.cardanoscan.io/transaction/38d44c2901cf82e5cdc1091c6b089522be82ef3af891c3d7f75dc0a779b6782d) |
| Alice and Bob vote Yes and the market maker No: 200 VGOV to 100 | `just dao-vote <M-DAO> yes --as alice` | [`0e8696d3c2…`](https://preprod.cardanoscan.io/transaction/0e8696d3c213fd64e0376ffbd83efd1dbbb54b74e9a60303db06c7d8dac3577f), [`97e1d65f73…`](https://preprod.cardanoscan.io/transaction/97e1d65f730416c35eecdd3269b66935b8e15111e26ef49cfa7f52cfd1b00fb0), [`dd67beffed…`](https://preprod.cardanoscan.io/transaction/dd67beffed75516e9cc51f46d63d752acbe25aa1e5d818a908345d04d329274e) |
| The keeper ends voting, then counts the three ballots | `just dao-advance --every 1m` | [`5420fc1201…`](https://preprod.cardanoscan.io/transaction/5420fc1201ee3b4a5312faaf58c1d4a9f7b3cb098fbad75fc0e43909389ea643), [`1c8513a4c4…`](https://preprod.cardanoscan.io/transaction/1c8513a4c4f415db3d378bc644cfa4059ac52de238f397979d3ccba90b07a266) |
| After the tally window, one transaction ends the poll (the DAO checks the declared winner and burns the poll token), runs the Yes effect as a withdraw-0, and proposes Yes on M-DAO: 9,698 bytes, fee 0.72 tADA | (the same keeper) | [`0912d0286c…`](https://preprod.cardanoscan.io/transaction/0912d0286ca769644b079abc97fe2f80277f019d0ea67a685c1be4fc3dc4dfae) |
| After the 15-minute challenge window, Alice redeems 2 YES for 2 tUSD and Bob 1 YES for 1 tUSD. Their NO tokens are burned with them | `just market-redeem <M-DAO> --as alice` | [`5ba335d18c…`](https://preprod.cardanoscan.io/transaction/5ba335d18c8c4f4cfdeb2ef1d13ec6fd91910239b6112a8be2aae801a63f0d91), [`54c5538eb1…`](https://preprod.cardanoscan.io/transaction/54c5538eb1da1f2d89438fbe31749327a72bdeec2fa57b23a76310b998447499) |

**Live run with RE4.** The same flow on a market created after the fix.

| Step | Command | Transaction |
|---|---|---|
| M-DAO2 asks whether CI passed on commit `205f68a`, the commit that added RE4. It is created with `--dao`; its resolver names the current effects (`6e65c4e4…`). Trading closes, and the event time `resolve_after` falls, at 21:39:51 UTC | `just market-create --doc m-dao2.json --dao --trading 15m --resolution 45m --claim 90d --unit 1000000` | [`08486292ef…`](https://preprod.cardanoscan.io/transaction/08486292efd958f728a9ee425e6d08c6ec2145806f867811b31a87b878b0e2f0) |
| Alice mints 2 sets and Bob 1 | `just market-mint <M-DAO2> 2 --as alice`, then `1 --as bob` | [`b1c1ea25e3…`](https://preprod.cardanoscan.io/transaction/b1c1ea25e37cc0c4933ace5c69377df371fbd5d3bef37ee185c78a90f9675758), [`d204d01d62…`](https://preprod.cardanoscan.io/transaction/d204d01d62811a3c93dadbe249f432c2ba693595086aa805b69a26969525f7b5) |
| At 21:27 the SDK refuses to open a poll: its draft would end before the event. It names the earliest time one can open, 21:33:51 | `just dao-poll <M-DAO2> --as creator` | nothing submitted |
| At 21:34 the creator opens the poll and accepts its draft. The poll starts at 21:38:44, so its draft ends at 21:40:44, after the event (RE4) | `just dao-poll <M-DAO2> --as creator` | [`bcda49aa2e…`](https://preprod.cardanoscan.io/transaction/bcda49aa2e4423510853ad270579971d9605e54ffa56ba642ec65326a58a95ee), [`424894fa65…`](https://preprod.cardanoscan.io/transaction/424894fa656a927578e58c00e62a80253bb90cba4647a11f2746316f4780c23e) |
| After the event, with CI green, Alice and Bob vote Yes and the market maker No: 200 VGOV to 100 | `just dao-vote <M-DAO2> yes --as alice` | [`41f259a9be…`](https://preprod.cardanoscan.io/transaction/41f259a9bebc0706bb5ea0fcf2f9dca6d275c2dade12c67abbfa2e5eecd18072), [`d0f6b593a4…`](https://preprod.cardanoscan.io/transaction/d0f6b593a4bb4eaafc2d0de842f1a2710e4a7e4f708cdf343c446bf4c612ee5f), [`7885b2307d…`](https://preprod.cardanoscan.io/transaction/7885b2307d84aedd31779414a62bf782470e9fab876a97141097d7877c3579c7) |
| The keeper ends voting at 21:48, then counts the three ballots | `just dao-advance --every 1m` | [`011a4a29b9…`](https://preprod.cardanoscan.io/transaction/011a4a29b964a9f74d9f753661b1e94da918cba41f1c5d53b6052c81de871f95), [`7314a05181…`](https://preprod.cardanoscan.io/transaction/7314a0518132884316f941e63b993d6f9b43b4de1dda9a0b1376e7d9c0ec1407) |
| After the tally window, one transaction ends the poll, runs the Yes effect (which now also checks the poll's options and timing) and proposes Yes on M-DAO2: 10,713 bytes, fee 0.79 tADA | (the same keeper) | [`b7e355d2ac…`](https://preprod.cardanoscan.io/transaction/b7e355d2ac739545ab1d9285fcc356a6d90bfbb6c5e7cb416d29c401fc30fa44) |
| After the 15-minute challenge window (final at 22:17:58), Alice redeems 2 YES for 2 tUSD and Bob 1 YES for 1 tUSD. Their NO tokens are burned with them | `just market-redeem <M-DAO2> --as alice` | [`d5fea8c2ed…`](https://preprod.cardanoscan.io/transaction/d5fea8c2edf366f485a3d44d3240867f88664346f09048440982d83262c17709), [`41107454fb…`](https://preprod.cardanoscan.io/transaction/41107454fb224fa9c2c44d9e278bc536a29210fa2bb215607139c092d12018cf) |

Ending the poll and proposing take one transaction: 10.7 KB on preprod with the current effects, 9.7 KB with the original build. The whole path also runs on the TxEmulator, through to the winners' redemption.

## Resolution by an attestor group

How it works: [README, Resolution by an attestor group](../README.md#resolution-by-an-attestor-group) and `bls_attestor` in [`spec/verdict.md`](../spec/verdict.md#bls_attestor-l3-attestor-resolved-markets).

<!-- attestor:begin -->
| Item | Value |
|---|---|
| `bls_attestor` credential (withdraw-0) | `3142879605381c067707e109baed88caefa422014c6033bd0989fe9b` |
| Reward address | [`stake_test17qc59pukq5upcpnhqlssnwhd3r9wlfpzq9xxqvaapxylaxck4j3h0`](https://preprod.cardanoscan.io/stakekey/stake_test17qc59pukq5upcpnhqlssnwhd3r9wlfpzq9xxqvaapxylaxck4j3h0) |
| Group | 3 of 5 attestors |
| Network tag (in every signed message) | `verdict-preprod` |
| Group key (96-byte compressed G2) | `a0835d40fa14f4d37839722433594272f69b48ad38a38fd5ad1b4215aecd2ea0c5d6105eda69e9cad651e6b5a836cdbd08258869f4d575d66bb28eb693ae096c89cadd5def2aee2a5fe6013fd0e4b750158c591e43bb821d16167a41150ae574` |
| Attestor 1 public key | `8e97495d0a2838f2…` |
| Attestor 2 public key | `8f48fd0d417c4995…` |
| Attestor 3 public key | `8def61a5707edcef…` |
| Attestor 4 public key | `857cdb5115b9f583…` |
| Attestor 5 public key | `8f9d9931b1ca895e…` |
| Credential registration | [`810693bb8e…`](https://preprod.cardanoscan.io/transaction/810693bb8ef38b5ba92bcbb76b9574584430392bc0696e4e1b7ca93cfc154b1f) |
<!-- attestor:end -->

**Live run.** The market below asked whether ADA/USD would be at or above 0.1240 USD at its cutoff. The 3-of-5 group resolved it on preprod.

| Step | Command | Transaction |
|---|---|---|
| The group is dealt and its credential registered (2 tADA stake deposit) | `just attest-deploy` | [`810693bb8e…`](https://preprod.cardanoscan.io/transaction/810693bb8ef38b5ba92bcbb76b9574584430392bc0696e4e1b7ca93cfc154b1f) |
| M-BLS is created with `--attestor`. Its resolver is the group's credential | `just market-create --ada-usd 0.1240 --attestor --trading 5m --resolution 30m` | [`ea8b4c2866…`](https://preprod.cardanoscan.io/transaction/ea8b4c2866567ac02658c073280b11ea1e02e63794dba81b15bd11603b8e7cc0) |
| Alice mints 3 sets | `just market-mint <M-BLS> 3 --as alice` | [`437898ccae…`](https://preprod.cardanoscan.io/transaction/437898ccae32cb2445341524bda599449d83a0d161876cae1809cfe299ea00e6) |
| After the cutoff, all five attestors fetch the Kraken and Coinbase closes on their own (0.125613 and 0.12561, above 0.1240). Attestors 1, 2 and 3 combine their partials, and the group proposes Yes with that evidence: 3,436 bytes, fee 0.50 tADA; the pairing check took 1.16 billion CPU steps | `just attestor-run` | [`962624f24a…`](https://preprod.cardanoscan.io/transaction/962624f24a729150f66b66d682a76bfde95b8b7760c499cdb457fab9741b4802) |
| The guardian's watch recomputes the answer from the same sources and agrees, so there is no veto | `just guardian-watch` | — |
| After the 15-minute window closes, Alice redeems. Her 3 YES pay 2 tUSD each and her 3 NO pay nothing, so she gets 6 tUSD | `just market-redeem <M-BLS> --as alice` | [`12a20713d7…`](https://preprod.cardanoscan.io/transaction/12a20713d7a5fdd0684bfe577750eb32c788d0f7942acd5776ca9ea8786049d5) |

**Opened from the browser.** The **Create** page opens an attestor-resolved market with one signature, the creator's: the group's credential is a script, so no resolver key consents. The run below used the page's own code (`ChainClient.createMarket`), with the deployer's software wallet standing in for a CIP-30 wallet. The creation transaction's CIP-20 message states the market's terms (`verdict create ada-usd`, the market, its question hash, `threshold 0.1255 at 2026-12-11T18:46:00.000Z`). The question was in no list: the app and both keepers rebuilt it from that message, and used it because its text hashes to the market's `question_hash`.

| Step | Command | Transaction |
|---|---|---|
| A market on "Will ADA/USD be at or above 0.1255 USD at 2026-12-11 18:46 UTC?" is opened by the Create page's code (1,493 bytes, fee 0.35 tADA) | Create page | [`cd4eb44e0d…`](https://preprod.cardanoscan.io/transaction/cd4eb44e0d7aa15078a58bbdd5fe714f83c573b2cb70badb3345a27813ba9eff) |
| Alice mints 2 sets | `just market-mint <id> 2 --as alice` | [`1712195dc9…`](https://preprod.cardanoscan.io/transaction/1712195dc9b9625750da92f6e08e6d6590d1fe27caa2e5bb8e27972f3aefce02) |
| After the cutoff, the attestor keeper finds the question in the creation message. Each attestor reads the closes itself (Kraken 0.125696, Coinbase 0.12572, above 0.1255); attestors 1, 2 and 3 agree, and the group proposes Yes | `just attestor-run` | [`91df3078c2…`](https://preprod.cardanoscan.io/transaction/91df3078c22525896e356cea6f2559b77b4acb77e65bfae50ed4f302ed5ae06c) |
| The guardian's watch rebuilds the same question, recomputes the answer and agrees | `just guardian-watch` | — |
| After the challenge window, Alice redeems: 2 YES at 2 tUSD each, 2 NO at nothing | `just market-redeem <id> --as alice` | [`e1d39fdcdb…`](https://preprod.cardanoscan.io/transaction/e1d39fdcdb8852d8b8d4e492a10634e92235f660dd56ee27c4bb68ccc1157d98) |

## Open disputes

How it works: [README, Open disputes](../README.md#open-disputes) and `dispute` in [`spec/verdict.md`](../spec/verdict.md#dispute-open-disputes). These tables are generated from `deployments/preprod.dispute.json` and `deployments/preprod.dispute-demo.json`. The committee's proposal that made `dispute` the guardian of new markets also raised the market config's minimum claim window from 15 minutes to 7 days.

<!-- dispute:begin -->
| Item | Value |
|---|---|
| `dispute` script hash (guardian credential and bond token policy) | `2298c080be20a5d46b103d367327b400c9c5b4d100a24ee11f779be8` |
| Bond address | [`addr_test1wq3f3syqhcs2t4rtzq7nvue8ksqvn3d56yq2ynhprameh6qdn2w8y`](https://preprod.cardanoscan.io/address/addr_test1wq3f3syqhcs2t4rtzq7nvue8ksqvn3d56yq2ynhprameh6qdn2w8y) |
| Reward address (withdraw-0) | [`stake_test17q3f3syqhcs2t4rtzq7nvue8ksqvn3d56yq2ynhprameh6qdm5ksw`](https://preprod.cardanoscan.io/stakekey/stake_test17q3f3syqhcs2t4rtzq7nvue8ksqvn3d56yq2ynhprameh6qdm5ksw) |
| Arbiter | the guardian native script `G_ns` (`09d55433a09fbcfda2920b20f75cba1511708dd7f354c45db4ae2862`) |
| Bond | 50 tADA |
| Credential registration | [`351a1afc7e…`](https://preprod.cardanoscan.io/transaction/351a1afc7e8be71c51cb8e9a397e3a7880f1eba4bdb2f705dc960f03ca62ccd5) |
| The committee proposes it as the guardian of new markets | [`f57c4f3de8…`](https://preprod.cardanoscan.io/transaction/f57c4f3de8b7d668d6c8040d15867e314dc8e7c02bed0b55b63cd547b3602a53) |
| The committee applies it | [`3c1266f1c9…`](https://preprod.cardanoscan.io/transaction/3c1266f1c903e2a68e06ba72410b575f70eaf507a7a2d9379d7f273ff2935fdd) |

Two staged disputes. The resolver key proposed D1's answer wrong on purpose; D2's proposal was right and was disputed anyway.

| Market | Question | Observed | Proposed | Decided | Challenger's bond | Transactions |
|---|---|---|---|---|---|---|
| D1 overturned `08ab1c5855…` | ADA/USD above 0.12 at 2026-12-12T03:46Z | Yes | No | Yes | bob: returned | [create](https://preprod.cardanoscan.io/transaction/a6ccaae605718e878fc113b17a5b39cc66503408540bb860e47029f67eed7b67) · [propose](https://preprod.cardanoscan.io/transaction/f7d087ffa4a8fd53df29af385c17c16180225ddb4f8826b397964c790e10847e) · [dispute](https://preprod.cardanoscan.io/transaction/032ae21e0277c3cc34f4c6c4a53b84df38499e6b0f29522d3cce26b8917b07eb) · [decide](https://preprod.cardanoscan.io/transaction/f0a887771d7bc6e8e23e9abe465fb161b33cfb21c291144e907567c7bcb9324a) · [settle](https://preprod.cardanoscan.io/transaction/06264dd3d70dadca09f1b8c855bf9644d76db0e551f77b559c3841d66ac88296) |
| D2 confirmed `be8be5144f…` | ADA/USD above 0.13 at 2026-12-12T03:47Z | No | No | No | alice: forfeited: 48 tADA donated to the Cardano treasury, 2 tADA tip to the settler | [create](https://preprod.cardanoscan.io/transaction/fbbf9d705287526ca121cd24fb3a82d21b6b3a07865fc1d3a429a933c6a835a0) · [propose](https://preprod.cardanoscan.io/transaction/136c8a2dd599b1e8fc4b34808c36033b99d181b284ee39c5feff8b378976fe3c) · [dispute](https://preprod.cardanoscan.io/transaction/c5a123dad7be83df9c581ef2787b37601a3455fffd3bf219dcad27caf4a5236c) · [decide](https://preprod.cardanoscan.io/transaction/8035f7c363a6088f1cfc2e7aa5104f7a33ed5478c453e3280117f41e5ed64cff) · [settle](https://preprod.cardanoscan.io/transaction/c0baca1ab656e480a77d79d7eb63e91b8c0366b39c79b1263cf0e657c271d8e5) |
<!-- dispute:end -->

## Resolution by other markets

How it works: [README, Resolution by other markets](../README.md#resolution-by-other-markets) and `derived` in [`spec/verdict.md`](../spec/verdict.md#derived-markets-resolved-by-other-markets). Each row is a market resolved by other markets' final results, generated from `deployments/preprod.derived.json`, which `market-create` writes when it creates one.

<!-- derived:begin -->
| Market | Formula | `derived` instance | Transactions |
|---|---|---|---|
| `3b160db46a…` | `073a8223cf…` Yes and `cb1d744ffc…` No | `d65145abc1…` | [create](https://preprod.cardanoscan.io/transaction/cf5707b17db3415175f0d029cb39012f7c444161b6300f41426e936cda01fe1a) · [propose](https://preprod.cardanoscan.io/transaction/7ba8f2bf5a11fbecde0b24e6ab867cb9b66e9918d5cf94282af24c7faa0de328) |
<!-- derived:end -->

## Results as credentials

How it works: [README, Results as credentials](../README.md#results-as-credentials) and `when_verdict` in [`spec/verdict.md`](../spec/verdict.md#when_verdict-results-as-credentials). Each row is a ContractsLibrary linear vesting grant whose beneficiary is a `when_verdict` credential, generated from [`deployments/preprod.when-verdict.json`](../deployments/preprod.when-verdict.json).

<!-- when-verdict:begin -->
| Market | Side | Holder (`then`) | Grant | Vesting (UTC) | `when_verdict` instance | Transactions |
|---|---|---|---|---|---|---|
| **M-FINAL** `a42638fd48…` | Yes | key `2703de07a5…` | 10 tADA, claimed | 2026-12-12 03:25 to 2026-12-12 03:26; the locker may recover after 2026-12-19 03:25 | `3c200920bb…` | [register](https://preprod.cardanoscan.io/transaction/c1b6628ea476af8ad20b0aa648975467e130344742ee3ba5a18b17c81ad5a6dd) · [lock](https://preprod.cardanoscan.io/transaction/a904a4e6462414f5d92a76a9e0fab4915c4d06d5253396328283b60490b5f088) · [claim](https://preprod.cardanoscan.io/transaction/8ec336d8f852d9a449f9ce8f99df3355eabc41466e20ee6bcc2cbbcf8699db4a) |
<!-- when-verdict:end -->

## Range events, combos and derived markets, end to end

How they work: [README, Range events](../README.md#range-events), [Combo tickets](../README.md#combo-tickets) and [Resolution by other markets](../README.md#resolution-by-other-markets). On 2026-12-13 the event script was published as a reference script ([tx](https://preprod.cardanoscan.io/transaction/a49051b47297121311602ac6b868f1cd25546d2f0a2e07eff7640eaf508c0f67)) and the combo instance recorded with its own ([tx](https://preprod.cardanoscan.io/transaction/7d2f9ec2fdc59173622af3a2e1dfcf1ea59a0d6ae1ab12d0b650e2f8cb31d043)). Then one short run used all three on the same three markets, each observed at 05:43 UTC. ADA/USD was at or above 0.125 and below 0.13, so outcome 2 of the event won, the derived market resolved Yes, and the combo's taker won.

| Step | What happened | Transaction |
|---|---|---|
| Event | "Where will ADA/USD be at 2026-12-13 05:43 UTC?": the markets at or above 0.12, 0.125 and 0.13 (`d0460a44f8…`, `073a8223cf…`, `cb1d744ffc…`), then the event `436958dc57…` over them, 4 outcomes | [0.12](https://preprod.cardanoscan.io/transaction/02b6bf1d01478a86343c06946efc7a777164d5f8dd7dbbdf0a9ef6540c236313) · [0.125](https://preprod.cardanoscan.io/transaction/cdfe0f1b6be294a9d54fac1e3193820aa9298633ba70a69ced710a563c142016) · [0.13](https://preprod.cardanoscan.io/transaction/5f9bc4631d54e1621897c8feb94b0d31fa8c76e10eddf1109417c594a3bd66a6) · [event](https://preprod.cardanoscan.io/transaction/41838956ded1772143f92a0bef0bae379dbb3fd3ffac91052f227b5f04cd3429) |
| Event mint | alice minted 2 sets, one token of each outcome per set, for 4.02 tUSD | [mint](https://preprod.cardanoscan.io/transaction/bf058597447a5597e6eb9c5634e7c01a0b03c1610ce76dbe0a42bdbafba95dee) |
| Derived market | `3b160db46a…`, "at or above 0.125 and below 0.13", resolved by the two markets' results; alice minted 1 set | [create](https://preprod.cardanoscan.io/transaction/cf5707b17db3415175f0d029cb39012f7c444161b6300f41426e936cda01fe1a) · [mint](https://preprod.cardanoscan.io/transaction/5e7a56f2b7595d4b0fca28d32932f2b923036370ed05c584eaae66a01d95488c) |
| Combo ticket | mm quoted "0.12 Yes and 0.13 No" staking 3 tUSD against 2; bob took it | [quote](https://preprod.cardanoscan.io/transaction/88019e4d0476b23dab5c25d860d5ff66fbe910d591ab03c2d2429c4e44a2061f) · [take](https://preprod.cardanoscan.io/transaction/5a94f873c0d5a9e79073f73c1c8f284a8ede4a3803d2fd0770ee7f994861e873) |
| Resolution | the resolver proposed Yes, Yes and No from the Kraken and Coinbase closes; after the challenge window, the derived market's proposal came from its legs alone | [0.12 Yes](https://preprod.cardanoscan.io/transaction/99369a82d0565e1e1c6aa77d5ab4905570657091c9e89019cf5f754278f5ec61) · [0.125 Yes](https://preprod.cardanoscan.io/transaction/8225f4f97e036df9af1695e639b9ed1caed2c933308bf127a68d31bfd3ea04bc) · [0.13 No](https://preprod.cardanoscan.io/transaction/d978ae30d4f8dc5caa3507e9baca14ac596cf9ffadaf357cc47aa33288546625) · [derived Yes](https://preprod.cardanoscan.io/transaction/7ba8f2bf5a11fbecde0b24e6ab867cb9b66e9918d5cf94282af24c7faa0de328) |
| Payout | alice redeemed her event sets for 4 tUSD; the combo was settled and the pot of 5 tUSD went to bob | [event redeem](https://preprod.cardanoscan.io/transaction/6325504697287b014e1abb5d29af3f0806bee06a799d29d8ff40a4a2fd0125a2) · [combo settle](https://preprod.cardanoscan.io/transaction/951242637e4a3af5d783dc634c17001d567a361cf5a0f9d6424a4448cbac373b) |

## Curves, wrapped ADA and collect orders

How they work: [README, Curves](../README.md#curves-always-on-quotes), [ADA-settled markets](../README.md#ada-settled-markets) and [Collect orders](../README.md#collect-orders). None needs a deployment: each curve, wrap and unwrap carries its script whole. Their hashes and addresses are in the README's [Preprod deployment](../README.md#preprod-deployment) section. wADA needed the committee, which allowed it as collateral on 2026-12-13 ([proposal](https://preprod.cardanoscan.io/transaction/3cea48fb6da5aacd0db2c1a419d2222cdd3f05dc229e4879700e8780294d50b4) · [applied](https://preprod.cardanoscan.io/transaction/6b85e05d37497082810748022455e3b0c71f1c0f4477dc380e32d410fb7e38ca)).

| Step | What happened | Transaction |
|---|---|---|
| Curve on a tUSD market | mm opened a curve on the attestor market `3893060c04…` (16 YES and 20 NO, YES at 0.55, fee 0.3%), minting the sets it lacked; bob's buy of 12 YES then went through it, the router finding it cheaper than the book or minting | [open](https://preprod.cardanoscan.io/transaction/c9ee96c5c050d93286ba24faabcb3f9951a7cf9218309877849b3183dc2e7736) · [buy through it](https://preprod.cardanoscan.io/transaction/74b4663fdc05b0bc92066653516c714857f8c580974363ec00902a12c8d6d470) |
| A market settled in ADA | `c8c85fd10e…`, ADA/USD at or above 0.125 at 05:48 UTC with a 2 wADA unit: alice minted 2 sets paying ADA, mm opened a curve, bob bought 4 YES through it paying ADA, the resolver proposed Yes, and bob redeemed 4 YES for 8 wADA, paid out as ADA in the same transaction | [create](https://preprod.cardanoscan.io/transaction/859780420e66ca581caaa0facebdfdc588a779da1fa9ed28b21f53be113d3916) · [mint](https://preprod.cardanoscan.io/transaction/53b53fd4f87000aaaf536c29f2997a74af635d6927715df173f53fa4333057d5) · [curve](https://preprod.cardanoscan.io/transaction/89cfc5e71ce677437a636e962cc341d538289dd0ec3dded9c509c86534d2fa81) · [buy](https://preprod.cardanoscan.io/transaction/a97ef00a7ea713d027a60da34d1a97d728ede564315cbc19c36ae3cc4fc6705a) · [propose](https://preprod.cardanoscan.io/transaction/bfe9cd296a042692ab4275d1f14dff8042c8320fc06836da9899a072cc3a93f4) · [redeem](https://preprod.cardanoscan.io/transaction/351a254c6cb76722e03bc6d605d6fab5431e1ad21c3ee4d3f3d9e7387c891d90) |
| A wADA market to trade | `9cbb0ab893…`, ADA/USD at or above 0.13 at 2026-12-17 05:36 UTC: book quotes and a curve, YES at 0.2 of the unit | [create](https://preprod.cardanoscan.io/transaction/83cc504505a91bff15e505b5ce1a9b1e43a0bdcf0631b20fa32ebf1ac5841336) · [quotes](https://preprod.cardanoscan.io/transaction/96aa6b788b0b2b3f846ff0d9e401db9b70165508e8baa5fa8deb50cdf9be3705) · [curve](https://preprod.cardanoscan.io/transaction/f54e7460effbc70b46962a8165045f5b2d4d45150e65ef8872ddd733a21d417a) |
| Collect order | once the derived market `3b160db46a…` was final at Yes, alice left a collect order of her YES at 0.99 of the unit; a collect round filled and redeemed it in one transaction, keeping 0.02 tUSD, and alice's cancel paid her the 1.98 tUSD of proceeds | [order](https://preprod.cardanoscan.io/transaction/3ef2cfafc34aa558e9b76933111a0f1054504a0fad821603db209e8d6929836b) · [collect round](https://preprod.cardanoscan.io/transaction/58250ecf3937fbc05ad7dfd5a23013746c9673ab10f4332d0a100597b82abcb0) · [proceeds](https://preprod.cardanoscan.io/transaction/09b02498c55f5f9be3436b29db5dc4c40f5588006ae8a311dd04a7506e64dc12) |
