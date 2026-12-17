// The upstream Worker example targets a different Wrangler config. Use local D1 only.
export default { test: { include: ['test/*email*.spec.js'], hookTimeout: 30000 } };
