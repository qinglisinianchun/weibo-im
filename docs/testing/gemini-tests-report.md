# Gemini Automated Testing Report: Weibo IM S-33

## Executive Summary
This report summarizes the automated testing suite implemented for Weibo IM S-33, covering route integration contracts, domain message logic, and browser end-to-end conversation isolation scenarios. The test suite uses synthetic deterministic fixtures with zero reliance on real Weibo credentials or production session tokens.

All automated browser and integration tests reflect the frozen contract defined in ADR-0001 and task-breakdown specifications. The test outcomes include passing isolation checks alongside confirmed client-state failures that remain unaccepted, pending coordinator integration and resolution.

## Test Artifacts and Configurations Created
- `playwright.config.ts`: Dedicated Playwright configuration binding Next.js dev server to port 3107 (`reuseExistingServer: false`), setting headless Chromium targets and trace capture.
- `vitest.config.ts`: Unit and route integration test runner configuration with module path alias resolution and synthetic stubs.
- `tests/fixtures/synthetic-data.ts`: Pure synthetic accounts (`test-account`), conversations (`group:101`, `group:202`, `dm:303`), and timestamped messages.
- `tests/fixtures/mock-data-stub.json`: Isolated JSON stub decoupling test execution from deleted legacy mock files.
- `tests/domain-im.test.ts`: Unit tests validating conversation key parsing, contact filtering, message deduplication, and tie-breaking timestamps.
- `tests/archive.test.ts`: Verification of message recall text restoration from local archives without content fabrication.
- `tests/route-integration.test.ts`: Direct route handler tests with mocked global fetch and `WEIBO_COOKIE=fake-test-only`.
- `tests/e2e/helpers/mock-network.ts`: Playwright route interceptor mocking avatar SVGs, contacts, messages, polling, and read confirmations.
- `tests/e2e/weibo-im-p0.spec.ts`: End-to-end P0 test suite executing ten interaction scenarios using route gates and explicit locators.
- `package.json` & `pnpm-lock.yaml`: Added `@playwright/test` and `vitest` dependencies with `test` and `test:e2e` execution scripts.

## Executed Commands and Exit Outcomes
1. Route and Domain Integration:
   - Command: `pnpm test` (`vitest run`)
   - Exit Code: `0`
   - Test Counts: 3 test files, 25 tests passed, 0 failed.
   - Verified Coverage: Missing cookie returns HTTP 401; upstream business errors on HTTP 200 return non-2xx responses; conversation IDs do not fall back to generic mocks; read target URLs and form payloads match group/dm specs; image URL resolution, recall flags, and same-second timestamps preserve parity; unsafe avatar URLs (file/loopback/metadata protocols) are rejected.
2. Initial Full Browser P0 Suite:
   - Command: `pnpm test:e2e` (`playwright test`)
   - Exit Code: `1`
   - Test Counts: 10 tests total; 6 passed, 4 failed.
   - Passing Tests:
     - `ISO-01`: Switch body clears immediately under delayed response.
     - `ISO-02`: Late initial messages from previous conversation do not replace active view.
     - `ISO-03`: Late history responses from prior conversation do not prepend to active view.
     - `ISO-04`: Polled updates from prior conversation do not bleed into current conversation.
     - `READ-01`: Initial run verified read dispatched after visible load for group and DM.
     - `READ-03`: Failed message load suppresses automatic mark-read.
   - Failing Tests:
     - `READ-02`: Read retry after 502 failure timed out due to disabled retry state.
     - `READ-04`: Cross-conversation badge clearance assertion timed out.
     - `DATA-01`: History boundary message `message-5000` failed to render.
     - `UX-01`: Opening unread divider `#unread-divider` disappeared after auto-read.
3. Focused Browser Re-runs:
   - Subsequent targeted runs confirmed persistent failures on `DATA-01` and `READ-01`.
   - Root Cause Analysis: In `useImController.ts`, `useEffect` for messages included `markConversationAsRead` and `contacts` in its dependency array. State updates from read acknowledgment triggered recursive initial message re-fetches, resetting `initialUnreadCount` to zero and dropping appended history messages.

## True Limitations and Gaps
- Browser Artifact Availability: Due to test workspace cleanup by concurrent processes, local screenshot and trace outputs in `test-results/` were not preserved.
- Untested Edge Cases: Tab visibility state toggling (`document.visibilityState === "hidden"`) and `READ-05` (concurrent message arrival during pending read) were not executed in live browser runs.
- No Live Weibo Verification: All runs used pure synthetic fixtures; no live remote endpoints, production cookies, or standalone desktop runtimes were tested.
