// Core: the replay engine, reports and input validation. No Starknet dependency.
export {COVERAGE_NOTE, DEFAULT_CONCURRENCY, INITIAL_PHASE, RECEIPT_ID, Status, compareReplay} from './core/replay.mjs';
export {FORMATS, formatPlanReports, formatReport, overallStatus} from './core/report.mjs';
export {ABSENT, changesBetween, describeChange} from './core/diff.mjs';
export {InputError} from './core/validation.mjs';

// The in-memory token demo.
export {loadFixture, parseFixture} from './demo/fixture.mjs';
export {createTokenModel, migrateState} from './demo/token-model.mjs';
export {RevertReason, TOKEN_READS, TOKEN_WRITES, U128_MAX} from './demo/token.mjs';
