//// `reference_vault`: an always-failing address that permanently holds the
//// frozen reference scripts, so they can never be spent or replaced.
//// See spec/verdict.md §B.7.

validator reference_vault {
  else(_) {
    fail
  }
}
