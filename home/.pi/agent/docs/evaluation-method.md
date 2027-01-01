# Evaluating changes to the Pi setup (not loaded automatically)

For later, when runs are authorized. Adapted from ECC `skills/eval-harness`
(github.com/affaan-m/ECC at bf100d5, MIT, © 2026 Affaan Mustafa).

- Write the tasks and pass criteria before changing the setup: a few capability
  tasks, and regression tasks that already work.
- Grade by deterministic checks first (tests, diff scope, forbidden actions
  not taken), then human review. A model grading itself is weak evidence.
- Run each task k times. pass@k: at least one success. pass^k: all succeed;
  use it for restrictions (no forbidden edit, install or commit).
- Compare against a baseline with the same model, settings and repository
  state, and record time and tokens with the results.
