const { CONFIG, isDeployedMode } = await import('../src/config.js');
if (!isDeployedMode()) {
  console.error('Deployed start requires organization mode, recorded deployment approval, a public host allowlist entry, and demo mode off. See docs/deployment-approval-contract.md.');
  process.exit(2);
}
await import('../src/server/index.js');
