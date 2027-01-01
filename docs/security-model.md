# Security model

Pi extensions are executable code and run with the user's permissions. Installing this package therefore requires the same source review as any other code dependency.

An extension-level tool guard is not an operating-system sandbox. It can govern calls Pi routes through the relevant hook, but it cannot stop a separately running process, another session, an unrecognized tool path, or a user who disables or removes the extension. Model instructions are not deterministic security controls.

The package must not collect telemetry or contact external services. Optional integrations are outside the core trust boundary and should be installed and reviewed separately. A failed guard or reviewer must be reported as a failure or an unverified result, never as a successful review.
