# Contributing to AgentFlow

Thank you for your interest in contributing to **AgentFlow**! Whether you are fixing a bug, adding support for a new AI coding agent, improving the MCP server, or refining documentation, your help is welcome.

## Core Design Principles

1. **Zero External Dependencies**:
   - `agent-flow-plugin` uses **Go 1.22+ standard library only** (`go.mod` has no third-party `require` dependencies).
   - `progress-dashboard-server` uses **Node.js >= 22.0.0 built-in modules only** (`node:http`, `node:sqlite`, `node:test`, etc. — no `npm install` needed).
   - Please do not introduce third-party runtime dependencies unless thoroughly discussed and approved in an issue first.
2. **Non-Blocking Hook Latency**:
   - Agent hook commands (`agent-flow hook`) must return within `<20ms` and never block or break the host AI coding agent's normal execution.
3. **Privacy-First by Default**:
   - Per-project consent boundaries and local secret redaction (`internal/redact`) happen before any event leaves the user's machine.
4. **Bilingual Experience (`zh-CN` / `en`)**:
   - AgentFlow supports both English (`README.md`) and Simplified Chinese (`README.zh-CN.md`) across the CLI, Desktop UI, Web Workspace, and documentation. Please keep user-facing strings and root READMEs aligned in both languages when adding features.

## Local Development Setup

### Prerequisites

- **Go >= 1.22**
- **Node.js >= 22.0.0**

### Running Tests

```bash
# 1. Go client, local engine, parsers & adapters
cd agent-flow-plugin
go vet ./...
go test -v ./...

# 2. Collaboration server, REST API & MCP server
cd ../progress-dashboard-server
npm test
```

### Running the Server Locally

```bash
cd progress-dashboard-server
npm run seed   # Optional: populate demo workspace data
npm start      # Starts http://127.0.0.1:8787
```

### Building the Client Locally

```bash
cd agent-flow-plugin
./scripts/build-all.sh
```

## Pull Request Process

1. Fork the repository and create a feature branch from `main` (e.g., `feat/my-improvement` or `fix/hook-parser`).
2. Follow [Conventional Commits](https://www.conventionalcommits.org/) for commit messages (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`).
3. Ensure both `go test ./...` and `npm test` pass cleanly.
4. Open a Pull Request using the PR template and describe the motivation and verification steps.

## Code of Conduct

By participating in this project, you agree to abide by our [Code of Conduct](./CODE_OF_CONDUCT.md).
