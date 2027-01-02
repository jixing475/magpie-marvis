// tests/beacon-mac.test.mjs —— macOS Beacon 对齐、macClientMeta 缓存与 macUskey 错误记录

import test, { afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  DEFAULT_MAC_APP_KEY,
  DEFAULT_MAC_APP_VERSION,
  DEFAULT_USKEY_BUSI_ID,
  _setMacModuleForTest,
  macClientMeta,
  macErrorText,
  macUskey,
  resetMacClientMetaCache,
} from "../src/marvis/beacon-mac.mjs"
import { USKEY_BUSINESS_ID } from "../src/marvis/fingerprint.mjs"

const tempDirs = []
const origEnv = {
  envFile: process.env.MARVIS_APP_ENV_FILE,
  installedJson: process.env.MARVIS_INSTALLED_JSON,
}

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "marvis-beacon-mac-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  _setMacModuleForTest(null)
  resetMacClientMetaCache()
  if (origEnv.envFile === undefined) delete process.env.MARVIS_APP_ENV_FILE
  else process.env.MARVIS_APP_ENV_FILE = origEnv.envFile
  if (origEnv.installedJson === undefined) delete process.env.MARVIS_INSTALLED_JSON
  else process.env.MARVIS_INSTALLED_JSON = origEnv.installedJson
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

test("默认 bus_id / appKey / appVersion 与官方 macOS 客户端实测一致", () => {
  assert.equal(DEFAULT_USKEY_BUSI_ID, "7800255")
  assert.equal(DEFAULT_MAC_APP_KEY, "0MAC06Y3ZMNM1MH4")
  assert.equal(DEFAULT_MAC_APP_VERSION, "1.60.3218")
  assert.equal(USKEY_BUSINESS_ID, process.env.MARVIS_USKEY_BUSI_ID || "7800255")
})

test("macClientMeta 支持路径覆盖与进程级缓存，重置后重新读取", () => {
  const dir = makeTempDir()
  const envFile = join(dir, ".env")
  const installedFile = join(dir, "installed.json")
  writeFileSync(envFile, "OTHER=1\nMARVIS_QIMEI_APPKEY=0MAC_TEST_KEY_1\n", "utf8")
  writeFileSync(installedFile, JSON.stringify({ appVersion: "1.60.9001" }), "utf8")

  process.env.MARVIS_APP_ENV_FILE = envFile
  process.env.MARVIS_INSTALLED_JSON = installedFile
  resetMacClientMetaCache()

  const first = macClientMeta()
  assert.deepEqual(first, { appKey: "0MAC_TEST_KEY_1", appVersion: "1.60.9001" })

  // 修改磁盘文件：命中缓存时应仍返回第一次结果
  writeFileSync(envFile, "MARVIS_QIMEI_APPKEY=0MAC_TEST_KEY_2\n", "utf8")
  writeFileSync(installedFile, JSON.stringify({ appVersion: "1.60.9002" }), "utf8")
  assert.deepEqual(macClientMeta(), { appKey: "0MAC_TEST_KEY_1", appVersion: "1.60.9001" })

  // 重置缓存后才重读新值
  resetMacClientMetaCache()
  assert.deepEqual(macClientMeta(), { appKey: "0MAC_TEST_KEY_2", appVersion: "1.60.9002" })
})

test("macClientMeta 在文件缺失或损坏时安全回退默认常量", () => {
  const dir = makeTempDir()
  const brokenJson = join(dir, "installed.json")
  writeFileSync(brokenJson, "{not-valid-json", "utf8")
  process.env.MARVIS_APP_ENV_FILE = join(dir, "missing.env")
  process.env.MARVIS_INSTALLED_JSON = brokenJson
  resetMacClientMetaCache()

  assert.deepEqual(macClientMeta(), {
    appKey: DEFAULT_MAC_APP_KEY,
    appVersion: DEFAULT_MAC_APP_VERSION,
  })
})

test("macUskey 默认使用 7800255，异常时返回空串并记录 state.err", () => {
  const calls = []
  _setMacModuleForTest({
    getUskey(busId, busInfo) {
      calls.push([busId, busInfo])
      return "ticket_ok_332"
    },
  })
  assert.equal(macUskey("model=observation-compress-model"), "ticket_ok_332")
  assert.deepEqual(calls, [["7800255", "model=observation-compress-model"]])

  _setMacModuleForTest({
    getUskey() {
      throw new Error("boom_native_failure")
    },
  })
  assert.equal(macUskey("model=observation-compress-model"), "")
  assert.match(macErrorText(), /getUskey 失败.*boom_native_failure/)
})
