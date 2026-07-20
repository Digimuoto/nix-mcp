# Migrating from nix-mcp v1

Version 2 intentionally advertises fewer tools. Start with `workspace_inspect`, use a first-class intent tool when one fits, and use `discover` followed by `command` for advanced non-interactive Nix operations.

| v1 family | v2 replacement |
|---|---|
| `flake_show`, `flake_metadata` | `flake_inspect` |
| `flake_check` | `check` |
| `flake_update`, `flake_lock` | `flake_lock` under developer policy |
| `derivation_show` | `derivation_inspect` |
| `why_depends`, `store_path_info`, `store_diff_closures` | `closure_inspect` |
| `get_log`, `list_logs`, `build_errors` | `run_inspect` and `nix://run/...` resources |
| profile tools | `profile_manage` with explicit profile opt-in |
| destructive store tools | `store_maintain` with explicit store-maintenance opt-in |
| remaining non-interactive Nix commands | `discover` then `command` |

For one transition release, set `NIX_MCP_PROFILE=v1-compat` to advertise deprecated aliases. Compatibility calls still pass through v2 root validation, effect policy, redaction, execution, and run storage; the profile does not weaken authority checks. The compatibility profile is removed in v3.

Important argument changes:

- `develop.command` and `run.arguments` are arrays. Free-form shell strings are rejected.
- Log retrieval uses `runId` consistently.
- Deployment is `deploy_plan` followed by `deploy_apply({ planId })`.
- Runtime input overrides belong on build/check/eval calls; persistent lock changes use `flake_lock`.
