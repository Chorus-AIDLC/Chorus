# agy-plugin-installer Specification

## Purpose
TBD - created by archiving change add-agy-plugin-daemon-backend. Update Purpose after archive.

## Requirements

### Requirement: `chorus agents add --agents agy` installs and configures the plugin

The `chorus` CLI SHALL register an `agy` agent descriptor. Selecting it in `chorus agents add` or `chorus init` SHALL do three things:
- fetch the plugin assets from the connected Chorus instance (fetching everything before writing anything);
- install the plugin so that `agy plugin list --json` reports `chorus` as enabled;
- configure the Chorus MCP server with the instance's `/api/mcp` URL and the agent's `cho_` credential.

agy does not expand environment variables in MCP configs, so the installer SHALL register the server with `agy mcp add --type http -H "Authorization: Bearer <cho_key>" chorus <CHORUS_URL>/api/mcp` and SHALL then restrict `~/.gemini/config/mcp_config.json` to user-only (0600) permissions. The key SHALL be seeded in `~/.chorus/daemon.json`. `chorus upgrade-plugins` SHALL refresh an installed agy plugin.

#### Scenario: Fresh install

- **WHEN** a user runs `chorus agents add --agents agy` against a reachable Chorus instance with `agy` on PATH
- **THEN** the chorus plugin is installed and enabled in agy, and a new agy conversation can list the Chorus MCP tools

#### Scenario: Instance unreachable leaves no partial install

- **WHEN** any plugin asset fails to download
- **THEN** the installer writes nothing to the agy plugin directory and reports the failure

#### Scenario: Upgrade refreshes assets

- **WHEN** `chorus upgrade-plugins` runs with the agy plugin installed
- **THEN** the plugin assets are replaced with the instance's current version and the MCP configuration is preserved
