# Step 07 notes: multi-tenant MCP server

**Live MCP URL:** not deployed yet.

## Practice questions: answer key

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 D, 7 C, 8 A, 9 B, 10 C

These answers and explanations are from the answer section of the official Step 07 README. The practice questions aren't graded.

1. **D.** Choose an isolation model for each kind of customer and keep the choice behind a tenant router. A database for everyone costs too much, shared tables alone don't meet the retailer's need, and a deployment per customer multiplies deployments.
2. **B.** One place resolves the company from the verified token and gives it to every handler. Checking only that a call happened leaves each tool's lookup different, and taking the company from tool input or relying on reviewers is not safe.
3. **A.** Keys, caches and names must carry the company. A shorter cache time only shortens the leak, descriptions are not a guard, and state must not be kept in memory.
4. **C.** No tool takes a company id: the user picks the company when they connect, and it lives in the verified token. Any option that puts the company in tool input, keeps it in memory or guesses it is wrong.
5. **B.** A person's rights can change after background work starts, so the handler checks them again before each important action. A saved snapshot can be out of date, the model can't authorize, and the database guard must stay.
6. **D.** A script runs the migrations on every tenant database, so no tool depends on a tier. Only spotting drift, automating only the shared database, or dropping the enterprise tier doesn't fix the process.
7. **C.** A test that has never failed proves little. Planting a bug shows the test can catch it. The other options assume the tests work or are only opinion.
8. **A.** Per-company limits hold back one company's heavy load, and a dedicated tier is the next step. The other options describe different problems.
9. **B.** Tell the coding agent where to read, and enforce the rules that must always hold with a check that blocks the change. A reminder blocks nothing, and a reviewer someone has to remember to run is not reliable.
10. **C.** Per-company single sign-on links the company's own identity provider to its organization. An email domain, a deployment per company, or a value the client can change are not safe ways to choose the company.
