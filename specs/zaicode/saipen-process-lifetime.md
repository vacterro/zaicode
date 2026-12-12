# SAIPEN child lifetime and status freshness (T-807)

Main owns scheduled desktop projections. Shutdown closes admission before cancelling timers and reads. Closing a hidden window alone leaves the process alive. Services share an in-flight status by canonical project and launcher, serialize stamp changes, reject obsolete results and back off repeated failures. Only fresh authoritative results can authorize actions.

Windows status read → dedicated supervisor → suspended CMD → assign private kill-on-close Job → resume → wait → drain Job → report exit. Cancellation or loss of the owner pipe ends this Job only. Failure to attach prevents running the command. Mutating ingress, collection and independently launched brokers have separate lifetimes. Detach must preserve an independent service on reset failure.

Acceptance covers TTL and stamp races, quit during delay and execution, stderr pressure, timeout with surviving grandchildren, independent process survival and failure of containment. Shutdown evidence requires observed exit.
