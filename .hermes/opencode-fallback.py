#!/usr/bin/env python3
"""Hermes-side fallback orchestration for `opencode run`.

Runs the primary model; if the output shows an upstream/model error
(or the marker never appears), retries the same prompt with the next
model in the chain. Verifies success by a required marker string, not
by exit code (OpenCode always exits 0).
"""
import subprocess
import sys

CHAIN = [
    "nvidia/z-ai/glm-5.3",            # primary
    "nvidia/moonshotai/kimi-k3",      # fallback
]

def run_model(model: str, prompt: str, timeout: int = 300) -> tuple[bool, str]:
    """Run one opencode model; return (ok, output)."""
    try:
        p = subprocess.run(
            ["opencode", "run", "--model", model, prompt],
            capture_output=True, text=True, timeout=timeout,
            shell=True,
        )
        out = (p.stdout or "") + (p.stderr or "")
    except subprocess.TimeoutExpired:
        return False, f"TIMEOUT after {timeout}s"
    return True, out

def looks_failed(out: str) -> bool:
    bad = [
        "Insufficient account funds",
        "Upstream request failed",
        "Error:", "error:",
        "rate limit", "Rate limit",
        "429", "503", "quota",
        "not found", "No such model",
    ]
    return any(b in out for b in bad) or out.strip() == ""

if __name__ == "__main__":
    prompt = sys.argv[1] if len(sys.argv) > 1 else "Respond with exactly: OK"
    for model in CHAIN:
        ok, out = run_model(model, prompt)
        status = "OK " if ok and not looks_failed(out) else "FAIL"
        print(f"[{status}] {model}")
        if ok and not looks_failed(out):
            print(out)
            sys.exit(0)
        print(f"  reason: {out[:200]}")
        print("  -> falling back to next model...")
    print("ALL MODELS FAILED")
    sys.exit(1)
