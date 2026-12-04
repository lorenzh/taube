# Changelog

## 0.2.0

<!-- release-pr minor c0ae4eea05583924b7357cc6223c65bd8d96e5c6 aa6c78c5d1fa09f8490e6b5f29196531d2024997 -->

## Features

- dispatch follow-up prompts by session or scoped alias (#24) (b2ac0a0ff49d)
- stop running Taube sessions (#27) (5a6a7f73ae85)
- let callers answer ACP permission requests (#30) (bf5d158485cd)
- discover ACP adapters through the official registry (#31) (5cd0f946ca7b)
- relay ACP permission requests in Claude Code (#33) (4584cad8d6b4)

## Fixes

- publish model and effort changes in session watch (#29) (2251e8bd0987)
- extend auth probe timeout and report expiration (#66) (1f3b15cd228b)
- distinguish caller permission rejections from session stops (#67) (6575a1403412)
- preserve detached dispatch errors and model changes (#70) (f5b02db777e1)
- preserve caller permission mode on follow-ups (#69) (546df04f52fa)
- **permissions**: describe every pending approval (#71) (3b7108d6ddb6)
- resolve session aliases and reject mistaken request IDs (#68) (7673e6c29e70)
- isolate malformed adapter receipts (#73) (c0ae4eea0558)

## Documentation

- improve automatic Taube skill discovery (#26) (2e2b34eb9554)
- wait for detached jobs in the Taube dispatch skill (#32) (c49734ffe8e8)
- document follow-ups, stop, and permission review for 0.2.0 (#34) (b9f617fc15d8)
- add the Taube dove logo (#72) (40d5590eac13)

## CI

- restore automatic conventional PR title checks (beb61f54477c)

## 0.1.17

<!-- release-pr patch b6ff82692dc4fd36477ad9df336490d64d2429f8 ef22990e54bb9f9a69eb9bcf28efe086c291121b -->

## Fixes

- recover interrupted sessions after a reboot (#21) (b6ff82692dc4)

## Documentation

- add npm, CI and license badges (#20) (873bb9927bfb)

## CI

- prepare releases in a dedicated pull request (1a0be64baafe)

