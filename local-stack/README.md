# local-stack

Local model serving, and the contract the orchestrator consumes.

The orchestrator does not import from here. The contract is an OpenAI-compatible
Responses endpoint exposed on a local port and selected with
`BOTTEGA_MODEL_HOST_URL`.

## Declaring a host

Define an SSH config alias for the model host and choose the remote model-server
port. The `com.user.local-model-tunnel` unit is retired; reach the host through
whatever connection you configure.

Set `BOTTEGA_MODEL_HOST_URL` to the forwarded local `/v1` URL and set
`BOTTEGA_MODEL_HOST_MODEL` to the served model name. These variables must be
visible to non-interactive shells that run `bottega`.
The legacy names `BOTTEGA_LOCAL_BASE_URL` and `BOTTEGA_LOCAL_MODEL` remain accepted
temporarily and emit deprecation warnings on stderr.

The inference server binds localhost on the model host. The SSH tunnel is the
only route to it, because inference servers commonly have no authentication and
must not be exposed on a routable interface.

The serving layer must implement the OpenAI Responses API, not only Chat
Completions. Codex depends on `/v1/responses`; verify that endpoint before
declaring the host usable.

Any product-specific provisioning belongs with the agent definition that
depends on it. The host's identity, network, hardware, measurements, credentials
and incident history are machine-scoped operator docs, available with:

```
bottega doc list --scope machine
```
