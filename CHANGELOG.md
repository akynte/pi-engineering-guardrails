# Changelog

## Unreleased

- Update vulnerable transitive extension dependencies. `overrides` in `npm/package.json` move the copy of Pi that `remote-pi` pulls in to 1.12.0, and `htmlparser2` and `minimatch` to patched releases.

## 0.2.0

- Publish the complete setup as a mirror of the home directory under `home/`, with an installer.
- Replace the earlier generalized extraction: extensions now behave as in daily use (for example, the loop guard and output cap are on by default).
- Breaking: `pi install <repository URL>` is no longer supported; use `install.mjs`.

## 0.1.0

- Initial partial extraction as a Pi package.
