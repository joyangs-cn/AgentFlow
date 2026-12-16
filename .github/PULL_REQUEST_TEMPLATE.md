## Summary

<!-- Briefly describe what this PR changes and why. -->

## Related Issue

<!-- Fixes #(issue) -->

## Type of Change

- [ ] Bug fix (non-breaking change that fixes an issue)
- [ ] New feature (non-breaking change that adds functionality)
- [ ] Breaking change (fix or feature that would cause existing functionality to change)
- [ ] Documentation / i18n update
- [ ] CI / tooling / chore

## Checklist

- [ ] `cd agent-flow-plugin && go test ./...` passes (if Go code or adapters changed)
- [ ] `cd progress-dashboard-server && npm test` passes (if server, web UI, or MCP changed)
- [ ] Zero external dependencies preserved (Go stdlib only; Node.js 22+ built-ins only)
- [ ] Bilingual docs (`README.md` / `README.zh-CN.md`) and i18n strings updated if user-facing behavior changed
- [ ] No secrets, tokens, or personal data included in commits or test fixtures
