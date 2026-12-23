const { registerOrangebeardCommands } = require('../../../dist/commands');

registerOrangebeardCommands({ captureCypressCommandSteps: Cypress.expose('steps') !== false });
