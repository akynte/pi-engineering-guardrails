# Contributing

Contributions should include a focused explanation of the user-visible behavior and regression coverage for behavior changes. Keep deterministic enforcement distinct from model-facing guidance. Do not add a dependency, external service, or new user policy without explaining why it is needed.

Before opening a pull request:

1. Run `npm test`.
2. Check that `home/` contains only files meant to be public.
3. Check examples and fixtures for credentials, personal data, and machine-specific paths.
4. Describe checks that were skipped or require optional integrations.

Do not include private session data, credentials, or output from hidden model reasoning. Security issues should not be filed publicly; until a private reporting channel is configured, use GitHub's private vulnerability reporting only if it is enabled for this repository.
