// The keepers' view of ADA/USD threshold questions. The rules live in the SDK
// (src/verdict/resolution.ts) so the frontend applies the same ones in the
// browser; this module is the keepers' seam (tests stub `observe` here).

export {
  type AdaUsdTerms,
  adaUsdQuestion,
  adaUsdTerms,
  answer,
  type Observation,
  observe,
  SOURCES,
  spot,
  VOID_RULE,
} from "../verdict/resolution.js";
