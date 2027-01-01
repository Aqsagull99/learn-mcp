# Lesson progress

The teacher's bookmark. It isn't graded and isn't evidence that anything is done.

- **Step:** 17, Testing, Evals and Observability (steps up to 16 are tagged done)
- **Last finished:** instruction 3 tests (10 new); instruction 4 files written and test/evals.test.ts passes (5). Whole suite 513 of 514, the one failure a timeout
- **Next:** the learner commits instructions 1 to 4 in one commit. Then deploy with a yes, `npm run evals -- --check`, sign in and seed data, and the manual pass in claude.ai and ChatGPT (no API credits). Both report tools kept for now; decide again with the results (watch question 17)
- **Check again:** tests vs evals: in a test the code names the tool, in an eval the model chooses it; the server refuses, not the other user, and it says "not found" so the id leaks nothing; numbers that disagree between tools are caught by an integration test, not an eval (right on the second try); a test only finds a boundary mistake if its data has a case on the boundary (understood after a hint)
