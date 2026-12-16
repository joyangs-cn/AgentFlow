# Security Policy

## Supported Versions

Security fixes are applied to the latest release on the `main` branch.

| Version | Supported |
|---|---|
| `0.2.x` (`main`) | Yes |
| `< 0.2.0` | No |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, please report them privately using one of the following methods:

1. **GitHub Security Advisories** (preferred): Go to the **Security** tab of `yueying0083/AgentFlow` and click **Report a vulnerability**.
2. **Private Contact**: If Security Advisories are unavailable, open a minimal issue asking to establish a private channel without disclosing vulnerability details.

Please include:
- Affected component (`agent-flow-plugin`, `progress-dashboard-server`, `MCP`, or an adapter)
- Steps to reproduce or proof-of-concept
- Potential impact and suggested remediation (if any)

We will acknowledge receipt promptly and work with you on a coordinated fix and disclosure timeline.

## Security & Privacy Architecture Notes

AgentFlow is designed around local-first privacy boundaries:
- **Per-project authorization**: Projects are not synced until explicitly authorized via the per-project consent policy (`~/.model-reporter/policy.json`).
- **Local secret redaction**: `agent-flow-plugin/internal/redact` scrubs API keys, tokens, PEM blocks, and custom sensitive terms locally before queuing or uploading payloads.
- **Read-only public links & RBAC**: Public share links are scoped, revocable, and read-only; enterprise and personal API tokens (`mr_pat_` / enterprise `ingest_key`) are isolated by role and tenant.
