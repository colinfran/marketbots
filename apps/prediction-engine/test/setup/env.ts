import { setupTestEnv } from "@mb/engine-kit/testing/env"

/**
 * Runs before every test file. Tests can never reach real services (@mb/engine-kit/testing/env):
 * Alpaca is the in-memory fake broker and Kalshi and the models' feeds are fixtures, passed in.
 */

setupTestEnv()
