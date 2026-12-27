module.exports = {
  modulePathIgnorePatterns: ["<rootDir>/dist/"],
  "roots": [
    "./test"

  ],
  "testMatch": [
    "**/__tests__/**/*.+(ts|tsx|js)",
    "**/?(*.)+(spec|test).+(ts|tsx|js)"
  ],
  globalSetup: "<rootDir>/test/global-setup.ts",
  globalTeardown: "<rootDir>/test/global-teardown.ts",
  "transform": {
    "^.+\\.(ts|tsx)$": "ts-jest"
  },
  moduleNameMapper: {"^@/(.*)$": "<rootDir>/src/$1"},
  // ffprobe-static ships an x86_64 binary for Apple Silicon; its first run under Rosetta exceeds the 5s default
  testTimeout: 30000,
  coverageReporters: ["json-summary"]
}