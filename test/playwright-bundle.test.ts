import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const bundlePath = join(dirname(require.resolve("playwright-core/package.json")), "lib/utilsBundle.js");

// Playwright bundles cross-spawn, so a clean lockfile audit alone cannot catch
// regressions here. Execute the escape module from the actual installed bundle,
// not a copied encoder. This is NOT a substitute for cmd.exe tests on Windows.
test("Playwright's bundled batch encoder rejects line breaks and neutralizes percent expansion", () => {
  const source = readFileSync(bundlePath, "utf8");
  const block = source.match(/var require_escape = __commonJS\(\{[\s\S]*?\n\}\);/)?.[0];
  assert.ok(block, "review test extraction when Playwright changes its bundle format");
  const escape = runInNewContext(`
    const __commonJS = factories => {
      let module;
      return () => {
        if (!module) {
          module = { exports: {} };
          Object.values(factories)[0](module.exports, module);
        }
        return module.exports;
      };
    };
    ${block}
    require_escape();
  `, {}, { timeout: 1000 });
  assert.equal(typeof escape.batchArgument, "function");
  for (const encode of [escape.command, escape.argument, escape.batchCommand, escape.batchArgument]) {
    for (const value of ["x\ny", "x\ry", "x\r\ny"]) {
      assert.throws(() => encode(value), /cannot contain line breaks/);
    }
  }
  assert.equal(escape.batchCommand("C:\\my tools\\run.cmd"), '"C:\\my tools\\run.cmd"');
  assert.equal(escape.batchArgument("%PATH% & echo injected"), '"%%cd:~,%PATH%%cd:~,% & echo injected"');
  assert.equal(escape.batchArgument('a"b\\'), '"a""b\\\\"');
  assert.equal(escape.batchArgument(""), '""');
});

// Exercise the actual bundle consumer and child lifecycle on this platform,
// using only a synthetic Node child and newline-delimited JSON-RPC.
test("Playwright's bundled standard-input transport preserves literal arguments and closes its child", { timeout: 10_000 }, async () => {
  const { StdioClientTransport } = require(bundlePath);
  const args = ["%PATH%", "a&b|c", 'quoted"value', "trailing\\", "", "line\nbreak"];
  const script = `
    process.stdin.setEncoding('utf8');
    let buffer = '';
    process.stdin.on('data', chunk => {
      buffer += chunk;
      const end = buffer.indexOf('\\n');
      if (end < 0) return;
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:message.id, result:{args:process.argv.slice(1),params:message.params}}) + '\\n');
    });
  `;
  const transport = new StdioClientTransport({ command: process.execPath, args: ["-e", script, "--", ...args], stderr: "pipe" });
  let pid: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = new Promise<any>((resolve, reject) => {
      transport.onmessage = resolve;
      transport.onerror = reject;
      timer = setTimeout(() => reject(new Error("synthetic transport timed out")), 5000);
    });
    await transport.start();
    pid = transport.pid;
    assert.ok(pid);
    const params = { literal: "%PATH% & never execute", items: ["\\", '"'] };
    await transport.send({ jsonrpc: "2.0", id: 1, method: "synthetic/echo", params });
    assert.deepEqual(await response, { jsonrpc: "2.0", id: 1, result: { args, params } });
  } finally {
    if (timer) clearTimeout(timer);
    await transport.close();
  }
  assert.ok(pid);
  assert.throws(() => process.kill(pid!, 0), (error: NodeJS.ErrnoException) => error.code === "ESRCH");
});
