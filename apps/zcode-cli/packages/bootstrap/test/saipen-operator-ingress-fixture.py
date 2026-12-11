"""T-415 acceptance fixture: the SAIPEN side of the ZAICODE operator ingress.

The product delivers two things for the operator's own `cc`: a launch carrier
(the operator's bytes on disk) and a host-ingress envelope (the same bytes,
digested and bound to the delivering session). The engine then decides whether
the operator's AUTHORITY is proven -- and it can only be proven by a broker
sealed `operator_origin`.

The installed host hook is not invoked by a test fixture. This fixture supplies
a disposable native identity to the REAL broker kernel and the REAL
`admit_host_ingress`; the verdict it prints is the engine's own.

It is a test-only dependency on the SAIPEN installation (`SAIPEN_HOME`); the
Node test skips the case when no installation is present.

Input  (stdin JSON): saipen_home, root, session, text, action, envelope, env,
                     origin ("real" | "forged" | "none")
Output (stdout JSON): admit, provenance, authority, fresh
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from unittest import mock


def main() -> int:
    # The Host writes this payload as UTF-8. `sys.stdin.read()` would decode it
    # with the Windows locale code page and mojibake every non-ASCII operator
    # prompt, so the bytes are decoded explicitly.
    payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    saipen_home = Path(payload["saipen_home"])
    tools = saipen_home / "tools"
    if str(tools) not in sys.path:
        sys.path.insert(0, str(tools))
    from saipen_engine import (  # noqa: E402
        goal_authority,
        host_authority_client,
        operator_task,
    )
    from saipen_engine.pending_ingress import ingress_digest  # noqa: E402
    import test_t1844_origin_broker as origin_controls  # noqa: E402

    root = Path(payload["root"])
    session = str(payload["session"])
    text = str(payload["text"])
    action = str(payload.get("action") or "continue")
    envelope = dict(payload.get("envelope") or {})
    mode = str(payload.get("origin") or "none")

    # The product's own child environment: the launch carrier and the name of
    # the delivering session. The engine reads both from the environment.
    for name, value in (payload.get("env") or {}).items():
        if isinstance(value, str):
            os.environ[name] = value

    origin = origin_controls.OriginKernelWithSimulatedNativeIdentity()
    origin.setUp()
    origin.root = root

    proof = None
    if mode in ("real", "forged"):
        proof = origin.issue(text=text, action=action, session=session)
        # The worker registration is the broker's own; a FORGED proof is
        # registered as the real one and then tampered with on the way into
        # the envelope, because that is what a model can do: write the bytes.
        origin.register(proof)
        if mode == "forged":
            forged = dict(proof)
            forged["nonce"] = "0" * len(str(proof.get("nonce") or ""))
            envelope["operator_origin"] = forged
        else:
            envelope["operator_origin"] = proof

    with mock.patch.object(host_authority_client, "_call", side_effect=origin.bridge):
        admit = operator_task.admit_host_ingress(envelope, root, event_session=session)
        witness = operator_task.witness(text, root=root)
        authority = operator_task.authority_for_provenance(witness, root=root)
        fresh = goal_authority.fresh_cc_provenance(root=root)

    print(json.dumps({
        "ok": True,
        "admit": admit,
        "provenance": witness,
        "authority": authority,
        "fresh": fresh,
        "engine_digest": ingress_digest(text),
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
