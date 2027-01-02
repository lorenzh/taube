# Changelog

## 0.9.1

<!-- release-pr patch c4c4402641f6b7b70523c609921a9759da5a01e4 611e2cf3bd5061ed59c82e18cd138e80035ef548 -->

## Documentation

- rewrite the user guides in plainer words (#419) (747b8b177072)
- **remote**: fix two misplaced or unclear comments (#429) (65d3c043faac)

## Refactoring

- **shared**: keep one inDirectory helper for checked directory access (#428) (7e695e8cfec9)
- **commands**: share the relay flow of the repositories commands (#426) (c4c4402641f6)

## Tests

- **timeouts**: catch bare delays of socket.setTimeout (#427) (9b6a2dfd9e2c)

## 0.9.0

<!-- release-pr minor 690c0079aa2f3fc1bfc1ea352bb2f31216f2c632 380fcc5edc96836bf062717da662841746e63e64 -->

## Features

- **workflow**: discover and inspect named workflows (#366) (aaf6cecfad3d)
- **workflow**: support kebab-case names for reusable workflows (#373) (bf79ea44562f)
- **workflow**: publish effective run summaries for list and detail watches (#381) (79556c081ce7)
- **sessions**: record the origin machine of a remote session (#389) (c90889743f62)
- **hosts**: return stable error codes with a fix command (#390) (a7656d102516)
- **callee**: give dispatched agents tools to ask the caller, report progress and reread the brief (#391) (db638742dba1)
- **hosts**: show the connection state of each host (#396) (f2814237074e)
- **workflow**: send a focused follow-up prompt when reusing a conversation (#397) (e1330099d285)
- **dispatch**: return the original receipt on an identical request-id retry (#392) (8bf78500620e)
- **skills**: guide first-time users with scenario playbooks (#400) (59e66e6ae611)
- **hosts**: check a host and use its login PATH (#398) (0ac9efd4cbbe)
- **hosts**: install Taube on a host after confirmation (#404) (f7d40f00be7a)
- **sessions**: record cumulative cost from ACP usage updates (#408) (f3caff4038ba)
- **dispatch**: report pending requests and document wait lifecycle (#414) (59f2203fe446)
- **sessions**: record the last activity of a run (#412) (e61d70423ede)
- **dispatch**: integrate remote repositories, host consent and local MCP servers (#416) (690c0079aa2f)

## Fixes

- **hosts**: report adapters Taube can install as available (#371) (9a046ed7cfb5)
- **dispatch**: report dirtyAtStart only when the worktree inherits the checkout (#376) (a7f6bf6845af)
- **skills**: show how to inspect pinned code in read-only workflows (#377) (618573d39dfa)
- support or reject --host auto for group dispatches (#378) (709a70f7897b)
- **ssh**: handle the sshd session limit on a shared connection (#380) (6334b12ac6d5)
- **workflow**: detect unsupported Grok edit mode before dispatching steps (#388) (af4c424239d6)
- **skills**: ask which workflow loop steps should reuse a conversation (#393) (0fcf972c39ab)
- **workflow**: bind a confirmed stop to the observed epoch (#395) (bddebc02669b)
- **skills**: collect detached workflow results and surface required decisions (#399) (094f1de3f905)
- **cli**: reject repeated single-value options before execution (#409) (58fccf5a2c37)
- **registry**: remove retired Agoragentic launcher (#410) (a2b4913bcb08)
- **dispatch**: explain worktree repository and base failures (#413) (015643640637)

## Documentation

- **hosts**: mark remote execution as experimental (#368) (592c2a5efb0c)

## Refactoring

- **dispatch**: rename --mode to --session-mode and keep --mode as an alias (#401) (510255bf2496)

## Tests

- **sessions**: verify remote worktree pruning and document retention (#387) (7e68011088cf)
- **workflow**: isolate CLI tests from the caller environment (#394) (d5f516c8cc58)
- **release**: cover same-head checklist refreshes (#411) (1dfd096b4f73)
- **docs**: scope flag exceptions to commandless uses (#415) (bc9da519ec4c)

## 0.8.0

<!-- release-pr minor d415ad9616df5eac759181c9d36257234702cbb4 fd82d675287218b9fbc74ce2eb1b59550091e578 -->

## Features

- **hosts**: connect to hosts that need a passphrase, password or host key (#273) (1ab80485aad9)
- export the stream contract and separate user and development docs (#285) (173a83762737)
- **dispatch**: classify agent failures with structured codes (#294) (73e2bc7058ca)
- **dispatch**: switch edit mode and reset allowances on follow-ups (#299) (250ff13efc9c)
- **dispatch**: add installed-only target resolution (#300) (f7da03dbccd6)
- **dispatch**: persist prompt delivery by attempt and message (#301) (f16449450bb1)
- **workflow**: validate version 1 workflows offline (#304) (6553110eff2b)
- **workflow**: evaluate expressions in a bounded worker (#311) (2bc4116019cf)
- **workflow**: run agent steps with corrections, spread and loops (#312) (565502f17dd7)
- **workflow**: enforce run limits and interrupt owned dispatches (#314) (dc18e695c465)
- **workflow**: journal runs and add status and stop commands (#315) (dfe5cfdeff05)
- **workflow**: isolate runs and spread elements in owned worktrees (#316) (881a927099b6)
- **workflow**: stream run progress and bind sessions to issuing steps (#317) (de2c05036e38)
- **workflow**: carry loop state and run checked sub-workflows (#318) (73570fbfb3f0)
- **workflow**: add named workflows, eval, spread caps and path stubs (#320) (ce514abb4930)
- **workflow**: continue failed runs from durable checkpoints (#321) (275eaed76a6c)
- **workflow**: run detached and collect step permissions (#322) (72ed1b3651ae)
- **workflow**: recover interrupted runs and prune workflow storage (#323) (00e1bc4dad1f)
- **workflow**: add authoring reference, skill and executable examples (#333) (fb2a94fd1b35)

## Fixes

- **journal**: take a streamed tool call's title from later updates (#290) (82bc0da84287)
- **permissions**: ignore stale previews after tool completion (1595da024fa3)
- **workflow**: identify input errors and verify phase gates (#334) (e99427a5e333)
- **workflow**: lock existing files on Node 22.13 without SQLite file URIs (#349) (acece3b17f53)

## Documentation

- rework the README around agent use and Taube Monitor (#276) (4b6b037c8765)
- remove the Taube Monitor Claude Code plugin from the README (#277) (52118113d653)
- **skills**: tell agents to ask for taube hosts connect on auth\_required (#275) (1b43f1a9af06)
- link the Taube Monitor compatibility policy (#293) (2a04a2450528)
- **structure**: comment what the code cannot say, not every export (#340) (f39b97c52b81)
- **skills**: collect jobs and handle live permissions in taube-dispatch (#350) (bebaa8ff7164)
- link workflows and release features from the README (#351) (d415ad9616df)

## Tests

- **lint**: fail when a Biome exception list grows and merge the copied record and error helpers (#341) (c3e58af7108f)
- **docs**: generate the dispatch option table and test flags, exit codes and fields in the docs (#343) (dd9665c61fa4)
- **timeouts**: fail on bare test timeouts and on spawning files without useCliTestTimeout (#345) (537315415f31)

## Build

- **lint**: enforce the code structure rules with Biome (#324) (ef45c3194491)

## CI

- run the plugin tests in plugins/taube/tests and type-check them (#342) (6b5ca9ac0fc9)

## 0.7.0

<!-- release-pr minor 4876f44f27ad7eaa5a1a1ce6b365dedf42b27d79 1a806701cb32cf78618dcc18c79fdf7bc8b1e3a9 -->

## Features

- configurable dispatch defaults per target and taube config command (#246) (d512c1bb54e8)
- **sessions**: interrupt the running turn and send a follow-up at once (#248) (31e85f56201f)
- dispatch sessions to remote hosts over SSH and spread them automatically (#250) (ab4dc183a611)

## Documentation

- **release**: approve CI on the release PR before merging (#233) (755c795653ee)
- **release**: check docs, skills and README before a release (#234) (bfe20764342d)
- describe config defaults, interrupt and remote hosts (#254) (4ece97f700e1)
- explain remote worktree push and spreading jobs with --host auto (#256) (4876f44f27ad)

## Refactoring

- **acp**: bring cognitive complexity of dispatch functions to 15 or less (#238) (b8d941115748)
- **sessions**: bring cognitive complexity of CLI and session commands to 15 or less (#240) (b57299a9ee4b)
- **adapters**: bring cognitive complexity of adapters, permissions and registry to 15 or less (#242) (97e51623e1ee)
- **test**: bring cognitive complexity of tests and release scripts to 15 or less (#243) (59d65df0bc91)

## CI

- **release**: require a completed checklist on the release PR (#251) (2793194c7f9c)

## Chores

- **lint**: limit cognitive complexity to 15 with Biome (#245) (ddd6e7ef1cbb)

## 0.6.0

<!-- release-pr minor 8e27da65c2703469d20d05a6680567d155a91b12 8ea513ae0721ced5b9462a6596fabeace76f1937 -->

## Features

- **cli**: show per-command help for sessions (#211) (c0d869a4cb9b)
- **cli**: point adapter usage errors to surfaces (#213) (53984bd94449)
- **sessions**: add text output to list and watch (#214) (c0d5affa9173)
- **sessions**: suggest next step when sending to a finished session (#215) (040c20ac5835)
- **sessions**: report the model that actually ran (#217) (8ee0fc475ef3)
- **cli**: save dispatch and wait results to files (#223) (62df780c251c)
- **dispatch**: run each dispatch in its own worktree (#224) (e7bd55248428)
- **sessions**: limit concurrent sessions and queue the rest (#226) (683d2d370449)
- **dispatch**: send one brief to a group of targets (#227) (55751b2cafab)

## Fixes

- **sessions**: persist lost owners and fence stale runners (#216) (7e4353ae30f5)
- **worktree**: remove the branch when worktree add fails (#228) (d9b9bb5b427d)
- **registry**: load the bundled snapshot without a JSON import (#230) (8e27da65c270)

## Documentation

- **workflow**: add the workflow engine concept (#210) (3a49b88a8132)

## Performance

- **cli**: defer adapter imports on startup (#212) (ce2ab25a34cd)

## 0.5.1

<!-- release-pr patch 629856cd2853b3a1923b13fbb77ed8aab01adb02 2190ffa09d596aa5b7efefecc3f805cc63397255 -->

## Fixes

- **journal**: bound tool call ids and buffered omissions (#202) (5553d933a6d9)
- **permissions**: retain open tool identities across prompts (#203) (bab0bcc8ae93)
- **cli**: show adapter update hints once per failure (#206) (cc745d75631c)

## Documentation

- clarify session workflows and CLI results (#205) (ceedd3221a2e)
- **permissions**: document reachable decisions and workflow answers (#207) (629856cd2853)

## 0.5.0

<!-- release-pr minor e1c1f665ec3083a751fbfc2924244d4b1fa22fc3 a198bf783ee6bea2125c5e2c2c7ecc88213742c5 -->

## Features

- **adapters**: update installed adapters in the background (d5dd887d1601)
- **permissions**: show array commands and their working directory (#169) (120fbe6f1320)
- **permission**: record ACP tool names on permission failures (#170) (8786033fb9bf)
- **permissions**: show expiry for pending requests (#171) (dda35dd66c52)
- **sessions**: record ordered turn events and run timing (#174) (5b39a964ad98)
- **cli**: stream opt-in deltas for turn watches (7bb27075b52c)
- **sessions**: follow the latest conversation run when waiting (8a3a318ade9e)
- **dispatch**: run session follow-ups in the background (#177) (d70ca8011597)
- **permissions**: allow tool kinds and command patterns per session (#178) (27a32f5f2c37)
- **plugins**: ship orchestration and cross-family review skills (#179) (e1c1f665ec30)

## Fixes

- **release**: wait five minutes for npm upload confirmation (#164) (b007581aa040)
- **journal**: preserve assistant message boundaries in turn responses (#167) (fe3951bd3282)
- **adapters**: retain failed update hints for foreground dispatch (#168) (b854e9b70e3a)

## Tests

- **watch**: cover repeated mid-turn effort updates (#163) (8bdcc0545205)
- **registry**: wait for the recorded version in the background switch test (#173) (8d8b04c14ba8)

## 0.4.1

<!-- release-pr patch a879b4ebf715ed84b2b1e751152c21ab4752288d 0f16b9ed7baf705696ad659f48f66888d925a823 -->

## Fixes

- list all commands in the unknown-command error (#140) (29a92d3ebe49)
- **sessions**: keep the tail of long session errors (#144) (a4a80d3fd58e)
- **plugin**: label permission options by kind in the Claude Code pane (#145) (d7cbadcb43f0)
- **claude**: make the source plugin pass strict validation (#146) (b8b9dd1e3780)
- **sessions**: retain the restore goal when the Taube process is killed (#147) (0f96ef46fa12)
- print the final snapshot of sessions turns --watch once (#154) (f5af3c805e1b)
- **dispatch**: keep a completed turn when the adapter exits with status 1 afterwards (#156) (0fb8c821402c)

## Documentation

- **skills**: document follow-up and long-wait limits in taube-dispatch (#135) (b658006cc0c2)
- mention --alias in the sessions wait prose of the CLI reference (#139) (a09555c90c24)
- list the Bash allow rules a caller needs for the permission commands (#155) (c7502bc4f5a5)
- mention sessions prune and LOSOFT\_TAUBE\_HOME in the README (#142) (daf834759a55)
- **permissions**: state that the caller sees the exact command and URL (#143) (22c4b82d9cd6)
- make the README friendlier for new users (#159) (41a93c7f5d65)
- put the plugin path first in the README quick start (#160) (a879b4ebf715)

## Tests

- **plugin**: cover the display-only Claude Bash permission path (#141) (b2f60b94b7c5)
- make the suite robust on slow hosts (#157) (85836f54c890)

## 0.4.0

<!-- release-pr minor 9d7cd1858ac876d2e82f01f13e58f15a96ef7cda 6b8ec0afd972b3a21e6704447fcbe22609c8b971 -->

## Features

- **surfaces**: detect registry agents from required commands (#127) (c8b0570f7f34)
- **dispatch**: list advertised values in the unsupported --effort error (#128) (51866eb70b17)
- **Breaking** **surfaces**: compact default listing, --full adds the registry entry (#129) (2e1ed78076af)
- include the cause in registry and model-discovery errors (#130) (b5d5a89136e7)

## Fixes

- **dispatch**: report the recorded failure when the adapter exits non-zero (#125) (cfb0583ff3ea)
- **release**: wait for npm registry metadata after publishing (#132) (78291bbcfec3)

## Documentation

- update guides, skills and README for 0.4.0 (#133) (9d7cd1858ac8)

## 0.3.0

<!-- release-pr minor deda28a76a4bb7884e50a0a8511d15edcae9eebf 13a59a083a44a3909889fd6b0abaea0702f3ed00 -->

## Features

- **registry**: bundle an offline snapshot for dispatch (#89) (0b6aac9451ec)
- **auth**: check target authentication over ACP (#88) (f8acbd19e7f0)
- **registry**: add overlays and canonical target IDs (#90) (783fc6f99aa6)
- detect installed registry adapters and report availability (#92) (95ff779d60c3)
- **acp**: derive agent behavior from capabilities and overlays (#91) (baadd572f838)
- materialize registry npm adapters for direct launch (#93) (4fa7d85cdb7a)
- replace builtin targets with the ACP registry (#94) (a8c79c8859a9)
- bundle a configurable local ACP test adapter (#119) (697669e6d53d)

## Fixes

- preserve registry distribution overrides (c5eab68358de)
- emit watch updates for ACP session IDs (#99) (09149b286ece)
- exclude plugin tests from the npm package (#100) (449365715a87)
- exit session watches when the selected job finishes (#101) (71f627a5a900)
- detect stale permission channels for crashed workers (#104) (003f15a94277)
- report why permission commands fail (#102) (43144b863da5)
- include explicit caller scope in sessions wait (#103) (a9d4e562b1a9)
- release relay button handlers while a decision is pending (#107) (e0934261a2a6)
- show pending caller permission requests (#109) (575a31b380fd)
- avoid recording sessions with a missing Grok launcher (#110) (dae69b2a0a23)
- keep expected ACP diagnostics off stderr by default (#111) (70b8a0b5c4a6)
- clean up detached children of completed dispatches (#112) (17e9eaedc40b)
- report the actual executable for worktree overrides (#113) (74bfa6a67968)
- use registry targets in the release smoke test (#116) (8e13946d367b)
- preserve confirmed model and effort when resuming (#118) (63a1543963e4)

## Documentation

- explain Claude effort reporting during ACP sessions (#108) (b3042ebd1377)
- align release and session guidance with the CLI (#117) (af2d955eb512)
- slim AGENTS.md and move release steps to docs/releasing.md (#123) (deda28a76a4b)

## CI

- publish every merge to main under the next dist-tag (#98) (46bef9b62d21)
- publish next builds nightly or on demand (#122) (9b20333e17b5)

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

