# Contributing to JellyTunes

Thanks for your interest in contributing! Here's how you can help.

## Reporting Bugs

Open a [GitHub Issue](https://github.com/orainlabs/jellytunes/issues) with:

- Steps to reproduce the problem
- What you expected to happen vs. what actually happened
- Your OS, Electron version, and Jellyfin server version

## Checks Before You Push

Run these locally before opening a pull request:

```bash
pnpm check                      # typecheck, lint, format check and build
pnpm test:unit                  # unit tests (Vitest)
bash scripts/check-spanish.sh   # everything in the repo is English
```

The repo ships an optional pre-commit hook in `.hooks/`. Enable it once per clone with:

```bash
git config core.hooksPath .hooks
```

CI runs the same checks on Ubuntu and Windows for every pull request. The end-to-end suite
(`pnpm test:e2e`, see [docs/E2E_TESTING.md](docs/E2E_TESTING.md)) needs Docker and runs locally only.

## Submitting Changes

1. Fork the repo and create a branch from `main`
2. Make your changes, with a test that fails without them
3. Run the checks above
4. Open a Pull Request against `main` with a clear description of what you changed and why,
   and `Refs #<issue>` when it relates to one

`main` is protected: every change goes through a pull request and is squash-merged once the
required `pr-gate` check is green. A maintainer reviews and merges; pull requests from outside
contributors are merged by the project owner.

## Development Setup

```bash
pnpm install
pnpm dev
```

See the [README](README.md) for all available commands.

## Code Style

- TypeScript throughout
- React for the renderer UI
- Keep functions small and files focused
- Handle errors explicitly — don't swallow them

## Commit Messages

Follow this format:

```
<type>(<scope>): <subject>

- Bullet points describing what changed and why
- Keep lines under 72 characters

Refs #<issue>
```

### Types

- `feat` — New feature
- `fix` — Bug fix
- `refactor` — Code refactoring
- `test` — Adding/updating tests
- `docs` — Documentation only
- `chore` — Maintenance, deps, build config

### Example

```
feat(usb-detection): add polling backup to detect mount/unmount without disconnect

- Runs polling backup concurrently with event-based usb-detection
- Detects volume unmount from Finder/eject without physical device disconnect
- Uses 15s polling interval with 5s cooldown to avoid duplicate events

Refs #5
```

### Rules

- First line: type(scope): subject (max 50 chars)
- Body: bullet points explaining what/why (not how)
- Last line: reference to the issue (`Refs #N`)
- Use imperative mood ("add" not "added")

## Editor Setup

This project uses ESLint and Prettier to enforce consistent code style. Configure your editor to apply formatting automatically on save.

### VS Code Setup

**Required Extensions:**

Install these extensions from the VS Code Marketplace:

- [ESLint](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint) — `dbaeumer.vscode-eslint`
- [Prettier](https://marketplace.visualstudio.com/items?itemName=esbenp.prettier-vscode) — `esbenp.prettier-vscode`

**Recommended Settings:**

Add these to your `.vscode/settings.json`:

```json
{
  "editor.formatOnSave": true,
  "editor.defaultFormatter": "esbenp.prettier-vscode"
}
```

### Verifying Format Works

1. Open any TypeScript/React file in the project
2. Make a small change and save (Ctrl+S / Cmd+S)
3. The file should be automatically formatted according to the project's style
4. If you see linting errors, check the Problems panel (View → Problems) for details

### Alternative: Auto-Install Extensions

If you open this project in VS Code, it will prompt you to install the recommended extensions. You can also trigger this manually:

```
Extensions: Show Recommended Extensions
```

## License

By contributing to JellyTunes, you agree that your contributions will be licensed under the [GNU General Public License v3.0](LICENSE).
