---
name: devuni-api-test
description: Run reusable DevUni API contract tests and guide safe live-project query or approved offline EtherCAT configuration checks.
---

# DevUni API test

Use this skill when the user asks to verify DevUni network, EtherCAT, device, remote-I/O, PDO, variable mapping, or hardware parameter interfaces.

## Test lanes

Keep the two lanes separate:

1. **Offline contract lane** — run from `F:\plc-agent`:

   ```text
   node scripts/devuni_api_test_runner.mjs --mode offline --scope hardware --report .cache/devuni-api-report.json
   ```

   Use `--scope full` for the complete typecheck/DevUni/PLC/boundary run, or `--scope readonly` for query-only regression. These tests use the real tool registry, host fixtures, SDK approval path, bridge argument positions, pending locks, and bounded model projection. They do not connect to a PLC.

2. **Live project lane** — use the Agent's DevUni tools in the open VS Code project. The command-line runner must not pretend to own the extension bridge.

## Live read-only procedure

Run these in order and save the returned evidence in the response:

1. `devuni_project_state` — record `workspaceFile`, `projectFingerprint`, model, connection, deployment and run state.
2. `devuni_topology_query` with `configured_devices` — identify the exact bus, EtherCAT master, slave/coupler and remote modules.
3. `devuni_hardware_query` for `bus_params`, then exact `device_params` for each target.
4. Use `device_variables` and `mapping_check` only after the target device detail is identified. Keep `cfgFileName`, `projectPath`, task name and mapping errors in the report.
5. If the project was reopened, repeat the detail and mapping queries; do not call `bridgeRefreshIoAddress` to manufacture a ready result.

Do not infer an object from a same-name list entry when a detail response supplies a configuration identifier. A missing or ambiguous identifier is a failed precondition.

## Approved write lane

Only enter this lane when the user explicitly asks for a write test and approves the concrete action. Before writing, confirm:

- the project is the offline, not-deployed, no-application SC5100 state;
- the latest workspace and project fingerprints match;
- master/device/module configuration identifiers came from fresh detail queries;
- the requested action is within the supported tools: `devuni_hardware_edit` or `devuni_io_mapping_edit`;
- the write will be followed by per-target readback and a final `devuni_project_state`.

Do not use or offer `bridgeDeleteSubDevice` or standalone `bridgeRefreshIoAddress`. Do not auto-stop, disconnect, deinstall, download, run, force variables, change ST, or change PLC task periods.

For PDO and mapping tests, select the exact group first, use `parIndex + index` for channels, require the remote module's detail `cfgFileName`, and use an empty `bind` only for an explicit unbind. A nonempty bind requires a master task and a READY address. Other old mapping errors may be reported separately, but an unlocatable or contradictory mapping response is a failure.

For hardware parameters, use the task period from the fresh bus detail in microseconds and compare it with the PLC task period in milliseconds. DC values are explicit microsecond values; every enabled sync channel needs offset, period and rate multiplier. SDO indices use explicit `0x` notation, arrays and unsafe integers are unsupported, and initial parameters are edit-only.

## Stop and classification rules

- `Unknown command`, a missing exposed tool, wrong host argument position, or a generic invoke rejection is an **Agent/bridge integration issue**.
- `NOT_READY`, `TASK_MISMATCH`, `CONFIG_LOCKED`, `PROTOCOL_INVALID`, `SAVE_FAILED`, or a platform false-success/readback mismatch is a **DevUni platform or project-precondition issue**.
- A workspace/fingerprint change means stop, reread and do not resend.
- A partial, rejected, timeout, cancellation, or uncertain write stops all hardware writes. Preserve the receipt and never retry automatically.
- Report query success, write success, and real EtherCAT/physical-I/O communication separately. A configuration readback does not prove field communication.

## Report format

Return a short table with:

| Area | Result | Evidence | Classification |
| --- | --- | --- | --- |
| Project state | passed/failed | workspace, fingerprint, runtime state | precondition |
| Topology | passed/failed | exact bus/device/module IDs | platform/interface |
| Hardware detail | passed/failed | task/DC/SDO/query codes | platform/interface |
| Mapping | passed/failed | target channels, READY, errors | platform/interface |
| Write/readback | passed/failed/not run | receipt and final fingerprint | write outcome |
| Physical communication | not tested/tested | online frames or I/O evidence | separate acceptance |

Never call a platform-blocked or untested item passed merely because the tool was exposed.
