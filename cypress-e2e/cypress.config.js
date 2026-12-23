// Run by src/e2e/browserCommands.test.ts, against a mock of Orangebeard. Uses the built listener in dist.
const { defineConfig } = require('cypress');
const registerOrangebeardPlugin = require('../dist/plugin');

module.exports = defineConfig({
  reporter: '../dist/index.js',
  reporterOptions: { reportVideo: false },
  video: false,
  screenshotOnRunFailure: false,
  allowCypressEnv: false,
  e2e: {
    setupNodeEvents(on, config) {
      registerOrangebeardPlugin(on, config);
      return config;
    },
  },
});
