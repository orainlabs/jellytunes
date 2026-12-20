# Contributing to JellyTunes

Thanks for your interest in contributing! This page says what fits, what to ask first and what
happens to your pull request.

## What JellyTunes Is

JellyTunes copies your Jellyfin music to a portable device (a USB drive, an SD card), simply and
safely. It is not a player and not a server manager.

## Welcome, No Need to Ask

- Bug fixes
- Tests
- Documentation
- Reports from real devices and players

## Ask First, in an Issue

Open an issue and agree on it before you write code for:

- New features or UI changes
- New audio formats
- Anything that deletes or overwrites files on the device
- Changes to the stored database
- New platforms

## The One Hard Rule: The User's Files Come First

Never delete or overwrite a file JellyTunes did not create. A change that touches files on the
device comes with tests for it, and is never tried on a device with music you care about.

## Reporting Bugs

Open a [GitHub Issue](https://github.com/orainlabs/jellytunes/issues) and fill in the bug report
form: app version, OS, Jellyfin server version, device and file system, steps to reproduce and the
log. The log can contain server addresses and file names: read it before you post it and remove
anything private.

Security problems are not reported in public issues: see [SECURITY.md](SECURITY.md).

## Checks Before You Push

Run these locally before opening a pull request:

```bash
pnpm check                      # typecheck, lint, format check and build
pnpm test:unit                  # unit tests (Vitest)
```

Everything in the repo is in English: code, comments, tests and documentation.

The repo ships an optional pre-commit hook in `.hooks/`. Enable it once per clone with:

```bash
git config core.hooksPath .hooks
```

CI runs the same checks on Ubuntu and Windows for every pull request. The end-to-end suite
(`pnpm test:e2e`, see [docs/E2E_TESTING.md](docs/E2E_TESTING.md)) needs Docker. It runs in CI on Linux
against a pinned Jellyfin for pull requests that touch `src/` or `tests/e2e/`, and you can run it locally.

## Submitting Changes

1. Fork the repo and create a branch from `main`
2. Make your changes, with a test that fails without them
3. Run the checks above
4. Open a Pull Request against `main` with a clear description of what you changed and why,
   and `Refs #<issue>` when it relates to one

`main` is protected: every change goes through a pull request and is squash-merged once the
required `pr-gate` check is green. A maintainer reviews and merges; pull requests from outside
contributors are merged by the project owner.

### How a Pull Request Travels

- One change per pull request.
- For a first-time contributor a maintainer has to start CI.
- CI runs checks on Linux and Windows, plus the end-to-end tests against Jellyfin.
- Review happens in the comments. A round or two of changes is normal.
- The project owner merges. The change ships in the next release and the changelog credits you.

### What to Expect

This is a small team and it works in writing, so an answer may take some days. Safety fixes and
releases go first. If a pull request has to wait, we say why. We do not promise a fixed deadline.

### AI Assistants

You may use them, on the same terms as we do: you understand every line you submit and you say
how it was tested.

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
