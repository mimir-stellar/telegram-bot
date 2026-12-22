import assert from "node:assert/strict";
import test from "node:test";

import { ConfigError, loadConfig, loadStellarConfig } from "../dist/config.js";
import { MAX_LINK_LENGTH } from "../dist/notifications/link-safety.js";

const CONTRACT_A = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const CONTRACT_B = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBQMF4";
const BOT_TOKEN = "123456789:" + "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const CLEARED = {
  MIMIR_PROFILE: undefined,
  MARKET_CONTRACT_ID: undefined,
  SQUAD_CONTRACT_ID: undefined,
  BOT_TOKEN: undefined,
  TELEGRAM_CHAT_ID: undefined,
  STELLAR_NETWORK: undefined,
  STELLAR_RPC_URL: undefined,
  STELLAR_HORIZON_URL: undefined,
  STELLAR_NETWORK_PASSPHRASE: undefined,
  STELLAR_EXPLORER_BASE_URL: undefined,
  MIMIR_APP_URL: undefined,
  ATOM_FEED_SELF_URL: undefined,
};

function withEnv(overrides, fn) {
  const saved = new Map();
  for (const key of Object.keys(CLEARED)) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function stellarEnv(overrides = {}) {
  return {
    MARKET_CONTRACT_ID: CONTRACT_A,
    SQUAD_CONTRACT_ID: CONTRACT_B,
    ...overrides,
  };
}

function botEnv(overrides = {}) {
  return {
    ...stellarEnv(),
    BOT_TOKEN,
    TELEGRAM_CHAT_ID: "-1001234567890",
    ...overrides,
  };
}

function expectProblem(fn, key) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof ConfigError, `expected ConfigError; got ${err}`);
    assert.ok(
      err.problems.some((p) => p.includes(key)),
      `expected a ${key} problem; got ${JSON.stringify(err.problems)}`,
    );
    return true;
  });
}

// ── STELLAR_EXPLORER_BASE_URL ────────────────────────────────────────────────

test("explorer: default and explicit https URLs load", () => {
  withEnv(stellarEnv(), () => {
    assert.equal(loadStellarConfig().explorerBaseUrl, "https://stellar.expert/explorer");
  });
  withEnv(stellarEnv({ STELLAR_EXPLORER_BASE_URL: "https://explorer.example.invalid/x" }), () => {
    assert.equal(loadStellarConfig().explorerBaseUrl, "https://explorer.example.invalid/x");
  });
});

test("explorer: non-loopback http is rejected outside the mock profile", () => {
  withEnv(stellarEnv({ STELLAR_EXPLORER_BASE_URL: "http://stellar.expert/explorer" }), () => {
    expectProblem(() => loadStellarConfig(), "STELLAR_EXPLORER_BASE_URL");
  });
});

test("explorer: non-https values the link policy cannot render are rejected", () => {
  const bad = [
    "javascript:alert(1)//",
    "data:text/html,<script>alert(1)</script>",
    "ftp://stellar.expert/explorer",
    "https://user:pass@stellar.expert/explorer",
    "https://stellar.expert/ex\nplorer",
    `https://stellar.expert/${"a".repeat(MAX_LINK_LENGTH)}`,
    "not a url",
  ];
  for (const value of bad) {
    withEnv(stellarEnv({ STELLAR_EXPLORER_BASE_URL: value }), () => {
      assert.throws(
        () => loadStellarConfig(),
        (err) => {
          assert.ok(err instanceof ConfigError);
          assert.ok(err.problems.some((p) => p.includes("STELLAR_EXPLORER_BASE_URL")), value);
          // Problems name the key and never echo a URL that may carry credentials.
          assert.ok(err.problems.every((p) => !p.includes("user:pass")));
          return true;
        },
        value,
      );
    });
  }
});

test("explorer: loopback http is accepted only in the mock profile", () => {
  for (const value of ["http://127.0.0.1:8420", "http://localhost:8420", "http://[::1]:8420"]) {
    withEnv(stellarEnv({ STELLAR_EXPLORER_BASE_URL: value }), () => {
      expectProblem(() => loadStellarConfig(), "STELLAR_EXPLORER_BASE_URL");
    });
    withEnv(
      { MIMIR_PROFILE: "mock", STELLAR_EXPLORER_BASE_URL: value },
      () => {
        assert.equal(loadStellarConfig().explorerBaseUrl, value);
      },
    );
  }
});

test("explorer: non-loopback http is rejected even in the mock profile", () => {
  withEnv(
    { MIMIR_PROFILE: "mock", STELLAR_EXPLORER_BASE_URL: "http://explorer.example.invalid" },
    () => {
      expectProblem(() => loadStellarConfig(), "STELLAR_EXPLORER_BASE_URL");
    },
  );
});

// ── MIMIR_APP_URL ────────────────────────────────────────────────────────────

test("app URL: unset stays null and https loads", () => {
  withEnv(botEnv(), () => {
    assert.equal(loadConfig().mimirAppUrl, null);
  });
  withEnv(botEnv({ MIMIR_APP_URL: "https://app.example.invalid" }), () => {
    assert.equal(loadConfig().mimirAppUrl, "https://app.example.invalid");
  });
});

test("app URL: http and values the link policy cannot render are rejected", () => {
  for (const value of [
    "http://app.example.invalid",
    "javascript:alert(1)",
    "https://user:pass@app.example.invalid",
    "https://app.example.invalid/\nhttps://evil.example",
    `https://app.example.invalid/${"a".repeat(MAX_LINK_LENGTH)}`,
  ]) {
    withEnv(botEnv({ MIMIR_APP_URL: value }), () => {
      expectProblem(() => loadConfig(), "MIMIR_APP_URL");
    });
  }
});

test("app URL: loopback http is accepted only in the mock profile", () => {
  for (const value of ["http://127.0.0.1:3000", "http://localhost:3000", "http://[::1]:3000"]) {
    withEnv(botEnv({ MIMIR_APP_URL: value }), () => {
      expectProblem(() => loadConfig(), "MIMIR_APP_URL");
    });
    withEnv({ MIMIR_PROFILE: "mock", MIMIR_APP_URL: value }, () => {
      assert.equal(loadConfig().mimirAppUrl, value);
    });
  }
});

test("app URL: problems are collected alongside other config problems", () => {
  withEnv(
    botEnv({
      BOT_TOKEN: undefined,
      STELLAR_EXPLORER_BASE_URL: "http://explorer.example.invalid",
      MIMIR_APP_URL: "http://app.example.invalid",
    }),
    () => {
      assert.throws(() => loadConfig(), (err) => {
        assert.ok(err instanceof ConfigError);
        assert.ok(err.problems.some((p) => p.includes("BOT_TOKEN")));
        assert.ok(err.problems.some((p) => p.includes("STELLAR_EXPLORER_BASE_URL")));
        assert.ok(err.problems.some((p) => p.includes("MIMIR_APP_URL")));
        return true;
      });
    },
  );
});
