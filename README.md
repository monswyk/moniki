# Moniki

[![CI](https://github.com/monswyk/moniki/actions/workflows/ci.yml/badge.svg)](https://github.com/monswyk/moniki/actions/workflows/ci.yml)

Moniki is a self-hosted wiki that behaves like Confluence: multi-tenant, real-time
collaboration, a WYSIWYG editor, stable links, full-text search and a built-in MCP server.

**Status: early development.** The skeleton (server, tooling, gate) exists; features are
being built card by card.

## Documentation

- [Spec overview](docs/spec/00-overview.md) — requirements and spec file index
- [Architecture](docs/spec/01-architecture.md) — stack, repository layout, endpoints

## Development

Requires Node.js >= 24.

```bash
npm ci
npm run dev      # start the server on PORT (default 3000)
npm run gate     # format check, lint, typecheck, tests
```

## License

[MIT](LICENSE)
