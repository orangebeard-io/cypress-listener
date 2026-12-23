describe('browser commands', () => {
  before(() => {
    cy.log('in before all');
  });

  beforeEach(() => {
    cy.wrap('before each');
  });

  it('wrap', () => {
    cy.wrap(1).should('eq', 1);
  });

  it('log', () => {
    cy.log('hello', { a: 1 });
  });

  it('query', () => {
    cy.document().its('body').should('exist');
  });

  it('hidden', () => {
    cy.wrap('secret', { log: false });
  });

  it('fails', () => {
    cy.wrap(1, { timeout: 50 }).should('eq', 2);
  });

  it('last', () => {
    cy.wrap('the end');
  });

  after(() => {
    cy.wrap('in after all');
  });
});
