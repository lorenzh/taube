# SSH admission qualification record

Shipping admission is closed. The caller reported real v2 evidence on the tuple below. The lab artifact used the pinned transport and the ordinary receiver CLI. The report covers its tested artifacts and operations.

| Component | Evidence |
| --- | --- |
| OpenSSH client | Debian `OpenSSH_9.2p1 Debian-2+deb12u10`, native `/usr/bin/ssh` |
| SSH executable SHA-256 | `04f2ff5f506a3f332e7adeb1478a4c551ae74acdd328e6fb5c2495664d4064e6` |
| Client runtime | Node `v24.23.0`, system Python `3.11.2` |
| OS | Linux `6.8.0-137-generic`, x86_64 |

## Caller evidence

| Check | Reported observation |
| --- | --- |
| Delivery and binding | One admitted list invocation reached the receiver, with no second SSH login. Wrong and exchanged actual master sockets and mismatched approval fields were refused. Stale and missing generations were refused. |
| Effective configuration | The pinned launch ignored risky user SSH configuration. |
| Lifecycle | Forced disconnect of the live verified generation returned `disconnected`. Later absence returned `not_connected`. Watch/drain, `MaxSessions=1` refusal, finite three-second idle expiry after the last channel, and forever passed. |
| Interactive authentication | Cold real PTY host-key and passphrase prompts passed. |
| Streaming and cancellation | A silent watch stopped on local SIGTERM. A continuously writing receiver stopped after its deadline. |
| Monitor #111 | The actual pinned stdio and PTY paths verified watch, turns, remote interrupt and stop, isolated group stop, withdrawal, and the complete multiline reply under the owning dispatcher. The reply used the admitted generation with no second login. |
| #263 | The integration owner reports that `73dcd4a` passed three real SSH labs covering token-free passive list, older receiver, replacement and withdrawal, and bounded timeout. Integration-head replay remains with that owner. |

## Normal-package policy

The checked-in [release policy](../../src/remote/qualification-policy.ts) keeps `productionAdmissionApproved` false. Enabling it in a reviewed release change will make the normal package evaluate the **same exact runtime tuple** as the qualification build. Admission still requires the root-owned native ELF with the pinned SHA-256 and exact Debian build identifier, system Python with the Linux mux and PID primitives, and a live v2 approval bound to the peer. See [runtime checks](../../src/remote/admission.ts) and [ownership checks](../../src/remote/mux-driver.py). Changing environment variables grants no authority.

The separate qualification build requires the explicit compile-time flag and the exact digest. `dist/qualification` is excluded from npm packaging. The candidate invokes the pinned executable with an isolated SSH configuration and an explicit `ssh://` destination. Unmatched runtimes retain ordinary SSH behavior in the normal package and have generation-bound admission disabled. The release gate does not change legacy connection support.

## Remaining checks before enabling

1. **R6, receiver check integration.** Finish the caller's v2 #263 run on the merged receiver. Verify bounded admitted read-only inspection, deadline/lost approval/replacement refusal with zero fallback, unchanged receiver files during implicit inspection, and no publication or reuse of a stale plan. Cover an older receiver without the private entry point. The caller's command is `python3 /tmp/v2-263.py` from the directory containing the `taube` checkout. [Shared probe](../../src/ssh.ts) · [#263](https://github.com/lorenzh/taube/issues/263)
2. **Final candidate replay.** Record the candidate commit and package integrity. Replay the caller's reported successes on that artifact, along with these cases where local fixtures or earlier prototype results are the only evidence, or where the caller supplied no result:

   | Area | Cases still to record on the pinned candidate |
   | --- | --- |
   | Identity at delivery | Exchange the live socket between peer verification and the session request. Check the receiver journal against each master's TCP connection. Rotate approval while an old request awaits admission, and replay a marker with a reused process identifier. |
   | Channel teardown | Cancel or expire a request waiting on admission. Lose the channel after a mutating operation is accepted and before its receipt arrives. Verify uncertain completion and exactly one receiver operation. Exercise forced shutdown with a still-live or unverifiable peer and distinguish the error from a missing master. |
   | Session command coverage | Exercise wait with caller-side result file and directory, permission listing/wait and decision/cancel, plain send, standalone resume and continue, compact and prune where eligible for remote use. Exercise take-no-action refusal with a receiver missing the private entry point. |
   | Monitor activation | Verify local-only behavior for older CLI, absent, false, malformed or refused capability, and unusable generation. Rotate a live generation and verify the previous watch ends and the next watch waits for a new eligible observation. |

   Run the installed matrix for the #261 command and transport cases. Keep PID reuse and forced shutdown without provable exit in the deterministic driver suite. Monitor's owner runs the consumer matrix separately. [Installed Node CLI matrix](ssh-admission-lab.md#installed-node-cli-session-matrix) · [Cancellation](ssh-admission-lab.md#qualify-receiver-cancellation) · [Monitor full reply](ssh-admission-lab.md#qualify-monitor-full-replies)
3. **R8, merged and packed verification.** The incoming merge side is `e9becd6`, which contains the corrected #260 diagnostics. Run the repository and real-remote checks below on the final candidate and inspect the normal tarball. The caller owns the final release candidate rerun.

In the caller's lab workspace, the existing independent entry points are:

```bash
python3 /tmp/v2-263.py
python3 /tmp/exec-265-disconnect.py
python3 /tmp/exec-111-pinned.py positive-immutable
```

These wrappers expect the same checkout layout, fixture image and lab support files as the caller's original runs. [Standalone lab preparation](ssh-admission-lab.md#set-up-the-lab) · [Candidate build and provenance](ssh-admission-lab.md#qualify-the-integrated-production-path)

From the candidate checkout:

```bash
bun install --frozen-lockfile
bun run check
bun run build
bun test
python3 -B test/remote/test-mux-driver.py -v
python3 -B test/remote/test-mux-admission.py -v
bun test test/remote/mux-candidate.test.ts test/remote/mux-reply.test.ts test/remote/mux-cancellation.test.ts
docker build -t taube-remote-test:node24 test/remote
bun run test:remote

pack=$(mktemp -d)
npm pack . --offline --ignore-scripts --pack-destination "$pack"
pkg=$(find "$pack" -maxdepth 1 -name '*.tgz' -print -quit)
if tar -tzf "$pkg" | grep '^package/dist/qualification/'; then exit 1; fi
npm install --prefix "$pack/consumer" --ignore-scripts --no-audit --no-fund "$pkg"
LOSOFT_TAUBE_HOME="$pack/home" "$pack/consumer/node_modules/.bin/taube" hosts --passive --json |
  jq -e '.capabilities.generationBoundSessions == false'
```

After the checks are reviewed, change only `productionAdmissionApproved` to true in the policy, rebuild and repack through the same normal commands, and rerun the packaged inventory and admitted list on the exact tuple. The packaged CLI must advertise true there, reject stale or absent approval without authentication, and advertise false for the unsupported comparison runtime. Keep #264's originating-operation and evidence-publication gates for any automatic consumers introduced with that feature.
