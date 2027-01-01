# Compatibility

The packed artifact was installed, started, and removed with Pi 1.12.0 and Node.js 26.15.1 using an isolated Pi agent directory with no private settings or credentials. Startup and RPC state inspection succeeded without a configured model. Interactive question selection was not exercised.

The package declares Node.js 22.19 or newer to match the current Pi runtime requirement, but Node.js 22.19 itself was not tested here. The GitHub Actions workflow has not run. Windows has not been tested.

The core extension APIs are supplied by `@earendil-works/pi-coding-agent`. Optional subagent orchestration and related integrations may require separate packages. No claim is made for other Pi versions or model providers until tested.

See Pi's [package documentation](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md) and [extension API documentation](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md) for the current package and event contracts.

Process visibility is implemented only on Linux `/proc`; on other platforms the decision flow continues without a running-process list. It does not stop or supervise processes.
