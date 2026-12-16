# SSH admission qualification record

The standard package was exercised against a real OpenSSH server on the runtime below. Other runtime combinations report the capability as unavailable.

| Component | Evidence |
| --- | --- |
| OpenSSH client | Debian `OpenSSH_9.2p1 Debian-2+deb12u10`, native `/usr/bin/ssh` |
| SSH executable SHA-256 | `04f2ff5f506a3f332e7adeb1478a4c551ae74acdd328e6fb5c2495664d4064e6` |
| Client runtime | Node `v24.23.0`, system Python `3.11.2` |
| OS | Linux `6.8.0-137-generic`, x86_64 |

## Verified behavior

| Check | Reported observation |
| --- | --- |
| Delivery and binding | One admitted list invocation reached the receiver, with no second SSH login. Wrong and exchanged actual master sockets and mismatched approval fields were refused. Stale and missing generations were refused. |
| Effective configuration | The pinned launch ignored risky user SSH configuration. |
| Lifecycle | Forced disconnect of the live verified generation returned `disconnected`. Later absence returned `not_connected`. Watch/drain, `MaxSessions=1` refusal, finite three-second idle expiry after the last channel, and forever passed. |
| Interactive authentication | Cold real PTY host-key and passphrase prompts passed. |
| Streaming and cancellation | A silent watch stopped on local SIGTERM. A continuously writing receiver stopped after its deadline. |
| Monitor #111 | The actual pinned stdio and PTY paths verified watch, turns, remote interrupt and stop, isolated group stop, withdrawal, and the complete multiline reply under the owning dispatcher. The reply used the admitted generation with no second login. |
| #263 | Three real SSH labs covered token-free passive list, an older receiver, replacement, withdrawal, and a bounded timeout. |

## Normal package

The normal Node CLI enables generation-bound session operations on the runtime in the table. The client checks the native SSH executable, system Python and kernel facilities before advertising `capabilities.generationBoundSessions`. Each operation also needs an approved live master for the requested host and generation. The same package on Node 24.19.0 reported the capability as false and refused a bound operation without contacting the receiver.

The installed CLI matrix exercised wait with caller-side result paths, permission listing and decisions, send, resume, continue, compact and eligible prune. During a public disconnect and reconnect, the old generation was refused and a new authorized operation used the new connection. Dropping a receipt after the receiver accepted a send produced an uncertain outcome without submitting it again. A separate transport unit test uses two simulated peers to check ordering during rotation.

On a managed destination, ordinary named sessions use the currently approved generation. An explicit generation pins an operation to that generation. Legacy destinations retain their ordinary SSH behavior.

The isolated receiver check in #263 also exercised passive reads, an older receiver, loss of approval and the bounded observation deadline. The accepted read left receiver files unchanged.

## Reproduce the checks

Use the [disposable SSH lab](ssh-admission-lab.md#set-up-the-lab) to prepare a receiver. Follow the [installed Node CLI matrix](ssh-admission-lab.md#installed-node-cli-session-matrix) using the normal packaged CLI as both caller and receiver. Record the package digest and runtime versions along with each result. The [release policy](../../src/remote/qualification-policy.ts) identifies the tuple to test.

Also run the repository suites from the checkout:

```bash
bun install --frozen-lockfile
bun run check
bun run build
bun test
python3 -B test/remote/test-mux-driver.py -v
python3 -B test/remote/test-mux-admission.py -v
bun run test:remote
```
