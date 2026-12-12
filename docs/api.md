# Build for me: the transaction API

A wallet, a bot or an agent that cannot build Verdict transactions itself can ask for one. It sends an *intent* (buy, sell, mint, burn, redeem, order-place or order-cancel), gets back an unsigned transaction, checks it, signs it with its own wallet and submits it itself. The server never holds a key and never sees a signature.

The server is not trusted. A wallet's signature authorizes everything in a transaction, so always run the SDK's `checkIntent` on the answer before signing. It refuses any transaction that does more than the intent: another market, an extra output, an extra mint, another route than the one you named, a moved stake, a reference input the scripts should not read, a collateral return to someone else, a transaction marked to fail its scripts (which would only take your collateral), a fee or deposit above its bounds, a transaction that stays valid for more than an hour. The rules are CI1–CI7 in [spec §11](../spec/verdict.md#11-build-for-me-off-chain-service), and every attack they stop is a test in [`intent.test.ts`](../off-chain/src/verdict/intent.test.ts) and a row of the [attack report](../reports/attacks/intent.json).

Not audited. Preprod only.

## Endpoint

```
POST https://verdict-cardano.vercel.app/api/build
Content-Type: application/json
```

The body is one intent, at most 4096 bytes, sent within 10 seconds. Any origin may call it (there are no cookies or sessions), and every answer, errors included, carries `Access-Control-Allow-Origin: *`.

| Field | Type | Used by | Meaning |
|---|---|---|---|
| `action` | string | all | `buy`, `sell`, `mint`, `burn`, `redeem`, `order-place` or `order-cancel` |
| `market` | string | all | The market id, 64 hex characters |
| `address` | string | all | Your bech32 address (`addr_test1…`). It pays, receives the change and signs. It must be paid by a key |
| `side` | string | buy, sell, redeem, order-place | `yes` or `no` |
| `quantity` | string or integer | all but order-cancel | Whole tokens; for mint and burn, complete sets |
| `price` | decimal string | buy, sell, order-place | Collateral per token, at most 6 decimals (`"0.62"`). For a buy, the most you pay per token on average; for a sell, the least you receive; for an order, its exact price. Required |
| `route` | string | buy, sell | Optional. Buy: `book` (fill asks) or `mint` (mint sets and sell the other side into bids). Sell: `book` or `burn`. Absent: the cheaper route. No route goes through a curve |
| `kind` | string | order-place | `ask` (sell your tokens) or `bid` (lock collateral to buy tokens) |
| `minFill` | string or integer | order-place | Optional. The smallest fill in tokens; default 1 |
| `validUntil` | integer or ISO date | order-place | Optional. The last moment the order may be filled (POSIX milliseconds); never later than the market's cutoff |
| `orders` | string array | order-cancel | Optional. `txhash#index` of each order to cancel, 1 to 20. Absent: all of your orders in this market's book |

Unknown fields are refused, and so is a field the action does not take.

## Answer

`200`:

```json
{
  "tx": "84a700d9010282825820…",
  "txHash": "3f1c…",
  "fee": "212345",
  "validUntil": "2026-12-12T12:10:00.000Z",
  "summary": "buy on market 9962d97c59…; you pay 1.86 collateral, 0.212345 ADA (fee included); you receive 3 YES; fee 0.212345 ADA.",
  "quote": {
    "route": "book",
    "side": "yes",
    "quantity": "3",
    "collateral": "1.86",
    "average": "0.62",
    "lovelaceLeft": "0",
    "fills": [{ "order": "9bc1…#0", "take": "3", "give": "1860000" }]
  },
  "intent": { "action": "buy", "market": "9962…", "side": "yes", "quantity": "3", "price": "0.65", "address": "addr_test1…" },
  "next": "Check the transaction with checkIntent(tx, intent, address) …"
}
```

`tx` is the unsigned transaction in CBOR hex. It expires 10 minutes after the chain's tip (`validUntil`). `summary` and `quote` are the server's own reading: useful to show, not to rely on. `checkIntent` gives you the same summary from your own reads.

Errors are `{ "error": "…" }`, one plain sentence:

| Status | When |
|---|---|
| 400 | The body is not JSON, or not a valid intent |
| 405, 408, 413, 415 | Not a POST, a body that took over 10 seconds to arrive, a body over 4096 bytes, not `application/json` |
| 422 | The chain cannot serve the intent: no such market, no route within the limit, not enough funds at the address, an address holding 300 UTxOs or more |
| 429 | More than 10 builds from your address in a minute. `Retry-After` says when to try again |
| 502 | The chain provider did not answer |
| 503 | The server is busy (60 builds a minute per instance, 4 at a time), or has no provider configured |

## Check, sign, submit

With the SDK (`off-chain/src/verdict`, also what the app compiles), reading the chain through **your own** provider:

```ts
import { BlockfrostProvider, TxBuilder } from "@meshsdk/core";
import { checkIntent, getMarket, parseIntent, resolveTxInputs, scriptsFromRecord } from "verdict-off-chain";
import record from "./deployments/preprod.json";

const provider = new BlockfrostProvider(MY_PROVIDER_URL);
const scripts = scriptsFromRecord(record);
const clock = new TxBuilder({ network: "preprod", provider });

const intent = { action: "buy", market: MARKET_ID, side: "yes", quantity: "3", price: "0.65", address: MY_ADDRESS };
const res = await fetch("https://verdict-cardano.vercel.app/api/build", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(intent),
});
const { tx, error } = await res.json();
if (error) throw new Error(error);

const market = await getMarket(provider, scripts, MARKET_ID);
const utxos = await resolveTxInputs(tx, provider, await wallet.getUtxos());
const check = checkIntent(tx, parseIntent(intent), MY_ADDRESS, { scripts, market: market!.datum, utxos, clock });
if (!check.ok) throw new Error(`Refused: ${check.reasons.join("; ")}`);
console.log(check.summary);

// Now sign `tx` with your wallet and submit it through your wallet or your own provider.
// Never send the signed transaction back to the server.
```

`wallet` here is a Mesh `BrowserWallet` (its `getUtxos()` gives your UTxOs as objects); with a bare CIP-30 wallet, decode them beforehand or let `resolveTxInputs` read every input through your provider. `resolveTxInputs` also reads the transaction's reference inputs and collateral: `checkIntent` refuses any input, reference input or collateral input it was not given.

Check against the intent you sent, not the `intent` the server echoes. `checkIntent` takes optional `limits` (`maxFee`, `maxLocked`, `maxCollateral`, `maxTtlMs`) if the defaults (2 ADA, 5 ADA, 5 ADA, one hour) do not suit you.

## What the limit protects, and what it does not

- The price limit bounds what you pay or receive on average. Within it the server chooses the route and the orders, and could fill its own order at your limit while a cheaper one rests. Compare the quote with your own read of the book when the price matters.
- The server builds from the UTxOs at the one address you give. Funds at your wallet's other addresses are not used.
- `checkIntent` is as good as your reads. If you resolve inputs or read the market through the server's provider, you trust that provider.

## Limits of the hosted server

Each build reads the chain through the app's own provider, which every visitor of the app shares, so builds are rationed: 10 per client address per minute and 60 per instance, at most 4 at once. A client is the address its connection comes from; on Vercel that is the first `X-Forwarded-For` entry, which Vercel sets, and elsewhere the header is ignored unless the server is told it sits behind a proxy (`TRUST_PROXY=true`). Reads of a market, its pools, its book and the market config are kept for 5 seconds; your address is read fresh each time, at most 3 pages of 100 UTxOs, so an address holding 300 or more is refused (build from it locally with the SDK). A build costs the provider about 6 requests when nothing is kept, and 2 when the market was read a moment before. No answer carries the provider's address.

On your own machine, `server.mjs` serves the endpoint beside the app: build the app, run `npm run build:api` in `frontend/` (it writes `frontend/dist-api/`), and start it with `DEMETER_URL` or `BLOCKFROST_URL` naming your provider. Without that bundle `/api/build` answers 503, and so does every build without a provider.

To run your own server another way, call `buildIntent` from the SDK with your own provider and a `TxBuilder`, as [`frontend/src/api/vercel.ts`](../frontend/src/api/vercel.ts) does.
