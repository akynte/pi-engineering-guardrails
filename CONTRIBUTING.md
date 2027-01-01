# Contributing

Contributions should include a focused explanation of the user-visible behavior and regression coverage for behavior changes. Keep deterministic enforcement distinct from model-facing guidance. Do not add a dependency, external service, or new user policy without explaining why it is needed.

Before opening a pull request:

1. Run the documented formatting, type, package, and test checks.
2. Verify that the package allowlist contains only intended distributable files.
3. Check examples and fixtures for credentials, personal data, and machine-specific paths.
4. Describe checks that were skipped or require optional integrations.

Do not include private session data, credentials, or output from hidden model reasoning. Security issues should not be filed publicly; until a private reporting channel is configured, use GitHub's private vulnerability reporting only if it is enabled for this repository.
