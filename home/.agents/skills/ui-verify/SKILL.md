---
name: ui-verify
description: Verify Next.js/React UI work with real browser evidence via the Playwright MCP server (deferred; load with tool_search "browser"). Covers running the dev server, accessibility snapshot, screenshots, responsive viewports, console/network errors, and the limits of image understanding on this local model.
---

# UI verification with Playwright

The `playwright` MCP server is configured (headless Chromium). Its tools are *deferred*: call
`tool_search` with "browser navigate snapshot screenshot" first, then use them directly.

## Workflow: Analyze → Plan → Implement → Run → Inspect → Fix → Verify
1. Get a dev server. If one already serves this project, use it and never stop it. A busy port alone does not show which project it belongs to: check the working directory of the listening process (`ss -ltnp`, then `readlink /proc/<pid>/cwd`). Otherwise start your own on a free port, as described in "Own dev server".
2. `browser_navigate` to `http://localhost:<port>/<route>`.
3. **Primary evidence = `browser_snapshot`** (accessibility tree: roles, names, text). It is exact and cheap. Use it to check headings, labels, buttons, form fields and ARIA names.
4. Console/network: `browser_console_messages` (errors/warnings), `browser_network_requests` (failed requests, 4xx/5xx).
5. Responsive: `browser_resize` to 375x812 (phone), 768x1024 (tablet), 1280x800 (desktop); re-snapshot; check for horizontal overflow with `browser_evaluate` → `document.documentElement.scrollWidth > window.innerWidth`.
6. Screenshots: `browser_take_screenshot` saves a PNG under /tmp/pi-playwright. **Image understanding on this setup is a CPU captioner limited to ~300 tokens**: it can confirm gross layout/colors but not pixel details. Treat screenshots as evidence for the human, not as something you can read precisely. Prefer DOM/snapshot assertions.
7. Accessibility: snapshot shows missing names; also run `browser_evaluate` with a small contrast/alt-text check, or `npx axe` if the project has it.
8. Visual regression: if the project has Playwright tests (`npx playwright test`), run them; otherwise compare snapshots before/after.
9. If you started a server, stop it as described below, also when a check failed or you stop early.

## Own dev server
Only when the task permits running the app. Adapt the directory, command and port:

```sh
state=$(mktemp -d /tmp/ui-verify.XXXXXX) || exit 1
cd web || exit 1
setsid npm run dev -- --port <port> >"$state/log" 2>&1 </dev/null &
pid=$!
echo "$pid $(sed 's/.*) //' "/proc/$pid/stat" | cut -d' ' -f20)" >"$state/owner"
echo "state: $state"
```

Remember the printed directory: later commands run in a new shell. Wait for "Ready" in its `log`, at most about a minute; if it does not appear, read the log and go to the stop step.

Stop only this server. The process id must still have the recorded start time (ids are reused) and lead its own process group:

```sh
state=<printed directory>
read -r pid start <"$state/owner" && [ -n "$start" ] &&
[ "$(sed 's/.*) //' "/proc/$pid/stat" 2>/dev/null | cut -d' ' -f20)" = "$start" ] &&
[ "$(ps -o pgid= -p "$pid" | tr -d ' ')" = "$pid" ] &&
kill -TERM -- "-$pid"
```

If it still runs after about 10 seconds, repeat the same checks with `-KILL`. If a check fails, stop nothing and report the recorded id and port. Never use `pkill`, `killall` or a port number to choose what to stop. Delete the state directory once the server is gone.

## Quality bar for new UI
Consistent spacing scale and typography, semantic HTML, keyboard reachable controls, visible focus, responsive at the three viewports, no console errors, reusable components under `src/components/`.
